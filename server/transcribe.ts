import { toBase64 } from '../src/domain/base64';
import type { Hono } from 'hono';
import type { ServerTranscript } from '../src/sync/protocol';
import { writableVault } from './access';
import type { AppEnv, Database } from './db';
import { readBoundedBody } from './photos';
import { utcDay } from './translate';

/**
 * The model that turns speech into words: OpenAI's Whisper (large v3, turbo), which knows many languages and names
 * the one it hears. On Workers AI, like translating, so a voice message goes no further than Cloudflare.
 */
export const TRANSCRIBE_MODEL = '@cf/openai/whisper-large-v3-turbo';

/** How much speech one account may have transcribed a day: an hour, plenty for voice notes, a ceiling on the cost. */
export const DAILY_SECONDS = 60 * 60;

/**
 * The sound sent, one piece of a voice message at a time: WAV, 16 kHz, one channel, 16 bits, what the model takes in
 * anyway, so each browser sends the same whatever it recorded. A piece is at most this long.
 */
export const PIECE_SECONDS = 120;
const BYTES_PER_SECOND = 16_000 * 2;
const HEADER = 44;
const MAX_PIECE_SECONDS = PIECE_SECONDS + 5;
const MAX_BYTES = HEADER + MAX_PIECE_SECONDS * BYTES_PER_SECOND;
const MAX_CUES = 500;

/** Whether the bytes are a canonical 44-byte PCM WAV: RIFF, WAVE, fmt (16), PCM, 1 ch, 16 kHz, 16-bit, data. */
export function isPieceWav(bytes: Uint8Array): boolean {
  const dataSize = bytes.length - HEADER;
  if (dataSize < 2 || dataSize % 2 !== 0) return false;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const tag = (at: number) => String.fromCharCode(bytes[at], bytes[at + 1], bytes[at + 2], bytes[at + 3]);
  return (
    tag(0) === 'RIFF' &&
    view.getUint32(4, true) === 36 + dataSize &&
    tag(8) === 'WAVE' &&
    tag(12) === 'fmt ' &&
    view.getUint32(16, true) === 16 &&
    view.getUint16(20, true) === 1 &&
    view.getUint16(22, true) === 1 &&
    view.getUint32(24, true) === 16_000 &&
    view.getUint32(28, true) === BYTES_PER_SECOND &&
    view.getUint16(32, true) === 2 &&
    view.getUint16(34, true) === 16 &&
    tag(36) === 'data' &&
    view.getUint32(40, true) === dataSize
  );
}

/**
 * Counts `seconds` more for an account today, unless that would pass `DAILY_SECONDS`: false then. One statement, so
 * two at once can't both take the last of it.
 */
export async function countSeconds(db: Database, userId: string, day: string, seconds: number): Promise<boolean> {
  const row = await db
    .prepare(
      `INSERT INTO transcription_seconds (user_id, day, seconds) SELECT ?, ?, ? WHERE ? <= ?
       ON CONFLICT (user_id, day) DO UPDATE SET seconds = seconds + excluded.seconds WHERE seconds + excluded.seconds <= ?
       RETURNING seconds`,
    )
    .bind(userId, day, seconds, seconds, DAILY_SECONDS, DAILY_SECONDS)
    .first<{ seconds: number }>();
  return !!row;
}

/** Refunds daily transcription seconds when Workers AI fails or returns malformed output. */
export async function refundSeconds(db: Database, userId: string, day: string, seconds: number): Promise<void> {
  await db
    .prepare(`UPDATE transcription_seconds SET seconds = MAX(0, seconds - ?) WHERE user_id = ? AND day = ?`)
    .bind(seconds, userId, day)
    .run()
    .catch(() => undefined);
}

interface WhisperAnswer {
  text?: unknown;
  transcription_info?: { language?: unknown };
  segments?: { start?: unknown; end?: unknown; text?: unknown }[];
}

/**
 * `POST /transcribe?vault=` with one piece of a voice message (a WAV as `isPieceWav` says) answers with its words:
 * the whole text, the language heard, and when each stretch starts. For a vault this account can change, and never an
 * encrypted one, whose sound never reaches the server. Each account gets `DAILY_SECONDS` a day (UTC), after which
 * it's a 429 until tomorrow. Nothing of the sound or the words is kept.
 */
export function transcribeRoutes(app: Hono<AppEnv>, now: () => number) {
  app.post('/transcribe', async (c) => {
    const ai = c.env.AI;
    if (!ai) return c.json({ error: 'Transcribing isn’t set up on this server' }, 501);
    const user = c.get('user').id;
    const vault = await writableVault(c.env.DB, c.req.query('vault') ?? '', user);
    if (!vault) return c.json({ error: 'Space not found' }, 404);
    if (vault.encrypted) return c.json({ error: 'Voice in an encrypted space isn’t sent to the server' }, 403);
    const raw = await readBoundedBody(c.req.raw, MAX_BYTES);
    if (!raw) return c.json({ error: 'Too long to transcribe at once' }, 413);
    const bytes = new Uint8Array(raw);
    if (!isPieceWav(bytes)) return c.json({ error: 'Invalid sound' }, 400);
    const day = utcDay(now());
    const seconds = Math.max(1, Math.ceil((bytes.length - HEADER) / BYTES_PER_SECOND));
    if (!(await countSeconds(c.env.DB, user, day, seconds))) {
      return c.json({ error: `That’s ${DAILY_SECONDS / 60} minutes of voice transcribed today, as much as a day has` }, 429);
    }
    let out: WhisperAnswer;
    try {
      out = (await ai.run(TRANSCRIBE_MODEL, { audio: toBase64(bytes), vad_filter: true, condition_on_previous_text: false })) as WhisperAnswer;
    } catch {
      await refundSeconds(c.env.DB, user, day, seconds);
      return c.json({ error: 'The transcript didn’t come back' }, 502);
    }
    if (typeof out?.text !== 'string') {
      await refundSeconds(c.env.DB, user, day, seconds);
      return c.json({ error: 'The transcript didn’t come back' }, 502);
    }
    const rawLang = typeof out.transcription_info?.language === 'string' ? out.transcription_info.language.trim() : '';
    const language = rawLang || null;
    const cues = (Array.isArray(out.segments) ? out.segments : [])
      .flatMap((s) =>
        typeof s?.start === 'number' && Number.isFinite(s.start) && typeof s.text === 'string' && s.text.trim()
          ? [{ start: Math.min(MAX_PIECE_SECONDS, Math.max(0, s.start)), text: s.text.trim() }]
          : [],
      )
      .sort((a, b) => a.start - b.start)
      .slice(0, MAX_CUES);
    return c.json<ServerTranscript>({ text: out.text.trim(), language, cues });
  });
}
