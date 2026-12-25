import type { Hono } from 'hono';
import { toBase64 } from '../src/domain/base64';
import type { CallKind } from '../src/domain/calls';
import type {
  CallEndReason,
  CallMode,
  CallParticipant,
  CallSession,
  CallSessionState,
  CallSignalEvent,
  CallSignalKind,
  CallSummaryResponse,
  CallTranscribeResponse,
  CallTranslateResponse,
  IceServerEntry,
  ParticipantState,
  PublicCallSession,
} from '../src/calls/protocol';
import type { Account } from '../src/sync/protocol';
import { parseLockedDisplay } from '../src/domain/lockedDisplay';
import { CAN_WRITE_ACCESS } from './access';
import { pushSender } from './chatNotify';
import { jsonColumn, type AppEnv, type Bindings, type Database } from './db';
import { fetchWithTimeout } from './integrationUtils';
import { wakeUsers } from './live';
import { readBoundedBody } from './photos';
import { countSeconds, isPieceWav, refundSeconds, TRANSCRIBE_MODEL } from './transcribe';
import { countTranslation, refundTranslation, TRANSLATE_MODEL, translatePieces, utcDay, type AiBinding } from './translate';
import type { WebFetch } from './unfurl';
import type { SendPush } from './webpush';

/**
 * Voice, video, and group call signaling over Cloudflare Workers + D1 + SSE (no Durable Objects required).
 *
 * Supports both authenticated space calls (`/api/calls/*`) and unauthenticated guest call links
 * (`/api/public/calls/:token/*`, FaceTime-link style) so users can invite Telegram contacts or external friends
 * without granting access to any space or messages.
 */

export const CALL_RING_TIMEOUT_MS = 45_000;
export const CALL_INVITE_RING_TIMEOUT_MS = 15 * 60_000;
export const CALL_STALE_PEER_MS = 35_000;
export const STREAM_TRANSCRIBE_MODEL = '@cf/deepgram/nova-3';
const SSE_DEFAULT_TIMEOUT_MS = 15_000;
const SSE_MAX_TIMEOUT_MS = 15_000;
const SSE_POLL_INTERVAL_MS = 2_000;
const SSE_PRUNE_INTERVAL_MS = 10_000;
const MAX_SIGNAL_BYTES = 64 * 1024;
const MAX_PEER_ID_LEN = 80;
const MAX_GUEST_NAME_LEN = 40;
const MAX_ROOM_NAME_LEN = 40;
const MAX_DROP_IN_ROOMS_PER_VAULT = 5;
const CALL_SIGNAL_RETENTION_MS = 10 * 60_000;
const INVITE_TOKEN_RE = /^[A-Za-z0-9_-]{8,80}$/;
const REVOKED_TOKEN_PREFIX = 'revoked:';
const MAX_REVOKED_TOKENS = 5;

const ACTIVE_INVITE_SQL = `invite_token IS NOT NULL AND substr(invite_token, 1, 8) != 'revoked:'`;
const NO_ACTIVE_INVITE_SQL = `(invite_token IS NULL OR substr(invite_token, 1, 8) = 'revoked:')`;

function validInviteToken(raw: string): string | null {
  const s = raw.trim();
  return INVITE_TOKEN_RE.test(s) ? s : null;
}

function extractActiveInviteToken(raw: string | null | undefined): string | undefined {
  if (!raw) return undefined;
  const first = raw.split('|')[0] ?? '';
  return first && !first.startsWith(REVOKED_TOKEN_PREFIX) ? first : undefined;
}

function revokeInviteTokenValue(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const parts = raw.split('|').filter(Boolean);
  const revoked: string[] = [];
  for (const p of parts) {
    const entry = p.startsWith(REVOKED_TOKEN_PREFIX) ? p : `${REVOKED_TOKEN_PREFIX}${p}`;
    if (!revoked.includes(entry)) revoked.push(entry);
  }
  return revoked.length ? revoked.slice(0, MAX_REVOKED_TOKENS).join('|') : null;
}

function setActiveInviteTokenValue(raw: string | null | undefined, nextToken: string): string {
  const revoked = raw
    ? raw
        .split('|')
        .filter((p) => p.startsWith(REVOKED_TOKEN_PREFIX))
        .slice(0, MAX_REVOKED_TOKENS)
    : [];
  return revoked.length ? `${nextToken}|${revoked.join('|')}` : nextToken;
}

const DEFAULT_ICE_SERVERS: IceServerEntry[] = [
  { urls: 'stun:stun.cloudflare.com:3478' },
  { urls: 'stun:stun.l.google.com:19302' },
];

const callListeners = new Map<string, Set<() => void>>();

function subscribeCall(callId: string, onEvent: () => void): () => void {
  let set = callListeners.get(callId);
  if (!set) {
    set = new Set();
    callListeners.set(callId, set);
  }
  set.add(onEvent);
  return () => {
    set!.delete(onEvent);
    if (set!.size === 0) callListeners.delete(callId);
  };
}

function notifyCall(callId: string): void {
  const set = callListeners.get(callId);
  if (!set) return;
  for (const fn of [...set]) fn();
}

function makeInviteToken(): string {
  const bytes = new Uint8Array(24);
  crypto.getRandomValues(bytes);
  let bin = '';
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

interface CallRow {
  id: string;
  vault_id: string;
  vault_name: string;
  kind: CallKind;
  mode: CallMode;
  drop_in: number;
  room_name: string | null;
  created_by: string;
  creator_name: string;
  creator_picture: string | null;
  state: CallSessionState;
  created_at: number;
  answered_at: number | null;
  ended_at: number | null;
  end_reason: CallEndReason | null;
  invite_token: string | null;
  locked: number;
  waiting_room: number;
  co_hosts: string | null;
}

interface ParticipantRow {
  call_id: string;
  user_id: string | null;
  peer_id: string;
  user_name: string;
  user_picture: string | null;
  is_guest: number;
  state: ParticipantState;
  muted: number;
  deafened: number;
  video: number;
  screen: number;
  joined_at: number;
  last_seen: number;
}

interface SignalRow {
  id: number;
  call_id: string;
  from_peer: string;
  from_user: string;
  to_peer: string | null;
  kind: CallSignalKind;
  payload: string;
  created_at: number;
}

const VALID_KINDS = new Set<CallKind>(['voice', 'video']);
const VALID_SIGNALS = new Set<CallSignalKind>(['offer', 'answer', 'ice', 'bye', 'caption']);
const CALL_CAPTION_MAX_WAV_BYTES = 44 + 16 * 16_000 * 2; // Up to 16s of 16 kHz 16-bit mono PCM WAV.
const CALL_STREAM_QUOTA_SECONDS = 60;
const CALL_CAPTION_MAX_TEXT_LEN = 600;
const CALL_SUMMARY_MAX_LINES = 400;
const CALL_SUMMARY_MAX_CHARS = 24_000;
const BCP47_RE = /^[a-z]{2,3}(-[A-Za-z0-9]{2,8})*$/;

function normalizedLangTag(code: string): string {
  const lower = code.trim().toLowerCase();
  if (/^zh-(tw|hk|mo|hant)/.test(lower)) return 'zh-hant';
  if (lower.startsWith('zh')) return 'zh';
  return lower.split('-')[0] || lower;
}

async function callVaultMeta(
  db: Database,
  callId: string,
  userId?: string,
): Promise<{
  vaultId: string;
  vaultName: string;
  createdBy: string;
  billingUserId: string;
  encrypted: boolean;
  locked: boolean;
  cloudTranslate: boolean;
  state: CallSessionState;
} | null> {
  const row = userId
    ? await db
        .prepare(
          `SELECT c.vault_id, c.created_by, COALESCE((SELECT u.id FROM users u WHERE u.id = c.created_by), v.owner_id) AS billing_user_id,
                  c.state, v.name AS vault_name, v.encryption, v.lock, v.members_need_pin, v.cloud_translate,
                  (m.pin_hash IS NOT NULL OR m.encryption IS NOT NULL) AS member_locked
           FROM calls c
           JOIN vaults v ON v.id = c.vault_id
           LEFT JOIN vault_members m ON m.vault_id = c.vault_id AND m.user_id = ?
           WHERE c.id = ?`,
        )
        .bind(userId, callId)
        .first<{
          vault_id: string;
          created_by: string;
          billing_user_id: string;
          state: CallSessionState;
          vault_name: string;
          encryption: string | null;
          lock: string;
          members_need_pin: number;
          cloud_translate: number;
          member_locked: number | null;
        }>()
    : await db
        .prepare(
          `SELECT c.vault_id, c.created_by, COALESCE((SELECT u.id FROM users u WHERE u.id = c.created_by), v.owner_id) AS billing_user_id,
                  c.state, v.name AS vault_name, v.encryption, v.lock, v.members_need_pin, v.cloud_translate,
                  0 AS member_locked
           FROM calls c JOIN vaults v ON v.id = c.vault_id WHERE c.id = ?`,
        )
        .bind(callId)
        .first<{
          vault_id: string;
          created_by: string;
          billing_user_id: string;
          state: CallSessionState;
          vault_name: string;
          encryption: string | null;
          lock: string;
          members_need_pin: number;
          cloud_translate: number;
          member_locked: number | null;
        }>();
  if (!row) return null;
  return {
    vaultId: row.vault_id,
    vaultName: row.vault_name,
    createdBy: row.created_by,
    billingUserId: row.billing_user_id,
    encrypted: !!row.encryption,
    locked: row.lock === 'pin' || row.members_need_pin !== 0 || !!row.member_locked,
    cloudTranslate: row.cloud_translate !== 0,
    state: row.state,
  };
}

const WHISPER_HALLUCINATION_RE =
  /^(?:thank you(?: very much)?|thanks(?: for watching| for listening)?|you'?re welcome|bye(?:[- ]bye)?|goodbye|see you(?: next time)?|please subscribe|like and subscribe|subtitles? by .*|amara\.org|mbc ?뉴스|ご視聴ありがとうございました|チャンネル登録.*|字幕.*|谢谢观看|感謝收看|请不吝点赞.*|謝謝大家)$/i;

/** Filters common Whisper silence hallucinations so background hum doesn't spam fake captions. */
function cleanWhisperCaption(raw: string): string {
  const text = raw.trim().replace(/\s+/g, ' ');
  if (!text) return '';
  const stripped = text.replace(/[.!?…,，。！？\s\-–—_[\]()（）]+/g, '');
  if (!stripped) return '';
  const withoutTrailingPunct = text.replace(/[.!?…,，。！？]+$/g, '').trim();
  if (WHISPER_HALLUCINATION_RE.test(withoutTrailingPunct)) return '';
  return text;
}

/** Maps a BCP-47 spoken language hint to Deepgram Nova-3's exact language code (preserving Traditional/Cantonese). */
export function deepgramLanguageParam(langHint?: string): string {
  const raw = langHint?.trim();
  if (!raw || !BCP47_RE.test(raw)) return 'multi';
  const lower = raw.toLowerCase();
  if (lower === 'zh-hk' || lower.startsWith('zh-hk-')) return 'zh-HK';
  if (/^zh-(hant|tw|mo)\b/.test(lower)) return 'zh-TW';
  if (lower === 'zh' || lower.startsWith('zh-')) return 'zh';
  return lower.split('-')[0] || 'multi';
}

async function openCallTranscribeStream(
  ai: AiBinding,
  langHint?: string,
): Promise<{ response: Response } | { error: string }> {
  const language = deepgramLanguageParam(langHint);
  // Cloudflare Workers AI WebSocket bindings serialize input keys as query params and validate string types strictly.
  const fullInput: Record<string, string> = {
    encoding: 'linear16',
    sample_rate: '16000',
    channels: '1',
    interim_results: 'true',
    smart_format: 'true',
    punctuate: 'true',
    endpointing: '350',
    language,
  };
  try {
    const out = await ai.run(STREAM_TRANSCRIBE_MODEL, fullInput, { websocket: true });
    if (out instanceof Response) return { response: out };
    return { error: 'Workers AI did not return a WebSocket response' };
  } catch (err) {
    const firstErr = err instanceof Error ? err.message : String(err);
    console.error('[calls/transcribe/stream] full params failed, retrying minimal:', firstErr);
    // Retry once with the minimal guaranteed Cloudflare Nova-3 WebSocket parameter set.
    const minimalInput: Record<string, string> = {
      encoding: 'linear16',
      sample_rate: '16000',
      interim_results: 'true',
      smart_format: 'true',
      language,
    };
    try {
      const retryOut = await ai.run(STREAM_TRANSCRIBE_MODEL, minimalInput, { websocket: true });
      if (retryOut instanceof Response) return { response: retryOut };
      return { error: firstErr || 'Workers AI did not return a WebSocket response' };
    } catch (retryErr) {
      const msg = retryErr instanceof Error ? retryErr.message : String(retryErr);
      console.error('[calls/transcribe/stream] minimal params failed:', msg);
      return { error: msg || firstErr || 'Streaming live captions unavailable' };
    }
  }
}

async function transcribeCallAudio(
  db: Database,
  billingUserId: string,
  at: number,
  ai: AiBinding,
  bytes: Uint8Array,
  langHint?: string,
): Promise<{ status: number; body: CallTranscribeResponse | { error: string } }> {
  if (bytes.length > CALL_CAPTION_MAX_WAV_BYTES) {
    return { status: 413, body: { error: 'Audio chunk too long for live captions' } };
  }
  if (!isPieceWav(bytes)) {
    return { status: 400, body: { error: 'Invalid WAV audio chunk' } };
  }
  const day = utcDay(at);
  const seconds = Math.max(1, Math.ceil((bytes.length - 44) / 32_000));
  if (!(await countSeconds(db, billingUserId, day, seconds))) {
    return { status: 429, body: { error: 'Daily transcription limit reached' } };
  }
  const input: Record<string, unknown> = {
    audio: toBase64(bytes),
    vad_filter: true,
    condition_on_previous_text: false,
  };
  if (langHint && BCP47_RE.test(langHint)) {
    input.language = langHint.split('-')[0].toLowerCase();
  }
  let out: { text?: unknown; transcription_info?: { language?: unknown } };
  try {
    out = (await ai.run(TRANSCRIBE_MODEL, input)) as {
      text?: unknown;
      transcription_info?: { language?: unknown };
    };
  } catch {
    await refundSeconds(db, billingUserId, day, seconds);
    return { status: 502, body: { error: 'Could not transcribe audio chunk' } };
  }
  if (typeof out?.text !== 'string') {
    await refundSeconds(db, billingUserId, day, seconds);
    return { status: 502, body: { error: 'Could not transcribe audio chunk' } };
  }
  const language = typeof out.transcription_info?.language === 'string' ? out.transcription_info.language : null;
  return { status: 200, body: { text: cleanWhisperCaption(out.text), language } };
}

async function translateCallText(
  db: Database,
  billingUserId: string,
  at: number,
  ai: AiBinding,
  text: string,
  to: string,
  from?: string,
): Promise<{ status: number; body: CallTranslateResponse | { error: string } }> {
  const clean = text.trim();
  if (!clean || clean.length > CALL_CAPTION_MAX_TEXT_LEN) {
    return { status: 400, body: { error: 'Caption text must be 1–600 characters' } };
  }
  const target = to.trim();
  if (!BCP47_RE.test(target)) {
    return { status: 400, body: { error: 'Invalid target language' } };
  }
  const sourceHint = typeof from === 'string' && BCP47_RE.test(from.trim()) ? from.trim() : null;
  if (sourceHint && normalizedLangTag(sourceHint) === normalizedLangTag(target)) {
    return { status: 200, body: { text: clean, from: sourceHint, to: target, unchanged: true } };
  }
  const day = utcDay(at);
  if ((await countTranslation(db, billingUserId, day)) === null) {
    return { status: 429, body: { error: 'Daily translation limit reached' } };
  }
  const res = await translatePieces(ai, [clean], target).catch(() => null);
  if (!res) {
    await refundTranslation(db, billingUserId, day);
    return { status: 502, body: { error: 'Could not translate caption' } };
  }
  const unchanged = normalizedLangTag(res.from) === normalizedLangTag(target);
  return {
    status: 200,
    body: {
      text: unchanged ? clean : res.pieces[0],
      from: res.from,
      to: target,
      unchanged,
    },
  };
}

async function summarizeCallTranscript(
  ai: AiBinding,
  vaultName: string,
  lines: { speaker: string; text: string }[],
  language?: string,
): Promise<CallSummaryResponse | null> {
  const transcriptText = lines.map((l) => `${l.speaker}: ${l.text}`).join('\n').slice(0, CALL_SUMMARY_MAX_CHARS);
  const langClause =
    language && BCP47_RE.test(language)
      ? `Write the summary, key points, and action items in language code "${language}".`
      : 'Write the summary, key points, and action items in the primary language used in the call.';
  const out = (await ai.run(TRANSLATE_MODEL, {
    messages: [
      {
        role: 'system',
        content:
          `You summarize a call transcript from the space "${vaultName}". ${langClause} ` +
          'Answer with JSON only: {"summary": concise 1-3 sentence overview, "keyPoints": array of crisp bullet strings (max 6), "actionItems": array of concrete follow-up items with owner if mentioned (max 8, or empty array if none)}. ' +
          'Be faithful to what was actually said; never invent details.',
      },
      { role: 'user', content: transcriptText },
    ],
    response_format: {
      type: 'json_schema',
      json_schema: {
        name: 'call_summary',
        strict: true,
        schema: {
          type: 'object',
          properties: {
            summary: { type: 'string' },
            keyPoints: { type: 'array', items: { type: 'string' } },
            actionItems: { type: 'array', items: { type: 'string' } },
          },
          required: ['summary', 'keyPoints', 'actionItems'],
          additionalProperties: false,
        },
      },
    },
    chat_template_kwargs: { enable_thinking: false },
    temperature: 0.2,
    max_completion_tokens: 1200,
  })) as { choices?: { message?: { content?: unknown } }[]; response?: unknown };
  const raw = out?.choices?.[0]?.message?.content ?? out?.response;
  let parsed: unknown = raw;
  if (typeof raw === 'string') {
    try {
      parsed = JSON.parse(raw.replace(/^```(?:json)?\s*|\s*```$/g, ''));
    } catch {
      return null;
    }
  }
  const obj = parsed as { summary?: unknown; keyPoints?: unknown; actionItems?: unknown } | null;
  if (
    !obj ||
    typeof obj.summary !== 'string' ||
    !Array.isArray(obj.keyPoints) ||
    !Array.isArray(obj.actionItems)
  ) {
    return null;
  }
  return {
    summary: obj.summary.trim(),
    keyPoints: obj.keyPoints.filter((x): x is string => typeof x === 'string' && x.trim().length > 0).map((x) => x.trim()),
    actionItems: obj.actionItems.filter((x): x is string => typeof x === 'string' && x.trim().length > 0).map((x) => x.trim()),
  };
}

function validPeerId(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const s = raw.trim();
  if (!s || s.length > MAX_PEER_ID_LEN || !/^[A-Za-z0-9._-]+$/.test(s)) return null;
  return s;
}

function validGuestName(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const s = raw.replace(/\s+/g, ' ').trim();
  if (!s || s.length > MAX_GUEST_NAME_LEN) return null;
  return s;
}

function validRoomName(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const s = raw.replace(/\s+/g, ' ').trim();
  if (!s || s.length > MAX_ROOM_NAME_LEN) return null;
  return s;
}

function toParticipant(r: ParticipantRow): CallParticipant {
  const isGuest = r.is_guest === 1 || !r.user_id;
  return {
    userId: r.user_id ?? `guest:${r.peer_id}`,
    peerId: r.peer_id,
    name: r.user_name,
    ...(r.user_picture ? { picture: r.user_picture } : {}),
    ...(isGuest ? { isGuest: true } : {}),
    state: r.state,
    muted: r.muted === 1,
    ...(r.deafened === 1 ? { deafened: true } : {}),
    video: r.video === 1,
    screen: r.screen === 1,
    joinedAt: r.joined_at,
    lastSeen: r.last_seen,
  };
}

function parseCoHosts(raw: string | null | undefined): string[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    const seen = new Set<string>();
    const out: string[] = [];
    for (const item of parsed) {
      if (typeof item === 'string' && item.trim() && !seen.has(item.trim())) {
        seen.add(item.trim());
        out.push(item.trim());
      }
    }
    return out;
  } catch {
    return [];
  }
}

function isCallModerator(session: Pick<CallSession, 'createdBy' | 'coHosts'>, userId: string): boolean {
  return session.createdBy === userId || (session.coHosts?.includes(userId) ?? false);
}

function toSession(row: CallRow, participants: CallParticipant[]): CallSession {
  const coHosts = parseCoHosts(row.co_hosts);
  const activeInviteToken = extractActiveInviteToken(row.invite_token);
  return {
    id: row.id,
    vaultId: row.vault_id,
    vaultName: row.vault_name,
    kind: row.kind,
    mode: row.mode,
    ...(row.drop_in === 1 ? { dropIn: true } : {}),
    ...(row.room_name ? { roomName: row.room_name } : {}),
    createdBy: row.created_by,
    creatorName: row.creator_name,
    ...(row.creator_picture ? { creatorPicture: row.creator_picture } : {}),
    state: row.state,
    createdAt: row.created_at,
    ...(row.answered_at != null ? { answeredAt: row.answered_at } : {}),
    ...(row.ended_at != null ? { endedAt: row.ended_at } : {}),
    ...(row.end_reason ? { endReason: row.end_reason } : {}),
    ...(activeInviteToken ? { inviteToken: activeInviteToken } : {}),
    ...(row.locked === 1 ? { locked: true } : {}),
    ...(row.waiting_room === 1 ? { waitingRoom: true } : {}),
    ...(coHosts.length ? { coHosts } : {}),
    participants,
  };
}

/** Strips vault/account internals so unauthenticated guests only see what's needed for this call. */
function toPublicSession(s: CallSession, opts?: { viewerPeerId?: string }): PublicCallSession {
  const joinedCount = s.participants.filter((p) => p.state === 'joined').length;
  const viewerPeerId = opts?.viewerPeerId;
  const viewer = viewerPeerId ? s.participants.find((p) => p.peerId === viewerPeerId && p.isGuest) : undefined;
  // Redact roster before a verified guest has joined (blocks pre-join peerId scraping and waiting-room peeks).
  const redactRoomRoster = !viewerPeerId || viewer?.state !== 'joined';
  const visibleParticipants = redactRoomRoster
    ? viewer
      ? [viewer]
      : []
    : s.participants.filter((p) => p.state !== 'waiting' || p.peerId === viewerPeerId);
  return {
    id: s.id,
    kind: s.kind,
    mode: s.mode,
    ...(s.dropIn ? { dropIn: true } : {}),
    ...(s.roomName ? { roomName: s.roomName } : {}),
    hostName: s.creatorName,
    ...(s.creatorPicture ? { hostPicture: s.creatorPicture } : {}),
    state: s.state,
    createdAt: s.createdAt,
    ...(s.answeredAt != null ? { answeredAt: s.answeredAt } : {}),
    ...(s.endedAt != null ? { endedAt: s.endedAt } : {}),
    ...(s.endReason ? { endReason: s.endReason } : {}),
    ...(s.locked ? { locked: true } : {}),
    ...(s.waitingRoom ? { waitingRoom: true } : {}),
    joinedCount,
    participants: visibleParticipants.map((p) => ({
      peerId: p.peerId,
      name: p.name,
      ...(p.picture ? { picture: p.picture } : {}),
      isGuest: !!p.isGuest,
      state: p.state,
      muted: p.muted,
      ...(p.deafened ? { deafened: true } : {}),
      video: p.video,
      screen: p.screen,
      joinedAt: p.joinedAt,
    })),
  };
}

/** Expires unanswered rings, ends orphaned guest-only sessions, drops stale peers, and trims old signals. */
export async function pruneStaleCalls(db: Database, now: number, opts?: { skipIdleCleanup?: boolean }): Promise<boolean> {
  const hasLive = await db
    .prepare(`SELECT 1 AS yes FROM calls WHERE state IN ('ringing', 'active') LIMIT 1`)
    .first<{ yes: number }>();
  if (!hasLive && opts?.skipIdleCleanup) return false;

  const ringCutoff = now - CALL_RING_TIMEOUT_MS;
  const inviteCutoff = now - CALL_INVITE_RING_TIMEOUT_MS;
  const peerCutoff = now - CALL_STALE_PEER_MS;
  const signalCutoff = now - CALL_SIGNAL_RETENTION_MS;
  const stmts = hasLive
    ? [
        // Drop joined or waiting peers that have gone silent.
        db
          .prepare(
            `UPDATE call_participants SET state = 'left'
             WHERE state IN ('joined', 'waiting') AND last_seen < ?
               AND call_id IN (SELECT id FROM calls WHERE state IN ('ringing', 'active'))`,
          )
          .bind(peerCutoff),
        // Mark unanswered non-invite rings past the 45s timeout as missed.
        db
          .prepare(
            `UPDATE calls SET state = 'ended', ended_at = ?, end_reason = 'missed'
             WHERE state IN ('ringing', 'active') AND state = 'ringing' AND ${NO_ACTIVE_INVITE_SQL} AND created_at < ?`,
          )
          .bind(now, ringCutoff),
        // Mark unanswered invite-link rooms past 15 minutes as cancelled.
        db
          .prepare(
            `UPDATE calls SET state = 'ended', ended_at = ?, end_reason = 'cancelled'
             WHERE state IN ('ringing', 'active') AND state = 'ringing' AND ${ACTIVE_INVITE_SQL} AND created_at < ?`,
          )
          .bind(now, inviteCutoff),
        // End ringing calls once no signed-in space member remains joined.
        db
          .prepare(
            `UPDATE calls SET state = 'ended', ended_at = ?, end_reason = 'cancelled'
             WHERE state IN ('ringing', 'active') AND state = 'ringing'
               AND NOT EXISTS (SELECT 1 FROM call_participants p WHERE p.call_id = calls.id AND p.is_guest = 0 AND p.state = 'joined')`,
          )
          .bind(now),
        // End active calls once no signed-in space member remains (prevents orphaned guest-only rooms).
        db
          .prepare(
            `UPDATE calls SET state = 'ended', ended_at = ?, end_reason = 'ended'
             WHERE state IN ('ringing', 'active') AND state = 'active'
               AND NOT EXISTS (SELECT 1 FROM call_participants p WHERE p.call_id = calls.id AND p.is_guest = 0 AND p.state = 'joined')`,
          )
          .bind(now),
        // In a direct 1-on-1 non-invite active call, if the other side timed out and only one user remains, end cleanly.
        db
          .prepare(
            `UPDATE calls SET state = 'ended', ended_at = ?, end_reason = 'ended'
             WHERE state IN ('ringing', 'active') AND state = 'active' AND mode = 'direct' AND ${NO_ACTIVE_INVITE_SQL}
               AND (SELECT COUNT(DISTINCT COALESCE(p.user_id, p.peer_id)) FROM call_participants p WHERE p.call_id = calls.id AND p.state = 'joined') < 2`,
          )
          .bind(now),
        // Mark any leftover joined/waiting participants on ended calls as left (drives from idx_call_participants_active).
        db.prepare(
          `UPDATE call_participants SET state = 'left'
           WHERE state IN ('joined', 'waiting')
             AND EXISTS (SELECT 1 FROM calls WHERE id = call_participants.call_id AND state = 'ended')`,
        ),
        // Prevent unbounded call_signals growth in long-running voice rooms.
        db.prepare(`DELETE FROM call_signals WHERE created_at < ?`).bind(signalCutoff),
      ]
    : [
        db.prepare(
          `UPDATE call_participants SET state = 'left'
           WHERE state IN ('joined', 'waiting')
             AND EXISTS (SELECT 1 FROM calls WHERE id = call_participants.call_id AND state = 'ended')`,
        ),
        db.prepare(`DELETE FROM call_signals WHERE created_at < ?`).bind(signalCutoff),
      ];
  await db.batch(stmts);
  return !!hasLive;
}

const CALL_SELECT = `SELECT c.id, c.vault_id, v.name AS vault_name, c.kind, c.mode, c.drop_in, c.room_name, c.created_by,
  CASE WHEN cm.user_id IS NULL THEN 'Former member' ELSE COALESCE(cm.alias, u.name, 'Someone') END AS creator_name,
  CASE WHEN cm.user_id IS NULL OR cm.alias IS NOT NULL THEN NULL ELSE COALESCE(u.avatar, u.picture) END AS creator_picture,
  c.state, c.created_at, c.answered_at, c.ended_at, c.end_reason, c.invite_token,
  c.locked, c.waiting_room, c.co_hosts
  FROM calls c
  JOIN vaults v ON v.id = c.vault_id
  LEFT JOIN users u ON u.id = c.created_by
  LEFT JOIN vault_members cm ON cm.vault_id = c.vault_id AND cm.user_id = c.created_by`;

const PARTICIPANT_SELECT = `SELECT p.call_id, p.user_id, p.peer_id,
  CASE
    WHEN p.is_guest = 1 OR p.user_id IS NULL THEN p.user_name
    WHEN pm.user_id IS NULL THEN 'Former member'
    ELSE COALESCE(pm.alias, p.user_name)
  END AS user_name,
  CASE
    WHEN p.is_guest = 1 OR p.user_id IS NULL THEN p.user_picture
    WHEN pm.user_id IS NULL OR pm.alias IS NOT NULL THEN NULL
    ELSE p.user_picture
  END AS user_picture,
  p.is_guest, p.state, p.muted, p.deafened, p.video, p.screen, p.joined_at, p.last_seen
  FROM call_participants p
  JOIN calls c ON c.id = p.call_id
  LEFT JOIN vault_members pm ON pm.vault_id = c.vault_id AND pm.user_id = p.user_id`;

async function resolveCallParticipantIdentity(
  db: Database,
  vaultId: string,
  user: Account,
): Promise<{ displayName: string; displayPicture: string | null; actorRef: string }> {
  const row = await db
    .prepare(`SELECT alias, alias_id FROM vault_members WHERE vault_id = ? AND user_id = ?`)
    .bind(vaultId, user.id)
    .first<{ alias: string | null; alias_id: string | null }>();
  if (row?.alias) return { displayName: row.alias, displayPicture: null, actorRef: row.alias_id ?? 'anon' };
  return { displayName: user.name, displayPicture: user.picture ?? null, actorRef: user.id };
}

/** Loads a map of `user_id -> alias_id | null` for current members of `vaultId` to mask outgoing IDs. */
async function loadVaultAliasMap(db: Database, vaultId: string): Promise<Map<string, string | null>> {
  const { results } = await db
    .prepare(`SELECT user_id, alias_id FROM vault_members WHERE vault_id = ?`)
    .bind(vaultId)
    .all<{ user_id: string; alias_id: string | null }>();
  return new Map(results.map((r) => [r.user_id, r.alias_id]));
}

function maskCallUserId(rawId: string, viewerId: string, memberAliases: Map<string, string | null>): string {
  if (!rawId || rawId === viewerId || rawId.startsWith('guest:')) return rawId;
  if (memberAliases.has(rawId)) return memberAliases.get(rawId) ?? rawId;
  return 'former';
}

function maskCallSessionWithMap(session: CallSession, viewerId: string, memberAliases: Map<string, string | null>): CallSession {
  const mask = (id: string) => maskCallUserId(id, viewerId, memberAliases);
  return {
    ...session,
    createdBy: mask(session.createdBy),
    ...(session.coHosts ? { coHosts: session.coHosts.map(mask) } : {}),
    participants: session.participants.map((p) => (p.isGuest ? p : { ...p, userId: mask(p.userId) })),
  };
}

async function maskCallSession(db: Database, session: CallSession | null, viewerId: string): Promise<CallSession | null> {
  if (!session) return null;
  const aliases = await loadVaultAliasMap(db, session.vaultId);
  return maskCallSessionWithMap(session, viewerId, aliases);
}

async function getCallSessionForViewer(db: Database, callId: string, viewerId: string): Promise<CallSession | null> {
  const session = await getCallSession(db, callId);
  return maskCallSession(db, session, viewerId);
}

async function getCallSession(db: Database, callId: string): Promise<CallSession | null> {
  const [row, parts] = await Promise.all([
    db.prepare(`${CALL_SELECT} WHERE c.id = ?`).bind(callId).first<CallRow>(),
    db
      .prepare(`${PARTICIPANT_SELECT} WHERE p.call_id = ? ORDER BY p.joined_at ASC, p.peer_id ASC`)
      .bind(callId)
      .all<ParticipantRow>(),
  ]);
  if (!row) return null;
  return toSession(row, parts.results.map(toParticipant));
}

/** Resolves a call by an active (non-revoked) invite token for pre-join lobby and new guest joins. */
async function getCallByActiveInviteToken(db: Database, rawToken: string): Promise<CallSession | null> {
  const token = validInviteToken(rawToken);
  if (!token) return null;
  const row = await db
    .prepare(
      `${CALL_SELECT}
       WHERE (c.invite_token = ? OR substr(c.invite_token, 1, length(?) + 1) = ? || '|')
         AND v.encryption IS NULL AND v.lock != 'pin' AND v.members_need_pin = 0`,
    )
    .bind(token, token, token)
    .first<CallRow>();
  if (!row) return null;
  const parts = await db
    .prepare(`${PARTICIPANT_SELECT} WHERE p.call_id = ? ORDER BY p.joined_at ASC, p.peer_id ASC`)
    .bind(row.id)
    .all<ParticipantRow>();
  return toSession(row, parts.results.map(toParticipant));
}

/**
 * Resolves a call for an already-registered guest peer using either an active or recently revoked invite token,
 * so revoking or rotating the invite link blocks new guests without kicking already-connected/waiting guests.
 */
async function getCallIdForGuestToken(
  db: Database,
  rawToken: string,
  peerId: string,
  opts?: { allowEnded?: boolean; allowWaiting?: boolean; allowLeft?: boolean },
): Promise<{ callId: string; state: CallSessionState; guestState: ParticipantState } | 'not_found' | 'not_guest'> {
  const token = validInviteToken(rawToken);
  if (!token) return 'not_found';
  const row = await db
    .prepare(
      `SELECT c.id, c.state, p.state AS guest_state
       FROM calls c
       JOIN vaults v ON v.id = c.vault_id
       LEFT JOIN call_participants p ON p.call_id = c.id AND p.peer_id = ? AND p.is_guest = 1
       WHERE c.invite_token IS NOT NULL
         AND (instr('|' || c.invite_token || '|', '|' || ? || '|') > 0
              OR instr('|' || c.invite_token || '|', '|revoked:' || ? || '|') > 0)
         AND v.encryption IS NULL AND v.lock != 'pin' AND v.members_need_pin = 0`,
    )
    .bind(peerId, token, token)
    .first<{ id: string; state: CallSessionState; guest_state: ParticipantState | null }>();
  if (!row) return 'not_found';
  if (!row.guest_state) return 'not_guest';
  if (!opts?.allowEnded && row.state === 'ended') return 'not_found';
  const validState =
    row.guest_state === 'joined' ||
    (opts?.allowWaiting && row.guest_state === 'waiting') ||
    (opts?.allowLeft && (row.guest_state === 'left' || row.guest_state === 'declined'));
  if (!validState) return 'not_guest';
  return { callId: row.id, state: row.state, guestState: row.guest_state };
}

async function listActiveCallsForUser(db: Database, userId: string): Promise<CallSession[]> {
  const { results: rows } = await db
    .prepare(
      `SELECT c.id, c.vault_id, v.name AS vault_name, c.kind, c.mode, c.drop_in, c.room_name, c.created_by,
              CASE WHEN cm.user_id IS NULL THEN 'Former member' ELSE COALESCE(cm.alias, u.name, 'Someone') END AS creator_name,
              CASE WHEN cm.user_id IS NULL OR cm.alias IS NOT NULL THEN NULL ELSE COALESCE(u.avatar, u.picture) END AS creator_picture,
              c.state, c.created_at, c.answered_at, c.ended_at, c.end_reason, c.invite_token,
              c.locked, c.waiting_room, c.co_hosts
       FROM calls c
       JOIN vault_access a ON a.vault_id = c.vault_id AND a.user_id = ?
       JOIN vaults v ON v.id = c.vault_id
       LEFT JOIN users u ON u.id = c.created_by
       LEFT JOIN vault_members cm ON cm.vault_id = c.vault_id AND cm.user_id = c.created_by
       WHERE c.state IN ('ringing', 'active')
       ORDER BY c.created_at DESC
       LIMIT 200`,
    )
    .bind(userId)
    .all<CallRow>();
  if (!rows.length) return [];
  const ids = rows.map((r) => r.id);
  const vaultIds = [...new Set(rows.map((r) => r.vault_id))];
  const [{ results: parts }, { results: aliasRows }] = await Promise.all([
    db
      .prepare(`${PARTICIPANT_SELECT} WHERE p.call_id IN (SELECT value FROM json_each(?)) ORDER BY p.joined_at ASC, p.peer_id ASC`)
      .bind(JSON.stringify(ids))
      .all<ParticipantRow>(),
    db
      .prepare(`SELECT vault_id, user_id, alias_id FROM vault_members WHERE vault_id IN (SELECT value FROM json_each(?))`)
      .bind(JSON.stringify(vaultIds))
      .all<{ vault_id: string; user_id: string; alias_id: string | null }>(),
  ]);
  const byCall = new Map<string, CallParticipant[]>();
  for (const p of parts) {
    const list = byCall.get(p.call_id) ?? [];
    list.push(toParticipant(p));
    byCall.set(p.call_id, list);
  }
  const aliasesByVault = new Map<string, Map<string, string | null>>();
  for (const a of aliasRows) {
    let m = aliasesByVault.get(a.vault_id);
    if (!m) {
      m = new Map();
      aliasesByVault.set(a.vault_id, m);
    }
    m.set(a.user_id, a.alias_id);
  }
  return rows.map((r) =>
    maskCallSessionWithMap(toSession(r, byCall.get(r.id) ?? []), userId, aliasesByVault.get(r.vault_id) ?? new Map()),
  );
}

async function vaultMemberIds(db: Database, vaultId: string): Promise<string[]> {
  const { results } = await db
    .prepare(`SELECT DISTINCT user_id FROM vault_access WHERE vault_id = ?`)
    .bind(vaultId)
    .all<{ user_id: string }>();
  return results.map((r) => r.user_id);
}

async function userHasVaultAccess(db: Database, userId: string, vaultId: string): Promise<boolean> {
  const row = await db
    .prepare(`SELECT 1 AS ok FROM vault_access WHERE user_id = ? AND vault_id = ?`)
    .bind(userId, vaultId)
    .first<{ ok: number }>();
  return !!row;
}

async function userCanWriteVault(db: Database, userId: string, vaultId: string): Promise<boolean> {
  const row = await db
    .prepare(`SELECT 1 AS ok FROM vault_access a WHERE a.user_id = ? AND a.vault_id = ? AND ${CAN_WRITE_ACCESS('a')}`)
    .bind(userId, vaultId)
    .first<{ ok: number }>();
  return !!row;
}

async function signApnsJwt(keyId: string, teamId: string, privateKeyPem: string, nowSec: number): Promise<string> {
  const b64url = (bytes: Uint8Array) => {
    let bin = '';
    for (const b of bytes) bin += String.fromCharCode(b);
    return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  };
  const header = b64url(new TextEncoder().encode(JSON.stringify({ alg: 'ES256', kid: keyId })));
  const claims = b64url(new TextEncoder().encode(JSON.stringify({ iss: teamId, iat: nowSec })));
  const cleanPem = privateKeyPem.replace(/\\n/g, '').replace(/-----BEGIN [^-]+-----|-----END [^-]+-----|\s+/g, '');
  const rawKey = Uint8Array.from(atob(cleanPem), (ch) => ch.charCodeAt(0));
  const cryptoKey = await crypto.subtle.importKey('pkcs8', rawKey, { name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign']);
  const sig = new Uint8Array(
    await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, cryptoKey, new TextEncoder().encode(`${header}.${claims}`)),
  );
  return `${header}.${claims}.${b64url(sig)}`;
}

const CALL_PUSH_PRIVACY_COLS = `
  (v.encryption IS NOT NULL OR v.lock = 'pin' OR m.pin_hash IS NOT NULL OR m.encryption IS NOT NULL) AS is_private,
  (CASE WHEN m.role = 'owner' THEN v.hidden ELSE m.hidden END) AS is_hidden,
  (CASE WHEN m.role = 'owner' THEN v.locked_display ELSE m.locked_display END) AS locked_display`;

function resolveCallPushDisplay(
  row: { is_private: number; is_hidden: number; locked_display: string | null },
  vaultName: string,
  callerDisplayName: string,
) {
  const ld = row.is_private ? jsonColumn(row.locked_display, parseLockedDisplay) : null;
  const isHidden = !!row.is_private && !!row.is_hidden;
  const hideCaller = isHidden || ld?.style === 'disguise';
  const shownVaultName = isHidden ? null : ld?.style === 'disguise' && ld.name ? ld.name : vaultName;
  return { isHidden, hideCaller, shownVaultName, nativeVaultName: shownVaultName ?? 'Notes', nativeCaller: hideCaller ? 'Someone' : callerDisplayName };
}

async function notifyNativeCallPushes(
  db: Database,
  env: Bindings,
  caller: Account,
  session: CallSession,
  now: number,
  webFetch: WebFetch,
  callerDisplayName: string,
): Promise<void> {
  const hasApns = !!(env.APNS_KEY_ID && env.APNS_TEAM_ID && env.APNS_PRIVATE_KEY && env.APNS_BUNDLE_ID);
  const hasFcm = !!(env.FCM_PROJECT_ID && env.FCM_ACCESS_TOKEN);
  if (!hasApns && !hasFcm) return;

  const { results } = await db
    .prepare(
      `SELECT d.id, d.platform, d.token, ${CALL_PUSH_PRIVACY_COLS}
       FROM vault_access a
       JOIN vaults v ON v.id = a.vault_id
       JOIN vault_members m ON m.vault_id = a.vault_id AND m.user_id = a.user_id
       JOIN device_push_tokens d ON d.user_id = a.user_id
       WHERE a.vault_id = ? AND a.user_id != ? AND m.archived_at IS NULL`,
    )
    .bind(session.vaultId, caller.id)
    .all<{ id: string; platform: 'ios_voip' | 'android_fcm'; token: string; is_private: number; is_hidden: number; locked_display: string | null }>();
  if (!results.length) return;

  const stale: string[] = [];
  let apnsJwt: string | null = null;
  if (hasApns && results.some((r) => r.platform === 'ios_voip')) {
    apnsJwt = await signApnsJwt(env.APNS_KEY_ID!, env.APNS_TEAM_ID!, env.APNS_PRIVATE_KEY!, Math.floor(now / 1000)).catch(() => null);
  }
  const apnsHost = env.APNS_SANDBOX === 'true' ? 'https://api.sandbox.push.apple.com' : 'https://api.push.apple.com';

  for (const row of results) {
    const { isHidden, nativeVaultName: shownVaultName, nativeCaller: shownCaller } = resolveCallPushDisplay(row, session.vaultName, callerDisplayName);
    if (isHidden) continue;
    if (row.platform === 'ios_voip' && apnsJwt) {
      const res = await fetchWithTimeout(
        webFetch,
        `${apnsHost}/3/device/${encodeURIComponent(row.token)}`,
        {
          method: 'POST',
          headers: {
            authorization: `bearer ${apnsJwt}`,
            'apns-topic': `${env.APNS_BUNDLE_ID}.voip`,
            'apns-push-type': 'voip',
            'apns-priority': '10',
            'apns-expiration': String(Math.floor(now / 1000) + 45),
            'content-type': 'application/json',
          },
          body: JSON.stringify({
            callId: session.id,
            vaultId: session.vaultId,
            vaultName: shownVaultName,
            callerName: shownCaller,
            kind: session.kind,
            mode: session.mode,
          }),
        },
        8_000,
      ).catch(() => null);
      if (res && !res.ok) {
        if (res.status === 410) {
          stale.push(row.id);
        } else if (res.status === 400) {
          const reason = await res.text().catch(() => '');
          if (/BadDeviceToken|DeviceTokenNotForTopic|Unregistered/i.test(reason)) stale.push(row.id);
        }
      }
    } else if (row.platform === 'android_fcm' && hasFcm) {
      const res = await fetchWithTimeout(
        webFetch,
        `https://fcm.googleapis.com/v1/projects/${encodeURIComponent(env.FCM_PROJECT_ID!)}/messages:send`,
        {
          method: 'POST',
          headers: {
            authorization: `Bearer ${env.FCM_ACCESS_TOKEN}`,
            'content-type': 'application/json',
          },
          body: JSON.stringify({
            message: {
              token: row.token,
              android: { priority: 'HIGH', ttl: '45s' },
              data: {
                type: 'incoming_call',
                callId: session.id,
                vaultId: session.vaultId,
                vaultName: shownVaultName,
                callerName: shownCaller,
                kind: session.kind,
                mode: session.mode,
              },
            },
          }),
        },
        8_000,
      ).catch(() => null);
      if (res && (res.status === 404 || res.status === 410)) stale.push(row.id);
    }
  }
  if (stale.length) {
    await db
      .prepare(`DELETE FROM device_push_tokens WHERE id IN (SELECT value FROM json_each(?))`)
      .bind(JSON.stringify(stale))
      .run()
      .catch(() => undefined);
  }
}

async function notifyIncomingCallPush(
  db: Database,
  env: Bindings,
  caller: Account,
  session: CallSession,
  now: number,
  webFetch: WebFetch,
  override?: SendPush,
): Promise<void> {
  const callerRow = await db
    .prepare(`SELECT alias FROM vault_members WHERE vault_id = ? AND user_id = ?`)
    .bind(session.vaultId, caller.id)
    .first<{ alias: string | null }>();
  const callerDisplayName = callerRow?.alias || caller.name;
  await notifyNativeCallPushes(db, env, caller, session, now, webFetch, callerDisplayName).catch((err) =>
    console.error('Native call push failed', err),
  );
  const send = pushSender(env, now, override);
  if (!send) return;

  const { results } = await db
    .prepare(
      `SELECT s.id AS sub_id, s.endpoint, s.p256dh, s.auth, ${CALL_PUSH_PRIVACY_COLS}
       FROM vault_access a
       JOIN vaults v ON v.id = a.vault_id
       JOIN vault_members m ON m.vault_id = a.vault_id AND m.user_id = a.user_id
       JOIN push_subscriptions s ON s.user_id = a.user_id
       WHERE a.vault_id = ? AND a.user_id != ? AND m.archived_at IS NULL`,
    )
    .bind(session.vaultId, caller.id)
    .all<{ sub_id: string; endpoint: string; p256dh: string; auth: string; is_private: number; is_hidden: number; locked_display: string | null }>();
  if (!results.length) return;
  const label = session.kind === 'video' ? 'video call' : 'voice call';
  const gone: string[] = [];
  for (const sub of results) {
    const { isHidden, hideCaller, shownVaultName } = resolveCallPushDisplay(sub, session.vaultName, callerDisplayName);
    if (isHidden) continue;
    const payload = {
      title: hideCaller ? 'Incoming call' : `${callerDisplayName} is calling`,
      body: shownVaultName
        ? session.mode === 'group'
          ? `Group ${label} in ${shownVaultName}`
          : `Incoming ${label} in ${shownVaultName}`
        : `Incoming ${label}`,
      url: `/journal?vault=${encodeURIComponent(session.vaultId)}&call=${encodeURIComponent(session.id)}`,
      tag: `call:${session.id}`,
    };
    const res = await send(sub, payload).catch(() => 'error' as const);
    if (res === 'gone') gone.push(sub.sub_id);
  }
  if (gone.length) {
    await db
      .prepare(`DELETE FROM push_subscriptions WHERE id IN (SELECT value FROM json_each(?))`)
      .bind(JSON.stringify(gone))
      .run()
      .catch(() => undefined);
  }
}

async function resolveIceServers(env: Bindings, webFetch: WebFetch): Promise<IceServerEntry[]> {
  if (env.ICE_SERVERS_JSON) {
    try {
      const parsed = JSON.parse(env.ICE_SERVERS_JSON);
      if (Array.isArray(parsed) && parsed.length > 0) return parsed as IceServerEntry[];
    } catch {
      // Fall through to defaults/Cloudflare TURN.
    }
  }
  if (env.TURN_KEY_ID && env.TURN_API_TOKEN) {
    try {
      const res = await fetchWithTimeout(
        webFetch,
        `https://rtc.live.cloudflare.com/v1/turn/keys/${encodeURIComponent(env.TURN_KEY_ID)}/credentials/generate-ice-servers`,
        {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${env.TURN_API_TOKEN}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ ttl: 3600 }),
        },
        5_000,
      );
      if (res.ok) {
        const data = (await res.json()) as { iceServers?: IceServerEntry | IceServerEntry[] };
        if (Array.isArray(data.iceServers) && data.iceServers.length) return data.iceServers;
        if (data.iceServers && !Array.isArray(data.iceServers)) return [data.iceServers];
      }
    } catch (err) {
      console.error('Could not fetch Cloudflare TURN credentials', err);
    }
  }
  return DEFAULT_ICE_SERVERS;
}

function parseSignalRow(r: SignalRow): CallSignalEvent {
  let payload: unknown = null;
  try {
    payload = JSON.parse(r.payload);
  } catch {
    payload = null;
  }
  return {
    id: r.id,
    callId: r.call_id,
    fromPeer: r.from_peer,
    fromUser: r.from_user,
    ...(r.to_peer ? { toPeer: r.to_peer } : {}),
    kind: r.kind,
    payload,
    createdAt: r.created_at,
  };
}

const encoder = new TextEncoder();
const sse = (event: string, data: unknown) => encoder.encode(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);

function stateSignature(s: CallSession, viewerPeerId?: string): string {
  const pub = viewerPeerId ? toPublicSession(s, { viewerPeerId }) : null;
  if (pub) {
    return JSON.stringify([
      pub.state,
      pub.answeredAt ?? 0,
      pub.endedAt ?? 0,
      pub.endReason ?? '',
      pub.dropIn ? 1 : 0,
      pub.roomName ?? '',
      pub.locked ? 1 : 0,
      pub.waitingRoom ? 1 : 0,
      pub.joinedCount ?? 0,
      pub.participants.map((p) => [p.peerId, p.state, p.muted, !!p.deafened, p.video, p.screen]),
    ]);
  }
  return JSON.stringify([
    s.state,
    s.answeredAt ?? 0,
    s.endedAt ?? 0,
    s.endReason ?? '',
    s.inviteToken ?? '',
    s.dropIn ? 1 : 0,
    s.roomName ?? '',
    s.locked ? 1 : 0,
    s.waitingRoom ? 1 : 0,
    s.coHosts ?? [],
    s.participants.map((p) => [p.peerId, p.state, p.muted, !!p.deafened, p.video, p.screen]),
  ]);
}

/** Shared SSE responder for both authenticated members and public guest peers. */
function buildCallEventStream(
  db: Database,
  callId: string,
  peerId: string,
  afterParam: number,
  timeoutMs: number,
  signal: AbortSignal,
  now: () => number,
  opts: { publicView?: boolean; viewerUserId?: string; refreshPeer?: () => Promise<unknown> } = {},
): Response {
  let cleanup: (() => void) | null = null;
  let cancelStream: (() => void) | null = null;
  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      let closed = false;
      let wake: (() => void) | null = null;
      let pendingWake = false;
      const close = () => {
        if (closed) return;
        closed = true;
        cleanup?.();
        cleanup = null;
        try {
          controller.close();
        } catch {
          // Stream already closed by client disconnect.
        }
      };
      const unsub = subscribeCall(callId, () => {
        const fn = wake;
        wake = null;
        if (fn) fn();
        else pendingWake = true;
      });
      const onAbort = () => {
        const fn = wake;
        wake = null;
        fn?.();
        close();
      };
      cancelStream = onAbort;
      signal.addEventListener('abort', onAbort, { once: true });
      cleanup = () => {
        unsub();
        signal.removeEventListener('abort', onAbort);
      };

      const waitStep = (ms: number) =>
        new Promise<boolean>((resolve) => {
          if (closed || signal.aborted) return resolve(false);
          if (pendingWake) {
            pendingWake = false;
            return resolve(true);
          }
          const t = setTimeout(() => {
            wake = null;
            resolve(false);
          }, ms);
          wake = () => {
            clearTimeout(t);
            resolve(true);
          };
        });

      let lastId = afterParam;
      let lastSig = '';
      let lastPrune = 0;

      const flush = async (): Promise<boolean> => {
        const at = now();
        if (at - lastPrune >= SSE_PRUNE_INTERVAL_MS) {
          lastPrune = at;
          await pruneStaleCalls(db, at);
        }
        const session = await getCallSession(db, callId);
        if (!session || closed) return true;
        if (!opts.publicView && opts.viewerUserId) {
          // Immediately terminate stream if member lost vault access (removed or withheld).
          if (!(await userHasVaultAccess(db, opts.viewerUserId, session.vaultId))) return true;
        }
        const memberAliases = !opts.publicView && opts.viewerUserId ? await loadVaultAliasMap(db, session.vaultId) : null;
        const outgoingSession =
          !opts.publicView && opts.viewerUserId && memberAliases
            ? maskCallSessionWithMap(session, opts.viewerUserId, memberAliases)
            : session;
        const sig = stateSignature(outgoingSession, opts.publicView ? peerId : undefined);
        if (sig !== lastSig) {
          lastSig = sig;
          controller.enqueue(sse('state', opts.publicView ? toPublicSession(session, { viewerPeerId: peerId }) : outgoingSession));
        }
        const viewer = opts.publicView
          ? session.participants.find((p) => p.peerId === peerId && p.isGuest)
          : session.participants.find((p) => p.peerId === peerId && p.userId === opts.viewerUserId && !p.isGuest);
        const viewerJoined = viewer?.state === 'joined';
        if (!opts.publicView && !viewerJoined) {
          // Member was kicked or left mid-stream: final state was emitted above; stop delivering signals.
          return true;
        }
        const viewerJoinedAt = viewer?.joinedAt ?? 0;
        const { results: sigs } = viewerJoined
          ? await db
              .prepare(
                `SELECT id, call_id, from_peer, from_user, to_peer, kind, payload, created_at
                 FROM call_signals
                 WHERE call_id = ? AND id > ? AND from_peer != ?
                   AND (to_peer = ? OR (to_peer IS NULL AND created_at >= ?))
                 ORDER BY id ASC LIMIT 100`,
              )
              .bind(callId, lastId, peerId, peerId, viewerJoinedAt)
              .all<SignalRow>()
          : await db
              .prepare(
                `SELECT id, call_id, from_peer, from_user, to_peer, kind, payload, created_at
                 FROM call_signals
                 WHERE call_id = ? AND id > ? AND kind = 'control' AND to_peer = ?
                 ORDER BY id ASC LIMIT 50`,
              )
              .bind(callId, lastId, peerId)
              .all<SignalRow>();
        for (const r of sigs) {
          lastId = r.id;
          if (!closed) {
            const ev = parseSignalRow(r);
            const maskedEv = opts.publicView
              ? { ...ev, fromUser: '' }
              : opts.viewerUserId && memberAliases
                ? { ...ev, fromUser: maskCallUserId(ev.fromUser, opts.viewerUserId, memberAliases) }
                : ev;
            controller.enqueue(sse('signal', maskedEv));
          }
        }
        if (opts.publicView && viewer && viewer.state !== 'joined' && viewer.state !== 'waiting') {
          return true;
        }
        return session.state === 'ended';
      };

      try {
        if (opts.refreshPeer) await opts.refreshPeer().catch(() => undefined);
        if (await flush()) return close();

        const deadline = Date.now() + timeoutMs;
        while (!closed && !signal.aborted) {
          const left = deadline - Date.now();
          if (left <= 0) break;
          await waitStep(Math.min(SSE_POLL_INTERVAL_MS, left));
          if (closed || signal.aborted) break;
          if (await flush()) return close();
        }
        if (!closed && !signal.aborted) {
          controller.enqueue(sse('done', {}));
          controller.enqueue(encoder.encode(': keepalive\n\n'));
        }
      } catch (err) {
        console.error('Call event stream error', err);
      } finally {
        close();
      }
    },
    cancel() {
      cancelStream?.();
      cancelStream = null;
      cleanup?.();
      cleanup = null;
    },
  });

  return new Response(stream, {
    status: 200,
    headers: {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      'X-Accel-Buffering': 'no',
    },
  });
}

/** Public unauthenticated guest endpoints for invite-to-call (`/api/public/calls/:token/*`). */
export function callPublicRoutes(
  app: Hono<AppEnv>,
  now: () => number = Date.now,
  webFetch: WebFetch = (input, init) => fetch(input, init),
) {
  /** Pre-join lobby snapshot + ICE servers for a guest call link. */
  app.get('/public/calls/:token', async (c) => {
    const token = validInviteToken(c.req.param('token'));
    if (!token) return c.json({ error: 'Call not found' }, 404);
    await pruneStaleCalls(c.env.DB, now());
    const session = await getCallByActiveInviteToken(c.env.DB, token);
    if (!session) return c.json({ error: 'Call not found' }, 404);
    const iceServers = await resolveIceServers(c.env, webFetch);
    return c.json({ call: toPublicSession(session), iceServers });
  });

  /** Joins a call as a guest using a display name and fresh peer ID. */
  app.post('/public/calls/:token/join', async (c) => {
    const token = validInviteToken(c.req.param('token'));
    const body = await c.req.json<{ name?: unknown; peer_id?: unknown; video?: unknown; muted?: unknown }>().catch(() => null);
    const name = validGuestName(body?.name);
    const peerId = validPeerId(body?.peer_id);
    if (!name || !peerId) return c.json({ error: 'Enter your name to join the call' }, 400);
    if (!token) return c.json({ error: 'Call not found' }, 404);

    const at = now();
    await pruneStaleCalls(c.env.DB, at);
    const current = await getCallByActiveInviteToken(c.env.DB, token);
    if (!current) return c.json({ error: 'Call not found' }, 404);
    if (current.state === 'ended') return c.json({ error: 'This call has ended', call: toPublicSession(current) }, 409);
    // Reject any peer_id collision (member or guest) so unauthenticated callers cannot hijack peers or bypass lock/waiting room.
    if (current.participants.some((p) => p.peerId === peerId)) {
      return c.json({ error: 'Peer ID is already in use' }, 409);
    }
    if (current.locked) {
      return c.json({ error: 'This call is locked by the host', call: toPublicSession(current) }, 423);
    }

    const video = typeof body?.video === 'boolean' ? (body.video ? 1 : 0) : current.kind === 'video' ? 1 : 0;
    const muted = body?.muted === true ? 1 : 0;
    const nextState: ParticipantState = current.waitingRoom ? 'waiting' : 'joined';
    const shouldActivate = nextState === 'joined' && current.state === 'ringing';

    const joinOutcomes = await c.env.DB.batch<{ peer_id: string }>([
      c.env.DB
        .prepare(
          `INSERT INTO call_participants (call_id, user_id, peer_id, user_name, user_picture, is_guest, state, muted, deafened, video, screen, joined_at, last_seen)
           VALUES (?, NULL, ?, ?, NULL, 1, ?, ?, 0, ?, 0, ?, ?)
           ON CONFLICT(call_id, peer_id) DO NOTHING
           RETURNING peer_id`,
        )
        .bind(current.id, peerId, name, nextState, muted, video, at, at),
      ...(shouldActivate
        ? [
            c.env.DB
              .prepare(
                `UPDATE calls SET state = 'active', answered_at = COALESCE(answered_at, ?)
                 WHERE id = ? AND EXISTS (SELECT 1 FROM call_participants WHERE call_id = ? AND peer_id = ? AND is_guest = 1 AND state = 'joined')`,
              )
              .bind(at, current.id, current.id, peerId),
          ]
        : []),
    ]);
    if (!joinOutcomes[0].results.length) return c.json({ error: 'Peer ID is already in use' }, 409);
    notifyCall(current.id);
    const updated = (await getCallSession(c.env.DB, current.id))!;
    return c.json({ call: toPublicSession(updated, { viewerPeerId: peerId }) });
  });

  /** Guest leaves the call (leaves the room open if a space member is still in, so guests can rejoin). */
  app.post('/public/calls/:token/leave', async (c) => {
    const token = c.req.param('token').trim();
    const body = await c.req.json<{ peer_id?: unknown }>().catch(() => null);
    const peerId = validPeerId(body?.peer_id);
    if (!peerId) return c.json({ error: 'Missing peer_id' }, 400);

    const at = now();
    const resolved = await getCallIdForGuestToken(c.env.DB, token, peerId, { allowEnded: true, allowWaiting: true, allowLeft: true });
    if (resolved === 'not_found') return c.json({ error: 'Call not found' }, 404);
    if (resolved === 'not_guest') return c.json({ error: 'Not in call' }, 403);
    const current = (await getCallSession(c.env.DB, resolved.callId))!;

    const leftGuest = await c.env.DB
      .prepare(
        `UPDATE call_participants SET state = 'left', last_seen = ?
         WHERE call_id = ? AND peer_id = ? AND is_guest = 1 AND state IN ('joined', 'waiting')
         RETURNING peer_id`,
      )
      .bind(at, current.id, peerId)
      .first<{ peer_id: string }>();
    if (!leftGuest) return c.json({ call: toPublicSession(current, { viewerPeerId: peerId }) });

    if (current.state !== 'ended') {
      await c.env.DB
        .prepare(
          `INSERT INTO call_signals (call_id, from_peer, from_user, to_peer, kind, payload, created_at)
           VALUES (?, ?, ?, NULL, 'bye', '{}', ?)`,
        )
        .bind(current.id, peerId, `guest:${peerId}`, at)
        .run();

      const remaining = await c.env.DB
        .prepare(
          `SELECT COUNT(*) AS peers, SUM(CASE WHEN is_guest = 0 THEN 1 ELSE 0 END) AS members
           FROM call_participants WHERE call_id = ? AND state = 'joined'`,
        )
        .bind(current.id)
        .first<{ peers: number; members: number | null }>();
      if ((remaining?.peers ?? 0) === 0 || (remaining?.members ?? 0) === 0) {
        await c.env.DB.batch([
          c.env.DB
            .prepare(`UPDATE calls SET state = 'ended', ended_at = ?, end_reason = 'ended' WHERE id = ? AND state != 'ended'`)
            .bind(at, current.id),
          c.env.DB
            .prepare(`UPDATE call_participants SET state = 'left' WHERE call_id = ? AND state IN ('joined', 'waiting')`)
            .bind(current.id),
        ]);
      }
      notifyCall(current.id);
    }
    const updated = (await getCallSession(c.env.DB, current.id))!;
    return c.json({ call: toPublicSession(updated) });
  });

  /** Guest media state & heartbeat. */
  app.post('/public/calls/:token/state', async (c) => {
    const token = c.req.param('token').trim();
    const body = await c.req
      .json<{ peer_id?: unknown; muted?: unknown; deafened?: unknown; video?: unknown; screen?: unknown }>()
      .catch(() => null);
    const peerId = validPeerId(body?.peer_id);
    if (!peerId) return c.json({ error: 'Missing peer_id' }, 400);

    const resolved = await getCallIdForGuestToken(c.env.DB, token, peerId, { allowWaiting: true });
    if (resolved === 'not_found') return c.json({ error: 'Call not found' }, 404);
    if (resolved === 'not_guest') return c.json({ error: 'Not in call' }, 404);

    const existing = await c.env.DB
      .prepare(
        `SELECT muted, deafened, video, screen FROM call_participants WHERE call_id = ? AND peer_id = ? AND is_guest = 1 AND state IN ('joined', 'waiting')`,
      )
      .bind(resolved.callId, peerId)
      .first<{ muted: number; deafened: number; video: number; screen: number }>();
    if (!existing) return c.json({ error: 'Not in call' }, 404);

    const at = now();
    const deafened =
      typeof body?.deafened === 'boolean' ? (body.deafened ? 1 : 0) : body?.muted === false ? 0 : existing.deafened;
    const muted = deafened === 1 ? 1 : typeof body?.muted === 'boolean' ? (body.muted ? 1 : 0) : existing.muted;
    const video = typeof body?.video === 'boolean' ? (body.video ? 1 : 0) : existing.video;
    const screen = typeof body?.screen === 'boolean' ? (body.screen ? 1 : 0) : existing.screen;
    const changed =
      muted !== existing.muted || deafened !== existing.deafened || video !== existing.video || screen !== existing.screen;

    await c.env.DB
      .prepare(
        `UPDATE call_participants SET muted = ?, deafened = ?, video = ?, screen = ?, last_seen = ? WHERE call_id = ? AND peer_id = ? AND is_guest = 1`,
      )
      .bind(muted, deafened, video, screen, at, resolved.callId, peerId)
      .run();

    if (changed) notifyCall(resolved.callId);
    return c.json({ ok: true });
  });

  /** Guest WebRTC signaling relay. */
  app.post('/public/calls/:token/signal', async (c) => {
    const token = c.req.param('token').trim();
    const body = await c.req.json<{ from_peer?: unknown; to_peer?: unknown; kind?: unknown; payload?: unknown }>().catch(() => null);
    const fromPeer = validPeerId(body?.from_peer);
    const toPeer = body?.to_peer == null ? null : validPeerId(body.to_peer);
    const kind = body?.kind as CallSignalKind;
    if (!fromPeer || !VALID_SIGNALS.has(kind) || (body?.to_peer != null && !toPeer)) {
      return c.json({ error: 'Invalid signal' }, 400);
    }
    const serialized = JSON.stringify(body?.payload ?? null);
    if (serialized.length > MAX_SIGNAL_BYTES) return c.json({ error: 'Signal payload too large' }, 413);

    const resolved = await getCallIdForGuestToken(c.env.DB, token, fromPeer);
    if (resolved === 'not_found') return c.json({ error: 'Call not found' }, 404);
    if (resolved === 'not_guest') return c.json({ error: 'Not joined in this call' }, 403);

    const at = now();
    const row = await c.env.DB
      .prepare(
        `INSERT INTO call_signals (call_id, from_peer, from_user, to_peer, kind, payload, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?) RETURNING id`,
      )
      .bind(resolved.callId, fromPeer, `guest:${fromPeer}`, toPeer, kind, serialized, at)
      .first<{ id: number }>();
    notifyCall(resolved.callId);
    return c.json({ id: row?.id ?? 0 }, 201);
  });

  /** Guest SSE event stream for a specific invited call (strictly bound to a registered guest peer). */
  app.get('/public/calls/:token/events', async (c) => {
    const token = c.req.param('token').trim();
    const peerId = validPeerId(c.req.query('peer'));
    const afterParam = Number(c.req.query('after') ?? 0);
    const rawTimeout = Number(c.req.query('timeout') ?? SSE_DEFAULT_TIMEOUT_MS);
    if (!peerId) return c.json({ error: 'Missing peer' }, 400);
    if (!Number.isSafeInteger(afterParam) || afterParam < 0) return c.json({ error: 'Invalid cursor' }, 400);
    const timeoutMs = Number.isFinite(rawTimeout) && rawTimeout > 0 ? Math.min(rawTimeout, SSE_MAX_TIMEOUT_MS) : SSE_DEFAULT_TIMEOUT_MS;

    const resolved = await getCallIdForGuestToken(c.env.DB, token, peerId, {
      allowEnded: true,
      allowWaiting: true,
      allowLeft: true,
    });
    if (resolved === 'not_found') return c.json({ error: 'Call not found' }, 404);
    if (resolved === 'not_guest') return c.json({ error: 'Not a guest in this call' }, 403);

    return buildCallEventStream(c.env.DB, resolved.callId, peerId, afterParam, timeoutMs, c.req.raw.signal, now, {
      publicView: true,
      refreshPeer: () =>
        c.env.DB
          .prepare(
            `UPDATE call_participants SET last_seen = ? WHERE call_id = ? AND peer_id = ? AND is_guest = 1 AND state IN ('joined', 'waiting')`,
          )
          .bind(now(), resolved.callId, peerId)
          .run(),
    });
  });

  /** Guest real-time streaming live captions via Workers AI Deepgram Nova-3 WebSocket (non-encrypted spaces only). */
  app.get('/public/calls/:token/transcribe/stream', async (c) => {
    if (c.req.header('upgrade')?.toLowerCase() !== 'websocket') {
      return c.json({ error: 'Expected WebSocket upgrade' }, 426);
    }
    const ai = c.env.AI;
    if (!ai) return c.json({ error: 'Live captions AI isn’t configured on this server' }, 501);
    const token = c.req.param('token').trim();
    const peerId = validPeerId(c.req.query('peer'));
    if (!peerId) return c.json({ error: 'Missing peer' }, 400);
    const resolved = await getCallIdForGuestToken(c.env.DB, token, peerId, { allowEnded: true });
    if (resolved === 'not_found') return c.json({ error: 'Call not found' }, 404);
    if (resolved === 'not_guest') return c.json({ error: 'Not joined in this call' }, 403);
    const meta = await callVaultMeta(c.env.DB, resolved.callId);
    if (!meta) return c.json({ error: 'Call not found' }, 404);
    if (meta.state === 'ended') return c.json({ error: 'Call has ended' }, 410);
    if (meta.encrypted || meta.locked) return c.json({ error: 'Private space calls aren’t sent to server AI' }, 403);
    const day = utcDay(now());
    if (!(await countSeconds(c.env.DB, meta.billingUserId, day, CALL_STREAM_QUOTA_SECONDS))) {
      return c.json({ error: 'Daily transcription limit reached' }, 429);
    }
    const langHint = c.req.query('lang')?.trim() || undefined;
    const opened = await openCallTranscribeStream(ai, langHint);
    if ('error' in opened) {
      await refundSeconds(c.env.DB, meta.billingUserId, day, CALL_STREAM_QUOTA_SECONDS);
      return c.json({ error: opened.error }, 502);
    }
    return opened.response;
  });

  /** Guest live-caption audio chunk transcription via Workers AI Whisper (non-encrypted spaces only). */
  app.post('/public/calls/:token/transcribe', async (c) => {
    const ai = c.env.AI;
    if (!ai) return c.json({ error: 'Live captions AI isn’t configured on this server' }, 501);
    const token = c.req.param('token').trim();
    const peerId = validPeerId(c.req.query('peer'));
    if (!peerId) return c.json({ error: 'Missing peer' }, 400);
    const resolved = await getCallIdForGuestToken(c.env.DB, token, peerId, { allowEnded: true });
    if (resolved === 'not_found') return c.json({ error: 'Call not found' }, 404);
    if (resolved === 'not_guest') return c.json({ error: 'Not joined in this call' }, 403);
    const meta = await callVaultMeta(c.env.DB, resolved.callId);
    if (!meta) return c.json({ error: 'Call not found' }, 404);
    if (meta.state === 'ended') return c.json({ error: 'Call has ended' }, 410);
    if (meta.encrypted || meta.locked) return c.json({ error: 'Private space calls aren’t sent to server AI' }, 403);
    const rawBuf = await readBoundedBody(c.req.raw, CALL_CAPTION_MAX_WAV_BYTES);
    if (!rawBuf) return c.json({ error: 'Audio chunk too long for live captions' }, 413);
    const bytes = new Uint8Array(rawBuf);
    const langHint = c.req.query('lang')?.trim() || undefined;
    const res = await transcribeCallAudio(c.env.DB, meta.billingUserId, now(), ai, bytes, langHint);
    return c.json(res.body, res.status as 200);
  });

  /** Guest live-caption translation via Workers AI Gemma 4 (non-encrypted spaces only). */
  app.post('/public/calls/:token/translate', async (c) => {
    const ai = c.env.AI;
    if (!ai) return c.json({ error: 'Live translation isn’t configured on this server' }, 501);
    const token = c.req.param('token').trim();
    const body = await c.req.json<{ peer_id?: unknown; text?: unknown; to?: unknown; from?: unknown }>().catch(() => null);
    const peerId = validPeerId(body?.peer_id);
    if (!peerId || typeof body?.text !== 'string' || typeof body?.to !== 'string') {
      return c.json({ error: 'Specify peer_id, text, and to' }, 400);
    }
    const resolved = await getCallIdForGuestToken(c.env.DB, token, peerId, { allowEnded: true });
    if (resolved === 'not_found') return c.json({ error: 'Call not found' }, 404);
    if (resolved === 'not_guest') return c.json({ error: 'Not joined in this call' }, 403);
    const meta = await callVaultMeta(c.env.DB, resolved.callId);
    if (!meta) return c.json({ error: 'Call not found' }, 404);
    if (meta.state === 'ended') return c.json({ error: 'Call has ended' }, 410);
    if (meta.encrypted || meta.locked) return c.json({ error: 'Private space calls aren’t sent to server AI' }, 403);
    if (!meta.cloudTranslate) return c.json({ error: 'Cloud translation is disabled in this space' }, 403);
    const res = await translateCallText(c.env.DB, meta.billingUserId, now(), ai, body.text, body.to, typeof body.from === 'string' ? body.from : undefined);
    return c.json(res.body, res.status as 200);
  });
}

export function callRoutes(
  app: Hono<AppEnv>,
  now: () => number = Date.now,
  sendPush?: SendPush,
  webFetch: WebFetch = (input, init) => fetch(input, init),
) {
  /** Registers or refreshes a native device push token (iOS PushKit VoIP or Android FCM) for incoming calls. */
  app.post('/calls/push-token', async (c) => {
    const user = c.get('user');
    const body = await c.req.json<{ platform?: unknown; token?: unknown }>().catch(() => null);
    const platform = body?.platform;
    const token = typeof body?.token === 'string' ? body.token.trim() : '';
    if ((platform !== 'ios_voip' && platform !== 'android_fcm') || !token || token.length > 512) {
      return c.json({ error: 'Specify platform (ios_voip or android_fcm) and token' }, 400);
    }
    const at = now();
    await c.env.DB
      .prepare(
        `INSERT INTO device_push_tokens (id, user_id, platform, token, updated_at)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(platform, token) DO UPDATE SET user_id = excluded.user_id, updated_at = excluded.updated_at`,
      )
      .bind(crypto.randomUUID(), user.id, platform, token, at)
      .run();
    return c.json({ ok: true });
  });

  /** Removes a native device push token (e.g. on sign-out). */
  app.delete('/calls/push-token', async (c) => {
    const user = c.get('user');
    const body = await c.req.json<{ platform?: unknown; token?: unknown }>().catch(() => null);
    const platform = body?.platform;
    const token = typeof body?.token === 'string' ? body.token.trim() : '';
    if ((platform !== 'ios_voip' && platform !== 'android_fcm') || !token) {
      return c.json({ error: 'Specify platform and token' }, 400);
    }
    await c.env.DB
      .prepare(`DELETE FROM device_push_tokens WHERE user_id = ? AND platform = ? AND token = ?`)
      .bind(user.id, platform, token)
      .run();
    return c.json({ ok: true });
  });

  /** ICE server config (STUN + optional Cloudflare Calls TURN credentials). */
  app.get('/calls/ice', async (c) => {
    const iceServers = await resolveIceServers(c.env, webFetch);
    return c.json({ iceServers });
  });

  /** Active and ringing calls across every space the signed-in user belongs to. */
  app.get('/calls/active', async (c) => {
    const hasLive = await pruneStaleCalls(c.env.DB, now(), { skipIdleCleanup: true });
    if (!hasLive) return c.json({ calls: [] });
    const calls = await listActiveCallsForUser(c.env.DB, c.get('user').id);
    return c.json({ calls });
  });

  /** Snapshot of a single call (including ended metadata for call-log card creation). */
  app.get('/calls/:id', async (c) => {
    const callId = c.req.param('id');
    await pruneStaleCalls(c.env.DB, now(), { skipIdleCleanup: true });
    const session = await getCallSessionForViewer(c.env.DB, callId, c.get('user').id);
    if (!session || !(await userHasVaultAccess(c.env.DB, c.get('user').id, session.vaultId))) {
      return c.json({ error: 'Call not found' }, 404);
    }
    return c.json({ call: session });
  });

  /** Starts a voice/video call, invite-link call, or Discord-style drop-in voice room in a space. */
  app.post('/calls', async (c) => {
    const user = c.get('user');
    const body = await c.req
      .json<{
        vault_id?: unknown;
        kind?: unknown;
        peer_id?: unknown;
        invite?: unknown;
        drop_in?: unknown;
        room_name?: unknown;
        waiting_room?: unknown;
        locked?: unknown;
        muted?: unknown;
      }>()
      .catch(() => null);
    const vaultId = typeof body?.vault_id === 'string' ? body.vault_id.trim() : '';
    const kind = body?.kind as CallKind;
    const peerId = validPeerId(body?.peer_id);
    const wantInvite = body?.invite === true;
    const dropIn = body?.drop_in === true;
    const waitingRoom = body?.waiting_room === true ? 1 : 0;
    const locked = body?.locked === true ? 1 : 0;
    const muted = body?.muted === true ? 1 : 0;
    const roomName = dropIn ? (validRoomName(body?.room_name) ?? 'Voice Room') : null;
    if (!vaultId || !VALID_KINDS.has(kind) || !peerId) {
      return c.json({ error: 'Specify vault_id, kind (voice or video), and peer_id' }, 400);
    }
    if (!(await userHasVaultAccess(c.env.DB, user.id, vaultId))) {
      return c.json({ error: 'Space not found' }, 404);
    }
    if (wantInvite) {
      const vMeta = await c.env.DB
        .prepare(
          `SELECT v.encryption, v.lock, v.members_need_pin, (m.pin_hash IS NOT NULL OR m.encryption IS NOT NULL) AS member_locked
           FROM vaults v
           LEFT JOIN vault_members m ON m.vault_id = v.id AND m.user_id = ?
           WHERE v.id = ?`,
        )
        .bind(user.id, vaultId)
        .first<{ encryption: string | null; lock: string; members_need_pin: number; member_locked: number | null }>();
      if (vMeta && (vMeta.encryption || vMeta.lock === 'pin' || vMeta.members_need_pin || vMeta.member_locked)) {
        return c.json({ error: 'Guest links are not available for private or encrypted spaces' }, 403);
      }
    }
    const members = await vaultMemberIds(c.env.DB, vaultId);
    if (members.length < 2 && !wantInvite && !dropIn) {
      return c.json({ error: 'Calls are available in shared spaces or with an invite link' }, 400);
    }
    const at = now();
    await pruneStaleCalls(c.env.DB, at);

    const findExisting = async () =>
      dropIn
        ? c.env.DB
            .prepare(
              `SELECT id, state, created_by, invite_token, locked, co_hosts FROM calls
               WHERE vault_id = ? AND drop_in = 1 AND state = 'active' AND LOWER(COALESCE(room_name, 'Voice Room')) = LOWER(?)
               ORDER BY created_at DESC LIMIT 1`,
            )
            .bind(vaultId, roomName)
            .first<{ id: string; state: CallSessionState; created_by: string; invite_token: string | null; locked: number; co_hosts: string | null }>()
        : c.env.DB
            .prepare(
              `SELECT id, state, created_by, invite_token, locked, co_hosts FROM calls
               WHERE vault_id = ? AND drop_in = 0 AND state IN ('ringing', 'active')
               ORDER BY created_at DESC LIMIT 1`,
            )
            .bind(vaultId)
            .first<{ id: string; state: CallSessionState; created_by: string; invite_token: string | null; locked: number; co_hosts: string | null }>();

    const joinExisting = async (existing: {
      id: string;
      state: CallSessionState;
      created_by: string;
      invite_token: string | null;
      locked: number;
      co_hosts: string | null;
    }) => {
      const isMod = existing.created_by === user.id || parseCoHosts(existing.co_hosts).includes(user.id);
      if (existing.locked === 1 && !isMod) {
        const alreadyIn = await c.env.DB
          .prepare(`SELECT 1 AS ok FROM call_participants WHERE call_id = ? AND user_id = ? AND state = 'joined'`)
          .bind(existing.id, user.id)
          .first<{ ok: number }>();
        if (!alreadyIn) {
          return c.json({ error: 'This call is locked by the host' }, 423);
        }
      }
      const identity = await resolveCallParticipantIdentity(c.env.DB, vaultId, user);
      const answered = existing.state === 'ringing' && existing.created_by !== user.id;
      const hasActiveToken = !!extractActiveInviteToken(existing.invite_token);
      const nextTokenValue = wantInvite && !hasActiveToken && isMod ? setActiveInviteTokenValue(existing.invite_token, makeInviteToken()) : null;
      const joinOutcomes = await c.env.DB.batch<{ peer_id: string }>([
        c.env.DB
          .prepare(
            `INSERT INTO call_participants (call_id, user_id, peer_id, user_name, user_picture, is_guest, state, muted, deafened, video, screen, joined_at, last_seen)
             VALUES (?, ?, ?, ?, ?, 0, 'joined', ?, 0, ?, 0, ?, ?)
             ON CONFLICT(call_id, peer_id) DO UPDATE SET user_name = excluded.user_name, user_picture = excluded.user_picture, state = 'joined', muted = excluded.muted, deafened = 0, video = excluded.video, last_seen = excluded.last_seen
             WHERE call_participants.user_id = excluded.user_id AND call_participants.is_guest = 0
             RETURNING peer_id`,
          )
          .bind(existing.id, user.id, peerId, identity.displayName, identity.displayPicture, muted, kind === 'video' ? 1 : 0, at, at),
        ...(answered
          ? [
              c.env.DB
                .prepare(
                  `UPDATE calls SET state = 'active', answered_at = COALESCE(answered_at, ?)
                   WHERE id = ? AND EXISTS (SELECT 1 FROM call_participants WHERE call_id = ? AND peer_id = ? AND user_id = ? AND is_guest = 0)`,
                )
                .bind(at, existing.id, existing.id, peerId, user.id),
            ]
          : []),
        ...(nextTokenValue
          ? [
              c.env.DB
                .prepare(
                  `UPDATE calls SET invite_token = ?
                   WHERE id = ? AND ${NO_ACTIVE_INVITE_SQL} AND EXISTS (SELECT 1 FROM call_participants WHERE call_id = ? AND peer_id = ? AND user_id = ? AND is_guest = 0)`,
                )
                .bind(nextTokenValue, existing.id, existing.id, peerId, user.id),
            ]
          : []),
      ]);
      if (!joinOutcomes[0].results.length) return c.json({ error: 'Peer ID is already in use' }, 409);
      notifyCall(existing.id);
      if (members.length > 1) await wakeUsers(c.env.DB, members);
      const session = await getCallSessionForViewer(c.env.DB, existing.id, user.id);
      return c.json({ call: session });
    };

    // Match an existing active session of the same type (same drop-in room name, or existing ringing/active call).
    const existing = await findExisting();
    if (existing) return joinExisting(existing);

    if (!(await userCanWriteVault(c.env.DB, user.id, vaultId))) {
      return c.json({ error: 'Only editors and admins can start calls in this space' }, 403);
    }

    if (dropIn) {
      const activeRooms = await c.env.DB
        .prepare(`SELECT COUNT(*) AS n FROM calls WHERE vault_id = ? AND drop_in = 1 AND state = 'active'`)
        .bind(vaultId)
        .first<{ n: number }>();
      if ((activeRooms?.n ?? 0) >= MAX_DROP_IN_ROOMS_PER_VAULT) {
        return c.json({ error: `Up to ${MAX_DROP_IN_ROOMS_PER_VAULT} voice rooms can be active in a space` }, 400);
      }
    }

    const identity = await resolveCallParticipantIdentity(c.env.DB, vaultId, user);
    const callId = crypto.randomUUID();
    const mode: CallMode = dropIn || members.length > 2 ? 'group' : 'direct';
    const initialState: CallSessionState = dropIn ? 'active' : 'ringing';
    const answeredAt = dropIn ? at : null;
    const inviteToken = wantInvite ? makeInviteToken() : null;
    // Atomic conditional insert prevents concurrent POST /calls from creating split-brain duplicate sessions.
    const insertCall = dropIn
      ? c.env.DB
          .prepare(
            `INSERT INTO calls (id, vault_id, kind, mode, drop_in, room_name, created_by, state, created_at, answered_at, invite_token, locked, waiting_room, co_hosts)
             SELECT ?, ?, ?, ?, 1, ?, ?, ?, ?, ?, ?, ?, ?, '[]'
             WHERE NOT EXISTS (
               SELECT 1 FROM calls WHERE vault_id = ? AND drop_in = 1 AND state = 'active' AND LOWER(COALESCE(room_name, 'Voice Room')) = LOWER(?)
             )
             AND (SELECT COUNT(*) FROM calls WHERE vault_id = ? AND drop_in = 1 AND state = 'active') < ?
             RETURNING id`,
          )
          .bind(
            callId,
            vaultId,
            kind,
            mode,
            roomName,
            user.id,
            initialState,
            at,
            answeredAt,
            inviteToken,
            locked,
            waitingRoom,
            vaultId,
            roomName,
            vaultId,
            MAX_DROP_IN_ROOMS_PER_VAULT,
          )
      : c.env.DB
          .prepare(
            `INSERT INTO calls (id, vault_id, kind, mode, drop_in, room_name, created_by, state, created_at, answered_at, invite_token, locked, waiting_room, co_hosts)
             SELECT ?, ?, ?, ?, 0, ?, ?, ?, ?, ?, ?, ?, ?, '[]'
             WHERE NOT EXISTS (
               SELECT 1 FROM calls WHERE vault_id = ? AND drop_in = 0 AND state IN ('ringing', 'active')
             )
             RETURNING id`,
          )
          .bind(callId, vaultId, kind, mode, roomName, user.id, initialState, at, answeredAt, inviteToken, locked, waitingRoom, vaultId);
    const insertCreator = c.env.DB
      .prepare(
        `INSERT INTO call_participants (call_id, user_id, peer_id, user_name, user_picture, is_guest, state, muted, deafened, video, screen, joined_at, last_seen)
         SELECT ?, ?, ?, ?, ?, 0, 'joined', ?, 0, ?, 0, ?, ?
         WHERE EXISTS (SELECT 1 FROM calls WHERE id = ?)`,
      )
      .bind(callId, user.id, peerId, identity.displayName, identity.displayPicture, muted, kind === 'video' ? 1 : 0, at, at, callId);
    const [insertRes] = await c.env.DB.batch<{ id: string }>([insertCall, insertCreator]);
    const created = insertRes.results[0];
    if (!created) {
      const raced = await findExisting();
      if (raced) return joinExisting(raced);
      return c.json({ error: `Up to ${MAX_DROP_IN_ROOMS_PER_VAULT} voice rooms can be active in a space` }, 400);
    }
    if (members.length > 1) await wakeUsers(c.env.DB, members);
    const session = (await getCallSession(c.env.DB, callId))!;

    // Drop-in voice rooms never ring or send urgent incoming-call pushes.
    if (!dropIn && members.length > 1) {
      const pushWork = notifyIncomingCallPush(c.env.DB, c.env, user, session, at, webFetch, sendPush).catch((err) =>
        console.error('Call push failed', err),
      );
      if (sendPush) {
        await pushWork;
      } else {
        try {
          c.executionCtx.waitUntil(pushWork);
        } catch {
          await pushWork;
        }
      }
    }
    return c.json({ call: await maskCallSession(c.env.DB, session, user.id) }, 201);
  });

  /** Enables or fetches a guest invite link token for an active call. */
  app.post('/calls/:id/invite', async (c) => {
    const user = c.get('user');
    const callId = c.req.param('id');
    await pruneStaleCalls(c.env.DB, now());
    const current = await getCallSession(c.env.DB, callId);
    if (!current || !(await userHasVaultAccess(c.env.DB, user.id, current.vaultId))) {
      return c.json({ error: 'Call not found' }, 404);
    }
    if (current.state === 'ended') return c.json({ error: 'Call has ended' }, 409);
    const meta = await callVaultMeta(c.env.DB, callId, user.id);
    if (meta && (meta.encrypted || meta.locked)) {
      return c.json({ error: 'Guest call links aren’t allowed in private spaces' }, 403);
    }

    if (!current.inviteToken) {
      if (!isCallModerator(current, user.id)) {
        return c.json({ error: 'Only the host or a co-host can create an invite link' }, 403);
      }
      const rawRow = await c.env.DB
        .prepare(`SELECT invite_token FROM calls WHERE id = ?`)
        .bind(callId)
        .first<{ invite_token: string | null }>();
      const nextVal = setActiveInviteTokenValue(rawRow?.invite_token, makeInviteToken());
      await c.env.DB
        .prepare(`UPDATE calls SET invite_token = ? WHERE id = ? AND ${NO_ACTIVE_INVITE_SQL}`)
        .bind(nextVal, callId)
        .run();
      notifyCall(callId);
    }
    const updated = (await getCallSessionForViewer(c.env.DB, callId, user.id))!;
    return c.json({ inviteToken: updated.inviteToken, call: updated });
  });

  /** Host or co-host revokes the guest invite link so no new guests can join (existing participants stay connected). */
  app.delete('/calls/:id/invite', async (c) => {
    const user = c.get('user');
    const callId = c.req.param('id');
    const current = await getCallSession(c.env.DB, callId);
    if (!current || !(await userHasVaultAccess(c.env.DB, user.id, current.vaultId))) {
      return c.json({ error: 'Call not found' }, 404);
    }
    if (!isCallModerator(current, user.id)) {
      return c.json({ error: 'Only the host or a co-host can revoke the invite link' }, 403);
    }
    if (current.state === 'ended') {
      return c.json({ error: 'Call has ended' }, 409);
    }
    const rawRow = await c.env.DB
      .prepare(`SELECT invite_token FROM calls WHERE id = ?`)
      .bind(callId)
      .first<{ invite_token: string | null }>();
    const revokedVal = revokeInviteTokenValue(rawRow?.invite_token);
    await c.env.DB.prepare(`UPDATE calls SET invite_token = ? WHERE id = ?`).bind(revokedVal, callId).run();
    notifyCall(callId);
    return c.json({ call: await getCallSessionForViewer(c.env.DB, callId, user.id) });
  });

  /** Host or co-host updates room moderation settings (room lock, guest waiting room). */
  app.patch('/calls/:id/settings', async (c) => {
    const user = c.get('user');
    const callId = c.req.param('id');
    const body = await c.req.json<{ locked?: unknown; waiting_room?: unknown }>().catch(() => null);
    if (typeof body?.locked !== 'boolean' && typeof body?.waiting_room !== 'boolean') {
      return c.json({ error: 'Specify locked or waiting_room' }, 400);
    }
    const current = await getCallSession(c.env.DB, callId);
    if (!current || !(await userHasVaultAccess(c.env.DB, user.id, current.vaultId))) {
      return c.json({ error: 'Call not found' }, 404);
    }
    if (!isCallModerator(current, user.id)) {
      return c.json({ error: 'Only the host or a co-host can change call settings' }, 403);
    }
    if (current.state === 'ended') {
      return c.json({ error: 'Call has ended' }, 409);
    }
    const nextLocked = typeof body.locked === 'boolean' ? (body.locked ? 1 : 0) : current.locked ? 1 : 0;
    const nextWaiting = typeof body.waiting_room === 'boolean' ? (body.waiting_room ? 1 : 0) : current.waitingRoom ? 1 : 0;
    await c.env.DB
      .prepare(`UPDATE calls SET locked = ?, waiting_room = ? WHERE id = ?`)
      .bind(nextLocked, nextWaiting, callId)
      .run();
    notifyCall(callId);
    const members = await vaultMemberIds(c.env.DB, current.vaultId);
    if (members.length > 1) await wakeUsers(c.env.DB, members);
    return c.json({ call: await getCallSessionForViewer(c.env.DB, callId, user.id) });
  });

  /** Host or co-host admits one waiting guest (or all waiting guests) into the call. */
  app.post('/calls/:id/admit', async (c) => {
    const user = c.get('user');
    const callId = c.req.param('id');
    const body = await c.req.json<{ peer_id?: unknown; all?: unknown }>().catch(() => null);
    const admitAll = body?.all === true;
    const targetPeer = admitAll ? null : validPeerId(body?.peer_id);
    if (!admitAll && !targetPeer) return c.json({ error: 'Specify peer_id or all: true' }, 400);

    const at = now();
    await pruneStaleCalls(c.env.DB, at);
    const current = await getCallSession(c.env.DB, callId);
    if (!current || !(await userHasVaultAccess(c.env.DB, user.id, current.vaultId))) {
      return c.json({ error: 'Call not found' }, 404);
    }
    if (!isCallModerator(current, user.id)) {
      return c.json({ error: 'Only the host or a co-host can admit guests' }, 403);
    }
    if (current.state === 'ended') {
      return c.json({ error: 'Call has ended' }, 409);
    }
    const waiting = admitAll
      ? current.participants.filter((p) => p.state === 'waiting')
      : current.participants.filter((p) => p.peerId === targetPeer && p.state === 'waiting');
    if (waiting.length === 0) {
      return c.json({ error: 'Guest is no longer waiting' }, 404);
    }
    const shouldActivate = current.state === 'ringing';
    await c.env.DB.batch([
      ...waiting.map((p) =>
        c.env.DB
          .prepare(`UPDATE call_participants SET state = 'joined', joined_at = ?, last_seen = ? WHERE call_id = ? AND peer_id = ? AND state = 'waiting'`)
          .bind(at, at, callId, p.peerId),
      ),
      ...(shouldActivate
        ? [c.env.DB.prepare(`UPDATE calls SET state = 'active', answered_at = COALESCE(answered_at, ?) WHERE id = ?`).bind(at, callId)]
        : []),
    ]);
    notifyCall(callId);
    return c.json({ call: await getCallSessionForViewer(c.env.DB, callId, user.id) });
  });

  /** Host or co-host denies a waiting guest's request to join. */
  app.post('/calls/:id/deny', async (c) => {
    const user = c.get('user');
    const callId = c.req.param('id');
    const body = await c.req.json<{ peer_id?: unknown }>().catch(() => null);
    const targetPeer = validPeerId(body?.peer_id);
    if (!targetPeer) return c.json({ error: 'Missing peer_id' }, 400);

    const current = await getCallSession(c.env.DB, callId);
    if (!current || !(await userHasVaultAccess(c.env.DB, user.id, current.vaultId))) {
      return c.json({ error: 'Call not found' }, 404);
    }
    if (!isCallModerator(current, user.id)) {
      return c.json({ error: 'Only the host or a co-host can deny guests' }, 403);
    }
    if (current.state === 'ended') {
      return c.json({ error: 'Call has ended' }, 409);
    }
    const target = current.participants.find((p) => p.peerId === targetPeer && p.state === 'waiting');
    if (!target) return c.json({ error: 'Guest is no longer waiting' }, 404);

    const at = now();
    const modIdentity = await resolveCallParticipantIdentity(c.env.DB, current.vaultId, user);
    await c.env.DB.batch([
      c.env.DB
        .prepare(`UPDATE call_participants SET state = 'declined', last_seen = ? WHERE call_id = ? AND peer_id = ? AND state = 'waiting'`)
        .bind(at, callId, targetPeer),
      c.env.DB
        .prepare(
          `INSERT INTO call_signals (call_id, from_peer, from_user, to_peer, kind, payload, created_at)
           VALUES (?, ?, ?, ?, 'control', ?, ?)`,
        )
        .bind(callId, `host:${modIdentity.actorRef}`, user.id, targetPeer, JSON.stringify({ action: 'denied', by: modIdentity.displayName }), at),
    ]);
    notifyCall(callId);
    return c.json({ call: await getCallSessionForViewer(c.env.DB, callId, user.id) });
  });

  /** Host or co-host mutes a specific participant or mutes everyone else in the call. */
  app.post('/calls/:id/mute', async (c) => {
    const user = c.get('user');
    const callId = c.req.param('id');
    const body = await c.req.json<{ peer_id?: unknown; all?: unknown }>().catch(() => null);
    const muteAll = body?.all === true;
    const targetPeer = muteAll ? null : validPeerId(body?.peer_id);
    if (!muteAll && !targetPeer) return c.json({ error: 'Specify peer_id or all: true' }, 400);

    const current = await getCallSession(c.env.DB, callId);
    if (!current || !(await userHasVaultAccess(c.env.DB, user.id, current.vaultId))) {
      return c.json({ error: 'Call not found' }, 404);
    }
    if (!isCallModerator(current, user.id)) {
      return c.json({ error: 'Only the host or a co-host can mute participants' }, 403);
    }
    if (current.state === 'ended') {
      return c.json({ error: 'Call has ended' }, 409);
    }

    const targets = muteAll
      ? current.participants.filter((p) => p.state === 'joined' && p.userId !== user.id)
      : current.participants.filter((p) => p.peerId === targetPeer && p.state === 'joined');
    if (!muteAll && targets.length === 0) {
      return c.json({ error: 'Participant not in call' }, 404);
    }
    if (!muteAll && targets[0].userId === user.id) {
      return c.json({ error: 'Use your own mic button to mute yourself' }, 400);
    }

    if (targets.length > 0) {
      const at = now();
      const modIdentity = await resolveCallParticipantIdentity(c.env.DB, current.vaultId, user);
      const payload = JSON.stringify({ action: 'mute', by: modIdentity.displayName });
      await c.env.DB.batch(
        targets.flatMap((t) => [
          c.env.DB
            .prepare(`UPDATE call_participants SET muted = 1 WHERE call_id = ? AND peer_id = ? AND state = 'joined'`)
            .bind(callId, t.peerId),
          c.env.DB
            .prepare(
              `INSERT INTO call_signals (call_id, from_peer, from_user, to_peer, kind, payload, created_at)
               VALUES (?, ?, ?, ?, 'control', ?, ?)`,
            )
            .bind(callId, `host:${modIdentity.actorRef}`, user.id, t.peerId, payload, at),
        ]),
      );
      notifyCall(callId);
    }
    return c.json({ call: await getCallSessionForViewer(c.env.DB, callId, user.id) });
  });

  /** Host promotes or demotes a signed-in member participant as a co-host. */
  app.post('/calls/:id/cohost', async (c) => {
    const user = c.get('user');
    const callId = c.req.param('id');
    const body = await c.req.json<{ user_id?: unknown; co_host?: unknown }>().catch(() => null);
    const targetRef = typeof body?.user_id === 'string' ? body.user_id.trim() : '';
    if (!targetRef || typeof body?.co_host !== 'boolean') {
      return c.json({ error: 'Specify user_id and co_host boolean' }, 400);
    }
    const current = await getCallSession(c.env.DB, callId);
    if (!current || !(await userHasVaultAccess(c.env.DB, user.id, current.vaultId))) {
      return c.json({ error: 'Call not found' }, 404);
    }
    if (current.createdBy !== user.id) {
      return c.json({ error: 'Only the host can manage co-hosts' }, 403);
    }
    if (current.state === 'ended') {
      return c.json({ error: 'Call has ended' }, 409);
    }
    // Resolve anonymous member alias_id to their real user_id internally.
    const resolvedMember = await c.env.DB
      .prepare(`SELECT user_id FROM vault_members WHERE vault_id = ? AND (user_id = ? OR alias_id = ?)`)
      .bind(current.vaultId, targetRef, targetRef)
      .first<{ user_id: string }>();
    const targetUserId = resolvedMember?.user_id ?? targetRef;
    if (targetUserId === user.id) {
      return c.json({ error: 'Host already has full permissions' }, 400);
    }
    const currentSet = new Set(current.coHosts ?? []);
    if (body.co_host) {
      const targetPart = current.participants.find((p) => p.userId === targetUserId && !p.isGuest && p.state === 'joined');
      if (!targetPart) {
        return c.json({ error: 'Co-host must be a joined signed-in member' }, 400);
      }
      if (!(await userCanWriteVault(c.env.DB, targetUserId, current.vaultId))) {
        return c.json({ error: 'Only editors and admins can be promoted to co-host' }, 403);
      }
      if (!currentSet.has(targetUserId) && currentSet.size >= 10) {
        return c.json({ error: 'Up to 10 co-hosts are allowed per call' }, 400);
      }
      currentSet.add(targetUserId);
    } else {
      currentSet.delete(targetUserId);
    }
    await c.env.DB
      .prepare(`UPDATE calls SET co_hosts = ? WHERE id = ?`)
      .bind(JSON.stringify([...currentSet]), callId)
      .run();
    notifyCall(callId);
    return c.json({ call: await getCallSessionForViewer(c.env.DB, callId, user.id) });
  });

  /** Host or co-host removes a participant (e.g. a guest) from an active call. */
  app.post('/calls/:id/kick', async (c) => {
    const user = c.get('user');
    const callId = c.req.param('id');
    const body = await c.req.json<{ peer_id?: unknown }>().catch(() => null);
    const targetPeer = validPeerId(body?.peer_id);
    if (!targetPeer) return c.json({ error: 'Missing peer_id' }, 400);

    const current = await getCallSession(c.env.DB, callId);
    if (!current || !(await userHasVaultAccess(c.env.DB, user.id, current.vaultId))) {
      return c.json({ error: 'Call not found' }, 404);
    }
    if (!isCallModerator(current, user.id)) {
      return c.json({ error: 'Only the host or a co-host can remove participants' }, 403);
    }
    if (current.state === 'ended') {
      return c.json({ error: 'Call has ended' }, 409);
    }
    const target = current.participants.find((p) => p.peerId === targetPeer && p.state === 'joined');
    if (!target) return c.json({ error: 'Participant not in call' }, 404);
    if (target.userId === user.id) return c.json({ error: 'Use leave to exit your own call' }, 400);
    if (target.userId === current.createdBy && user.id !== current.createdBy) {
      return c.json({ error: 'Co-hosts cannot remove the call host' }, 403);
    }

    const at = now();
    const nextCoHosts =
      !target.isGuest && current.coHosts?.includes(target.userId)
        ? current.coHosts.filter((id) => id !== target.userId)
        : null;
    await c.env.DB.batch([
      c.env.DB
        .prepare(`UPDATE call_participants SET state = 'left', last_seen = ? WHERE call_id = ? AND peer_id = ?`)
        .bind(at, callId, targetPeer),
      c.env.DB
        .prepare(
          `INSERT INTO call_signals (call_id, from_peer, from_user, to_peer, kind, payload, created_at)
           VALUES (?, ?, ?, NULL, 'bye', '{"kicked":true}', ?)`,
        )
        .bind(callId, targetPeer, target.userId, at),
      ...(nextCoHosts
        ? [c.env.DB.prepare(`UPDATE calls SET co_hosts = ? WHERE id = ?`).bind(JSON.stringify(nextCoHosts), callId)]
        : []),
    ]);
    notifyCall(callId);
    if (!target.isGuest) {
      const members = await vaultMemberIds(c.env.DB, current.vaultId);
      await wakeUsers(c.env.DB, members);
    }
    return c.json({ call: await getCallSessionForViewer(c.env.DB, callId, user.id) });
  });

  /** Joins a ringing or active call (answers a ringing call when a second user joins). */
  app.post('/calls/:id/join', async (c) => {
    const user = c.get('user');
    const callId = c.req.param('id');
    const body = await c.req.json<{ peer_id?: unknown; video?: unknown; muted?: unknown }>().catch(() => null);
    const peerId = validPeerId(body?.peer_id);
    if (!peerId) return c.json({ error: 'Missing peer_id' }, 400);

    const at = now();
    await pruneStaleCalls(c.env.DB, at);
    const current = await getCallSession(c.env.DB, callId);
    if (!current || !(await userHasVaultAccess(c.env.DB, user.id, current.vaultId))) {
      return c.json({ error: 'Call not found' }, 404);
    }
    if (current.state === 'ended') {
      return c.json({ error: 'Call has ended', call: await maskCallSession(c.env.DB, current, user.id) }, 409);
    }
    const alreadyJoined = current.participants.some((p) => p.userId === user.id && p.state === 'joined');
    if (current.locked && !alreadyJoined && !isCallModerator(current, user.id)) {
      return c.json({ error: 'This call is locked by the host', call: await maskCallSession(c.env.DB, current, user.id) }, 423);
    }
    const video = typeof body?.video === 'boolean' ? (body.video ? 1 : 0) : current.kind === 'video' ? 1 : 0;
    const muted = body?.muted === true ? 1 : 0;
    const shouldActivate = current.state === 'ringing' && current.createdBy !== user.id;

    const identity = await resolveCallParticipantIdentity(c.env.DB, current.vaultId, user);
    const joinOutcomes = await c.env.DB.batch<{ peer_id: string }>([
      c.env.DB
        .prepare(
          `INSERT INTO call_participants (call_id, user_id, peer_id, user_name, user_picture, is_guest, state, muted, deafened, video, screen, joined_at, last_seen)
           VALUES (?, ?, ?, ?, ?, 0, 'joined', ?, 0, ?, 0, ?, ?)
           ON CONFLICT(call_id, peer_id) DO UPDATE SET user_name = excluded.user_name, user_picture = excluded.user_picture, state = 'joined', muted = excluded.muted, deafened = 0, video = excluded.video, last_seen = excluded.last_seen
           WHERE call_participants.user_id = excluded.user_id AND call_participants.is_guest = 0
           RETURNING peer_id`,
        )
        .bind(callId, user.id, peerId, identity.displayName, identity.displayPicture, muted, video, at, at),
      ...(shouldActivate
        ? [
            c.env.DB
              .prepare(
                `UPDATE calls SET state = 'active', answered_at = COALESCE(answered_at, ?)
                 WHERE id = ? AND EXISTS (SELECT 1 FROM call_participants WHERE call_id = ? AND peer_id = ? AND user_id = ? AND is_guest = 0)`,
              )
              .bind(at, callId, callId, peerId, user.id),
          ]
        : []),
    ]);
    if (!joinOutcomes[0].results.length) return c.json({ error: 'Peer ID is already in use' }, 409);
    notifyCall(callId);
    const members = await vaultMemberIds(c.env.DB, current.vaultId);
    await wakeUsers(c.env.DB, members);
    return c.json({ call: await getCallSessionForViewer(c.env.DB, callId, user.id) });
  });

  /** Declines an incoming call. Ends a 1-on-1 ringing call immediately; leaves group calls running. */
  app.post('/calls/:id/decline', async (c) => {
    const user = c.get('user');
    const callId = c.req.param('id');
    const body = await c.req.json<{ peer_id?: unknown }>().catch(() => null);
    const peerId = validPeerId(body?.peer_id) ?? `declined-${user.id}`;
    const at = now();
    const current = await getCallSession(c.env.DB, callId);
    if (!current || !(await userHasVaultAccess(c.env.DB, user.id, current.vaultId))) {
      return c.json({ error: 'Call not found' }, 404);
    }
    if (current.state === 'ended') {
      return c.json({ error: 'Call has ended', call: await maskCallSession(c.env.DB, current, user.id) }, 409);
    }
    const identity = await resolveCallParticipantIdentity(c.env.DB, current.vaultId, user);
    const endDirect = current.mode === 'direct' && current.state === 'ringing' && !current.inviteToken && current.createdBy !== user.id;
    const declineOutcomes = await c.env.DB.batch<{ peer_id: string }>([
      c.env.DB
        .prepare(
          `INSERT INTO call_participants (call_id, user_id, peer_id, user_name, user_picture, is_guest, state, muted, video, screen, joined_at, last_seen)
           VALUES (?, ?, ?, ?, ?, 0, 'declined', 0, 0, 0, ?, ?)
           ON CONFLICT(call_id, peer_id) DO UPDATE SET user_name = excluded.user_name, user_picture = excluded.user_picture, state = 'declined', last_seen = excluded.last_seen
           WHERE call_participants.user_id = excluded.user_id AND call_participants.is_guest = 0
           RETURNING peer_id`,
        )
        .bind(callId, user.id, peerId, identity.displayName, identity.displayPicture, at, at),
      ...(endDirect
        ? [
            c.env.DB
              .prepare(
                `UPDATE calls SET state = 'ended', ended_at = ?, end_reason = 'declined'
                 WHERE id = ? AND EXISTS (SELECT 1 FROM call_participants WHERE call_id = ? AND peer_id = ? AND user_id = ? AND is_guest = 0 AND state = 'declined')`,
              )
              .bind(at, callId, callId, peerId, user.id),
          ]
        : []),
    ]);
    if (!declineOutcomes[0].results.length) return c.json({ error: 'Peer ID is already in use' }, 409);
    notifyCall(callId);
    const members = await vaultMemberIds(c.env.DB, current.vaultId);
    await wakeUsers(c.env.DB, members);
    return c.json({ call: await getCallSessionForViewer(c.env.DB, callId, user.id) });
  });

  /** Leaves a call. Ends the call if cancelled before answer, if a 1-on-1 party hangs up, or when the host ends an invite call. */
  app.post('/calls/:id/leave', async (c) => {
    const user = c.get('user');
    const callId = c.req.param('id');
    const body = await c.req.json<{ peer_id?: unknown }>().catch(() => null);
    const peerId = validPeerId(body?.peer_id);
    if (!peerId) return c.json({ error: 'Missing peer_id' }, 400);

    const at = now();
    const current = await getCallSession(c.env.DB, callId);
    if (!current || !(await userHasVaultAccess(c.env.DB, user.id, current.vaultId))) {
      return c.json({ error: 'Call not found' }, 404);
    }

    const leftRow = await c.env.DB
      .prepare(
        `UPDATE call_participants SET state = 'left', last_seen = ?
         WHERE call_id = ? AND peer_id = ? AND user_id = ? AND state = 'joined'
         RETURNING peer_id`,
      )
      .bind(at, callId, peerId, user.id)
      .first<{ peer_id: string }>();
    if (!leftRow) return c.json({ call: await maskCallSession(c.env.DB, current, user.id) });

    if (current.state !== 'ended') {
      await c.env.DB
        .prepare(
          `INSERT INTO call_signals (call_id, from_peer, from_user, to_peer, kind, payload, created_at)
           VALUES (?, ?, ?, NULL, 'bye', '{}', ?)`,
        )
        .bind(callId, peerId, user.id, at)
        .run();
      const remaining = await c.env.DB
        .prepare(
          `SELECT COUNT(*) AS peers,
                  COUNT(DISTINCT COALESCE(user_id, peer_id)) AS users,
                  SUM(CASE WHEN is_guest = 0 THEN 1 ELSE 0 END) AS members
           FROM call_participants WHERE call_id = ? AND state = 'joined'`,
        )
        .bind(callId)
        .first<{ peers: number; users: number; members: number | null }>();
      const peersLeft = remaining?.peers ?? 0;
      const usersLeft = remaining?.users ?? 0;
      const membersLeft = remaining?.members ?? 0;
      let reason: CallEndReason | null = null;
      if (current.state === 'ringing' && (peersLeft === 0 || membersLeft === 0)) {
        reason = 'cancelled';
      } else if (current.state === 'active') {
        if (peersLeft === 0 || membersLeft === 0) reason = 'ended';
        else if (!current.inviteToken && current.mode === 'direct' && usersLeft < 2) reason = 'ended';
      }
      if (reason) {
        await c.env.DB.batch([
          c.env.DB
            .prepare(`UPDATE calls SET state = 'ended', ended_at = ?, end_reason = ? WHERE id = ? AND state != 'ended'`)
            .bind(at, reason, callId),
          c.env.DB
            .prepare(`UPDATE call_participants SET state = 'left' WHERE call_id = ? AND state IN ('joined', 'waiting')`)
            .bind(callId),
        ]);
      } else if (membersLeft > 0) {
        // Ensure at least one joined writable space member retains moderation rights if the host leaves an active group/voice room.
        const remainingMembers = await c.env.DB
          .prepare(
            `SELECT p.user_id FROM call_participants p
             JOIN vault_access a ON a.vault_id = ? AND a.user_id = p.user_id AND ${CAN_WRITE_ACCESS('a')}
             WHERE p.call_id = ? AND p.is_guest = 0 AND p.state = 'joined' AND p.user_id IS NOT NULL
             ORDER BY p.joined_at ASC, p.peer_id ASC`,
          )
          .bind(current.vaultId, callId)
          .all<{ user_id: string }>();
        const joinedMemberIds = remainingMembers.results.map((r) => r.user_id);
        const coHosts = current.coHosts ?? [];
        const hasModLeft = joinedMemberIds.some((id) => id === current.createdBy || coHosts.includes(id));
        if (!hasModLeft && joinedMemberIds.length > 0) {
          const nextCoHosts = [...new Set([...coHosts, joinedMemberIds[0]])];
          await c.env.DB
            .prepare(`UPDATE calls SET co_hosts = ? WHERE id = ? AND state != 'ended'`)
            .bind(JSON.stringify(nextCoHosts), callId)
            .run();
        }
      }
    }

    notifyCall(callId);
    const members = await vaultMemberIds(c.env.DB, current.vaultId);
    await wakeUsers(c.env.DB, members);
    return c.json({ call: await getCallSessionForViewer(c.env.DB, callId, user.id) });
  });

  /** Updates participant media flags (muted, deafened, video, screen) and refreshes heartbeat `last_seen`. */
  app.post('/calls/:id/state', async (c) => {
    const user = c.get('user');
    const callId = c.req.param('id');
    const body = await c.req
      .json<{ peer_id?: unknown; muted?: unknown; deafened?: unknown; video?: unknown; screen?: unknown }>()
      .catch(() => null);
    const peerId = validPeerId(body?.peer_id);
    if (!peerId) return c.json({ error: 'Missing peer_id' }, 400);

    const existing = await c.env.DB
      .prepare(
        `SELECT p.muted, p.deafened, p.video, p.screen, p.state
         FROM call_participants p
         JOIN calls c ON c.id = p.call_id
         JOIN vault_access a ON a.vault_id = c.vault_id AND a.user_id = p.user_id
         WHERE p.call_id = ? AND p.peer_id = ? AND p.user_id = ? AND p.state = 'joined' AND c.state != 'ended'`,
      )
      .bind(callId, peerId, user.id)
      .first<{ muted: number; deafened: number; video: number; screen: number; state: ParticipantState }>();
    if (!existing) return c.json({ error: 'Not in call' }, 404);

    const at = now();
    const deafened =
      typeof body?.deafened === 'boolean' ? (body.deafened ? 1 : 0) : body?.muted === false ? 0 : existing.deafened;
    const muted = deafened === 1 ? 1 : typeof body?.muted === 'boolean' ? (body.muted ? 1 : 0) : existing.muted;
    const video = typeof body?.video === 'boolean' ? (body.video ? 1 : 0) : existing.video;
    const screen = typeof body?.screen === 'boolean' ? (body.screen ? 1 : 0) : existing.screen;
    const changed =
      muted !== existing.muted || deafened !== existing.deafened || video !== existing.video || screen !== existing.screen;

    await c.env.DB
      .prepare(
        `UPDATE call_participants SET muted = ?, deafened = ?, video = ?, screen = ?, last_seen = ? WHERE call_id = ? AND peer_id = ? AND user_id = ?`,
      )
      .bind(muted, deafened, video, screen, at, callId, peerId, user.id)
      .run();

    if (changed) notifyCall(callId);
    return c.json({ ok: true });
  });

  /** Relays an SDP offer/answer, ICE candidate, or bye message to a peer (or all peers in the call). */
  app.post('/calls/:id/signal', async (c) => {
    const user = c.get('user');
    const callId = c.req.param('id');
    const body = await c.req.json<{ from_peer?: unknown; to_peer?: unknown; kind?: unknown; payload?: unknown }>().catch(() => null);
    const fromPeer = validPeerId(body?.from_peer);
    const toPeer = body?.to_peer == null ? null : validPeerId(body.to_peer);
    const kind = body?.kind as CallSignalKind;
    if (!fromPeer || !VALID_SIGNALS.has(kind) || (body?.to_peer != null && !toPeer)) {
      return c.json({ error: 'Invalid signal' }, 400);
    }
    const serialized = JSON.stringify(body?.payload ?? null);
    if (serialized.length > MAX_SIGNAL_BYTES) {
      return c.json({ error: 'Signal payload too large' }, 413);
    }

    const joined = await c.env.DB
      .prepare(
        `SELECT 1 AS ok
         FROM call_participants p
         JOIN calls c ON c.id = p.call_id
         JOIN vault_access a ON a.vault_id = c.vault_id AND a.user_id = p.user_id
         WHERE p.call_id = ? AND p.peer_id = ? AND p.user_id = ? AND p.state = 'joined' AND c.state != 'ended'`,
      )
      .bind(callId, fromPeer, user.id)
      .first<{ ok: number }>();
    if (!joined) return c.json({ error: 'Not joined in this call' }, 403);

    if (kind === 'caption') {
      const meta = await callVaultMeta(c.env.DB, callId, user.id);
      if (meta && (meta.encrypted || meta.locked)) {
        return c.json({ error: 'Private space captions stay on-device over WebRTC' }, 403);
      }
    }

    const at = now();
    const row = await c.env.DB
      .prepare(
        `INSERT INTO call_signals (call_id, from_peer, from_user, to_peer, kind, payload, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?) RETURNING id`,
      )
      .bind(callId, fromPeer, user.id, toPeer, kind, serialized, at)
      .first<{ id: number }>();
    notifyCall(callId);
    return c.json({ id: row?.id ?? 0 }, 201);
  });

  /** Per-call SSE stream for authenticated joined members (bound strictly to their own joined peer_id). */
  app.get('/calls/:id/events', async (c) => {
    const user = c.get('user');
    const callId = c.req.param('id');
    const peerId = validPeerId(c.req.query('peer'));
    const afterParam = Number(c.req.query('after') ?? 0);
    const rawTimeout = Number(c.req.query('timeout') ?? SSE_DEFAULT_TIMEOUT_MS);
    if (!peerId) return c.json({ error: 'Missing peer' }, 400);
    if (!Number.isSafeInteger(afterParam) || afterParam < 0) return c.json({ error: 'Invalid cursor' }, 400);
    const timeoutMs = Number.isFinite(rawTimeout) && rawTimeout > 0 ? Math.min(rawTimeout, SSE_MAX_TIMEOUT_MS) : SSE_DEFAULT_TIMEOUT_MS;

    const initial = await getCallSession(c.env.DB, callId);
    if (!initial || !(await userHasVaultAccess(c.env.DB, user.id, initial.vaultId))) {
      return c.json({ error: 'Call not found' }, 404);
    }
    const isMemberPeer = initial.participants.some(
      (p) => p.peerId === peerId && p.userId === user.id && !p.isGuest && (p.state === 'joined' || p.state === 'left'),
    );
    if (!isMemberPeer) {
      return c.json({ error: 'Not joined in this call' }, 403);
    }

    return buildCallEventStream(c.env.DB, callId, peerId, afterParam, timeoutMs, c.req.raw.signal, now, {
      viewerUserId: user.id,
      refreshPeer: () =>
        c.env.DB
          .prepare(`UPDATE call_participants SET last_seen = ? WHERE call_id = ? AND peer_id = ? AND user_id = ? AND state = 'joined'`)
          .bind(now(), callId, peerId, user.id)
          .run(),
    });
  });

  /** Real-time streaming live captions via Workers AI Deepgram Nova-3 WebSocket (16 kHz linear16 PCM). */
  app.get('/calls/:id/transcribe/stream', async (c) => {
    if (c.req.header('upgrade')?.toLowerCase() !== 'websocket') {
      return c.json({ error: 'Expected WebSocket upgrade' }, 426);
    }
    const ai = c.env.AI;
    if (!ai) return c.json({ error: 'Live captions AI isn’t configured on this server' }, 501);
    const user = c.get('user');
    const callId = c.req.param('id');
    const joined = await c.env.DB
      .prepare(
        `SELECT 1 AS ok
         FROM call_participants p
         JOIN calls c ON c.id = p.call_id
         JOIN vault_access a ON a.vault_id = c.vault_id AND a.user_id = p.user_id
         WHERE p.call_id = ? AND p.user_id = ? AND p.state = 'joined'`,
      )
      .bind(callId, user.id)
      .first<{ ok: number }>();
    if (!joined) return c.json({ error: 'Not joined in this call' }, 403);
    const meta = await callVaultMeta(c.env.DB, callId, user.id);
    if (!meta) return c.json({ error: 'Call not found' }, 404);
    if (meta.state === 'ended') return c.json({ error: 'Call has ended' }, 410);
    if (meta.encrypted || meta.locked) return c.json({ error: 'Private space calls aren’t sent to server AI' }, 403);
    const day = utcDay(now());
    if (!(await countSeconds(c.env.DB, user.id, day, CALL_STREAM_QUOTA_SECONDS))) {
      return c.json({ error: 'Daily transcription limit reached' }, 429);
    }
    const langHint = c.req.query('lang')?.trim() || undefined;
    const opened = await openCallTranscribeStream(ai, langHint);
    if ('error' in opened) {
      await refundSeconds(c.env.DB, user.id, day, CALL_STREAM_QUOTA_SECONDS);
      return c.json({ error: opened.error }, 502);
    }
    return opened.response;
  });

  /** Live-caption audio chunk transcription via Workers AI Whisper (16 kHz mono WAV, <= 16s). */
  app.post('/calls/:id/transcribe', async (c) => {
    const ai = c.env.AI;
    if (!ai) return c.json({ error: 'Live captions AI isn’t configured on this server' }, 501);
    const user = c.get('user');
    const callId = c.req.param('id');
    const joined = await c.env.DB
      .prepare(
        `SELECT 1 AS ok
         FROM call_participants p
         JOIN calls c ON c.id = p.call_id
         JOIN vault_access a ON a.vault_id = c.vault_id AND a.user_id = p.user_id
         WHERE p.call_id = ? AND p.user_id = ? AND p.state = 'joined'`,
      )
      .bind(callId, user.id)
      .first<{ ok: number }>();
    if (!joined) return c.json({ error: 'Not joined in this call' }, 403);
    const meta = await callVaultMeta(c.env.DB, callId, user.id);
    if (!meta) return c.json({ error: 'Call not found' }, 404);
    if (meta.state === 'ended') return c.json({ error: 'Call has ended' }, 410);
    if (meta.encrypted || meta.locked) return c.json({ error: 'Private space calls aren’t sent to server AI' }, 403);
    const rawBuf = await readBoundedBody(c.req.raw, CALL_CAPTION_MAX_WAV_BYTES);
    if (!rawBuf) return c.json({ error: 'Audio chunk too long for live captions' }, 413);
    const bytes = new Uint8Array(rawBuf);
    const langHint = c.req.query('lang')?.trim() || undefined;
    const res = await transcribeCallAudio(c.env.DB, user.id, now(), ai, bytes, langHint);
    return c.json(res.body, res.status as 200);
  });

  /** Live-caption translation via Workers AI Gemma 4 (with fast same-language short-circuit). */
  app.post('/calls/:id/translate', async (c) => {
    const ai = c.env.AI;
    if (!ai) return c.json({ error: 'Live translation isn’t configured on this server' }, 501);
    const user = c.get('user');
    const callId = c.req.param('id');
    const body = await c.req.json<{ text?: unknown; to?: unknown; from?: unknown }>().catch(() => null);
    if (typeof body?.text !== 'string' || typeof body?.to !== 'string') {
      return c.json({ error: 'Specify text and to' }, 400);
    }
    const joined = await c.env.DB
      .prepare(
        `SELECT 1 AS ok
         FROM call_participants p
         JOIN calls c ON c.id = p.call_id
         JOIN vault_access a ON a.vault_id = c.vault_id AND a.user_id = p.user_id
         WHERE p.call_id = ? AND p.user_id = ? AND p.state = 'joined'`,
      )
      .bind(callId, user.id)
      .first<{ ok: number }>();
    if (!joined) return c.json({ error: 'Not joined in this call' }, 403);
    const meta = await callVaultMeta(c.env.DB, callId, user.id);
    if (!meta) return c.json({ error: 'Call not found' }, 404);
    if (meta.state === 'ended') return c.json({ error: 'Call has ended' }, 410);
    if (meta.encrypted || meta.locked) return c.json({ error: 'Private space calls aren’t sent to server AI' }, 403);
    if (!meta.cloudTranslate) return c.json({ error: 'Cloud translation is disabled in this space' }, 403);
    const res = await translateCallText(c.env.DB, user.id, now(), ai, body.text, body.to, typeof body.from === 'string' ? body.from : undefined);
    return c.json(res.body, res.status as 200);
  });

  /** Generates a concise AI meeting summary + action items from a call's caption transcript. */
  app.post('/calls/:id/summarize', async (c) => {
    const ai = c.env.AI;
    if (!ai) return c.json({ error: 'AI summary isn’t configured on this server' }, 501);
    const user = c.get('user');
    const callId = c.req.param('id');
    const meta = await callVaultMeta(c.env.DB, callId, user.id);
    if (!meta || !(await userHasVaultAccess(c.env.DB, user.id, meta.vaultId))) {
      return c.json({ error: 'Call not found' }, 404);
    }
    if (!(await userCanWriteVault(c.env.DB, user.id, meta.vaultId))) {
      return c.json({ error: 'Only editors and admins can summarize calls in this space' }, 403);
    }
    const participated = await c.env.DB
      .prepare(`SELECT 1 AS ok FROM call_participants WHERE call_id = ? AND user_id = ? AND is_guest = 0 AND state IN ('joined', 'left')`)
      .bind(callId, user.id)
      .first<{ ok: number }>();
    if (!participated) return c.json({ error: 'Only participants can summarize this call' }, 403);
    if (meta.encrypted || meta.locked) return c.json({ error: 'Private space calls aren’t sent to server AI' }, 403);
    if (!meta.cloudTranslate) return c.json({ error: 'Cloud AI is disabled in this space' }, 403);
    const body = await c.req.json<{ lines?: unknown; language?: unknown }>().catch(() => null);
    if (!Array.isArray(body?.lines) || body.lines.length === 0) {
      return c.json({ error: 'Provide at least one transcript line' }, 400);
    }
    const lines = body.lines
      .slice(0, CALL_SUMMARY_MAX_LINES)
      .flatMap((item) => {
        if (!item || typeof item !== 'object') return [];
        const speaker = typeof (item as { speaker?: unknown }).speaker === 'string' ? (item as { speaker: string }).speaker.trim().slice(0, 60) : '';
        const text = typeof (item as { text?: unknown }).text === 'string' ? (item as { text: string }).text.trim().slice(0, CALL_CAPTION_MAX_TEXT_LEN) : '';
        return speaker && text ? [{ speaker, text }] : [];
      });
    if (lines.length === 0) return c.json({ error: 'Provide at least one valid transcript line' }, 400);
    const day = utcDay(now());
    if ((await countTranslation(c.env.DB, user.id, day)) === null) {
      return c.json({ error: 'Daily AI limit reached' }, 429);
    }
    const language = typeof body.language === 'string' ? body.language.trim() : undefined;
    const summary = await summarizeCallTranscript(ai, meta.vaultName, lines, language).catch(() => null);
    if (!summary) {
      await refundTranslation(c.env.DB, user.id, day);
      return c.json({ error: 'Could not generate call summary' }, 502);
    }
    return c.json(summary);
  });
}
