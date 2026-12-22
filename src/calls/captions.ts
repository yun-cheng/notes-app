import { VOICE_RATE, wavBytes } from '../domain/voice';
import { CallHttpError } from './api';
import type { CallCaptionPayload, CallTranscribeResponse, CallTranslateResponse } from './protocol';

export interface CaptionLanguageOption {
  code: string;
  label: string;
}

/** Target languages for live caption translation (empty string = show original only). */
export const CAPTION_TRANSLATE_LANGUAGES: readonly CaptionLanguageOption[] = [
  { code: '', label: 'Off (Original)' },
  { code: 'en', label: 'English' },
  { code: 'zh', label: '中文 (简体)' },
  { code: 'zh-Hant', label: '中文 (繁體)' },
  { code: 'ja', label: '日本語' },
  { code: 'ko', label: '한국어' },
  { code: 'es', label: 'Español' },
  { code: 'fr', label: 'Français' },
  { code: 'de', label: 'Deutsch' },
  { code: 'pt', label: 'Português' },
  { code: 'it', label: 'Italiano' },
  { code: 'ru', label: 'Русский' },
  { code: 'hi', label: 'हिन्दी' },
  { code: 'ar', label: 'العربية' },
];

/** Optional spoken language hints for Web Speech Recognition (empty = auto/browser default). */
export const CAPTION_SPOKEN_LANGUAGES: readonly CaptionLanguageOption[] = [
  { code: '', label: 'Auto' },
  { code: 'en-US', label: 'English' },
  { code: 'zh-CN', label: '中文 (普通话)' },
  { code: 'zh-TW', label: '中文 (繁體)' },
  { code: 'ja-JP', label: '日本語' },
  { code: 'ko-KR', label: '한국어' },
  { code: 'es-ES', label: 'Español' },
  { code: 'fr-FR', label: 'Français' },
  { code: 'de-DE', label: 'Deutsch' },
  { code: 'pt-BR', label: 'Português' },
  { code: 'it-IT', label: 'Italiano' },
  { code: 'ru-RU', label: 'Русский' },
  { code: 'hi-IN', label: 'हिन्दी' },
  { code: 'ar-SA', label: 'العربية' },
];

export interface CallCaptionEntry {
  id: string;
  peerId: string;
  speaker: string;
  isLocal: boolean;
  text: string;
  lang: string | null;
  translated?: string;
  translatedTo?: string;
  final: boolean;
  at: number;
}

export function normalizeCaptionLang(code: string | null | undefined): string {
  if (!code) return '';
  const lower = code.trim().toLowerCase();
  if (/^zh-(tw|hk|mo|hant)/.test(lower)) return 'zh-hant';
  if (lower.startsWith('zh')) return 'zh';
  return lower.split('-')[0] || '';
}

export function captionLangBadge(code: string | null | undefined): string {
  if (!code) return '';
  const norm = normalizeCaptionLang(code);
  if (norm === 'zh-hant') return 'ZH-T';
  return norm.toUpperCase();
}

/** Downsamples arbitrary-rate mono PCM into 16 kHz PCM using box-averaging anti-aliasing (avoids aliasing sibilants). */
export function downsampleTo16k(input: Float32Array, inputRate: number): Float32Array {
  if (inputRate <= 0 || inputRate === VOICE_RATE) return new Float32Array(input);
  if (inputRate < VOICE_RATE) {
    const ratio = inputRate / VOICE_RATE;
    const outLen = Math.max(1, Math.floor(input.length / ratio));
    const out = new Float32Array(outLen);
    for (let i = 0; i < outLen; i++) {
      const pos = i * ratio;
      const idx = Math.floor(pos);
      const frac = pos - idx;
      const a = input[idx] ?? 0;
      const b = input[Math.min(idx + 1, input.length - 1)] ?? a;
      out[i] = a + (b - a) * frac;
    }
    return out;
  }
  const ratio = inputRate / VOICE_RATE;
  const outLen = Math.max(1, Math.floor(input.length / ratio));
  const out = new Float32Array(outLen);
  for (let i = 0; i < outLen; i++) {
    const start = Math.floor(i * ratio);
    const end = Math.min(input.length, Math.max(start + 1, Math.floor((i + 1) * ratio)));
    let sum = 0;
    for (let j = start; j < end; j++) sum += input[j] ?? 0;
    out[i] = sum / (end - start);
  }
  return out;
}

function isCjkChar(ch: string): boolean {
  if (!ch) return false;
  const code = ch.charCodeAt(0);
  return (
    (code >= 0x4e00 && code <= 0x9fff) ||
    (code >= 0x3400 && code <= 0x4dbf) ||
    (code >= 0x3040 && code <= 0x30ff) ||
    (code >= 0x3000 && code <= 0x303f) ||
    (code >= 0xff00 && code <= 0xffef)
  );
}

function joinTranscriptSegments(prefix: string, next: string): string {
  if (!prefix) return next;
  if (!next) return prefix;
  if (isCjkChar(prefix[prefix.length - 1] ?? '') || isCjkChar(next[0] ?? '')) return `${prefix}${next}`;
  return `${prefix} ${next}`;
}

function create16kAudioContext(AudioCtx: typeof AudioContext): AudioContext {
  try {
    return new AudioCtx({ sampleRate: VOICE_RATE });
  } catch {
    return new AudioCtx();
  }
}

/**
 * Lightweight VAD-gated audio chunker for a single MediaStream (batch Whisper fallback when streaming WS is unavailable).
 * Buffers speech above an RMS threshold and flushes a 16 kHz mono WAV on trailing silence (~450 ms) or at 2.5 s max,
 * queuing the latest pending chunk if one upload is already in flight so speech is never dropped.
 */
class StreamChunkTranscriber {
  private ctx: AudioContext | null = null;
  private src: MediaStreamAudioSourceNode | null = null;
  private proc: ScriptProcessorNode | null = null;
  private sinkGain: GainNode | null = null;
  private chunks: Float32Array[] = [];
  private totalSamples = 0;
  private hasSpeech = false;
  private lastSpeechAt = 0;
  private firstSpeechAt = 0;
  private inFlight = false;
  private pendingWav: Uint8Array<ArrayBuffer> | null = null;
  private stopped = false;

  constructor(
    private stream: MediaStream,
    private shouldCapture: () => boolean,
    private onWavChunk: (wav: Uint8Array<ArrayBuffer>) => Promise<void>,
  ) {
    this.start();
  }

  private start(): void {
    const AudioCtx =
      typeof window !== 'undefined'
        ? window.AudioContext ?? (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext
        : undefined;
    if (!AudioCtx || this.stream.getAudioTracks().length === 0) return;
    try {
      const ctx = create16kAudioContext(AudioCtx);
      this.ctx = ctx;
      if (ctx.state === 'suspended') void ctx.resume().catch(() => undefined);
      const src = ctx.createMediaStreamSource(this.stream);
      this.src = src;
      const proc = ctx.createScriptProcessor(4096, 1, 1);
      this.proc = proc;
      const sinkGain = ctx.createGain();
      this.sinkGain = sinkGain;
      sinkGain.gain.value = 0;
      proc.onaudioprocess = (ev) => {
        if (this.stopped) return;
        if (!this.shouldCapture()) {
          if (this.hasSpeech) this.flush();
          return;
        }
        const raw = ev.inputBuffer.getChannelData(0);
        let sum = 0;
        for (let i = 0; i < raw.length; i++) sum += raw[i] * raw[i];
        const rms = Math.sqrt(sum / raw.length);
        const now = Date.now();
        const speaking = rms > 0.014;
        if (speaking) {
          if (!this.hasSpeech) {
            this.hasSpeech = true;
            this.firstSpeechAt = now;
          }
          this.lastSpeechAt = now;
        }
        if (this.hasSpeech) {
          const resampled = downsampleTo16k(raw, ctx.sampleRate);
          this.chunks.push(resampled);
          this.totalSamples += resampled.length;
          const silenceMs = now - this.lastSpeechAt;
          const spanMs = now - this.firstSpeechAt;
          // Give Whisper full phrase context (700ms pause / 4.5s max) so fallback never chops words mid-syllable.
          if (silenceMs >= 700 || spanMs >= 4500) {
            this.flush();
          }
        }
      };
      src.connect(proc);
      proc.connect(sinkGain);
      sinkGain.connect(ctx.destination);
    } catch {
      this.stop();
    }
  }

  private flush(): void {
    const chunks = this.chunks;
    const total = this.totalSamples;
    this.chunks = [];
    this.totalSamples = 0;
    this.hasSpeech = false;
    this.firstSpeechAt = 0;
    this.lastSpeechAt = 0;
    // Skip very short clicks/coughs (< 0.3s).
    if (this.stopped || total < Math.floor(VOICE_RATE * 0.3)) return;
    const merged = new Float32Array(total);
    let off = 0;
    for (const c of chunks) {
      merged.set(c, off);
      off += c.length;
    }
    const wav = wavBytes(merged, VOICE_RATE);
    if (this.inFlight) {
      this.pendingWav = wav;
      return;
    }
    this.dispatchWav(wav);
  }

  private dispatchWav(wav: Uint8Array<ArrayBuffer>): void {
    this.inFlight = true;
    void this.onWavChunk(wav).finally(() => {
      this.inFlight = false;
      const queued = this.pendingWav;
      this.pendingWav = null;
      if (queued && !this.stopped) this.dispatchWav(queued);
    });
  }

  stop(): void {
    this.stopped = true;
    this.chunks = [];
    this.totalSamples = 0;
    this.pendingWav = null;
    try {
      if (this.proc) this.proc.onaudioprocess = null;
      this.src?.disconnect();
      this.proc?.disconnect();
      this.sinkGain?.disconnect();
    } catch {
      // Ignore disconnect errors.
    }
    if (this.ctx) {
      void this.ctx.close().catch(() => undefined);
    }
    this.src = null;
    this.proc = null;
    this.sinkGain = null;
    this.ctx = null;
  }
}

/** Converts float32 PCM [-1, 1] into little-endian Int16 linear16 bytes for Deepgram Nova-3 WebSocket streaming. */
function floatToLinear16(samples: Float32Array): ArrayBuffer {
  const buf = new ArrayBuffer(samples.length * 2);
  const view = new DataView(buf);
  for (let i = 0; i < samples.length; i++) {
    const clamped = Math.max(-1, Math.min(1, samples[i] ?? 0));
    view.setInt16(i * 2, clamped < 0 ? Math.round(clamped * 0x8000) : Math.round(clamped * 0x7fff), true);
  }
  return buf;
}

/**
 * Real-time WebSocket PCM streamer to Workers AI `@cf/deepgram/nova-3` (~250–350ms word-by-word captions).
 * Falls back cleanly via `onFallback()` if the browser/server cannot establish the WebSocket stream.
 */
class StreamWsTranscriber {
  private ws: WebSocket | null = null;
  private ctx: AudioContext | null = null;
  private src: MediaStreamAudioSourceNode | null = null;
  private proc: ScriptProcessorNode | null = null;
  private sinkGain: GainNode | null = null;
  private keepAliveTimer: ReturnType<typeof setInterval> | null = null;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private lastAudioSentAt = 0;
  private opened = false;
  private everOpened = false;
  private reconnectAttempts = 0;
  private committedPrefix = '';
  private stopped = false;

  constructor(
    private url: string,
    private stream: MediaStream,
    private shouldCapture: () => boolean,
    private onResult: (text: string, isFinal: boolean, lang: string | null) => void,
    private onFallback: () => void,
    private onOpen?: () => void,
  ) {
    this.connect();
  }

  private scheduleFallback(): void {
    if (this.stopped) return;
    this.stop();
    queueMicrotask(() => this.onFallback());
  }

  private connect(): void {
    const AudioCtx =
      typeof window !== 'undefined'
        ? window.AudioContext ?? (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext
        : undefined;
    if (typeof WebSocket === 'undefined' || !AudioCtx || this.stream.getAudioTracks().length === 0) {
      this.scheduleFallback();
      return;
    }
    this.opened = false;
    this.committedPrefix = '';
    try {
      const ws = new WebSocket(this.url);
      ws.binaryType = 'arraybuffer';
      this.ws = ws;
      ws.onopen = () => {
        if (this.stopped || this.ws !== ws) {
          ws.close();
          return;
        }
        this.opened = true;
        this.everOpened = true;
        this.reconnectAttempts = 0;
        this.lastAudioSentAt = Date.now();
        this.onOpen?.();
        if (!this.ctx) this.startAudioTap(AudioCtx);
        if (this.keepAliveTimer) clearInterval(this.keepAliveTimer);
        this.keepAliveTimer = setInterval(() => {
          if (this.stopped || this.ws?.readyState !== WebSocket.OPEN) return;
          if (Date.now() - this.lastAudioSentAt >= 7500) {
            try {
              this.ws.send(JSON.stringify({ type: 'KeepAlive' }));
              this.lastAudioSentAt = Date.now();
            } catch {
              // Ignore keepalive send failures.
            }
          }
        }, 4000);
      };
      ws.onmessage = (ev) => {
        if (this.stopped || typeof ev.data !== 'string') return;
        try {
          const msg = JSON.parse(ev.data) as {
            type?: string;
            is_final?: boolean;
            speech_final?: boolean;
            channel?: {
              detected_language?: string;
              alternatives?: { transcript?: string; languages?: string[] }[];
            };
          };
          if (msg.type && msg.type !== 'Results') return;
          const alt = msg.channel?.alternatives?.[0];
          const transcript = (alt?.transcript ?? '').trim();
          const isFinal = Boolean(msg.is_final);
          const speechFinal = Boolean(msg.speech_final);
          const lang = msg.channel?.detected_language || alt?.languages?.[0] || null;
          if (transcript) {
            const combined = joinTranscriptSegments(this.committedPrefix, transcript);
            if (isFinal) {
              this.committedPrefix = combined;
              if (speechFinal || combined.length >= 160) {
                this.committedPrefix = '';
                this.onResult(combined, true, lang);
              } else {
                this.onResult(combined, false, lang);
              }
            } else {
              this.onResult(combined, false, lang);
            }
          } else if (speechFinal && this.committedPrefix) {
            const flushed = this.committedPrefix;
            this.committedPrefix = '';
            this.onResult(flushed, true, lang);
          }
        } catch {
          // Ignore non-JSON or metadata frames.
        }
      };
      ws.onerror = () => {
        if (!this.stopped && !this.opened && !this.everOpened) {
          this.scheduleFallback();
        }
      };
      ws.onclose = () => {
        if (this.stopped || this.ws !== ws) return;
        this.ws = null;
        if (this.keepAliveTimer) {
          clearInterval(this.keepAliveTimer);
          this.keepAliveTimer = null;
        }
        // Reconnect briefly on mid-call idle timeout or network blip instead of permanently downgrading to batch Whisper.
        if (this.everOpened && this.reconnectAttempts < 2) {
          this.reconnectAttempts += 1;
          const delayMs = this.reconnectAttempts * 1000;
          this.reconnectTimer = setTimeout(() => {
            this.reconnectTimer = null;
            if (!this.stopped) this.connect();
          }, delayMs);
          return;
        }
        this.scheduleFallback();
      };
    } catch {
      this.scheduleFallback();
    }
  }

  private startAudioTap(AudioCtx: typeof AudioContext): void {
    try {
      const ctx = create16kAudioContext(AudioCtx);
      this.ctx = ctx;
      if (ctx.state === 'suspended') void ctx.resume().catch(() => undefined);
      const src = ctx.createMediaStreamSource(this.stream);
      this.src = src;
      const proc = ctx.createScriptProcessor(2048, 1, 1);
      this.proc = proc;
      const sinkGain = ctx.createGain();
      this.sinkGain = sinkGain;
      sinkGain.gain.value = 0;
      proc.onaudioprocess = (ev) => {
        if (this.stopped || !this.shouldCapture() || this.ws?.readyState !== WebSocket.OPEN) return;
        const raw = ev.inputBuffer.getChannelData(0);
        const pcm16k = downsampleTo16k(raw, ctx.sampleRate);
        try {
          this.ws.send(floatToLinear16(pcm16k));
          this.lastAudioSentAt = Date.now();
        } catch {
          // Close handler will reconnect or trigger fallback.
        }
      };
      src.connect(proc);
      proc.connect(sinkGain);
      sinkGain.connect(ctx.destination);
    } catch {
      this.scheduleFallback();
    }
  }

  stop(): void {
    this.stopped = true;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.keepAliveTimer) {
      clearInterval(this.keepAliveTimer);
      this.keepAliveTimer = null;
    }
    try {
      if (this.proc) this.proc.onaudioprocess = null;
      this.src?.disconnect();
      this.proc?.disconnect();
      this.sinkGain?.disconnect();
    } catch {
      // Ignore disconnect errors.
    }
    if (this.ctx) void this.ctx.close().catch(() => undefined);
    if (this.ws) {
      const ws = this.ws;
      this.ws = null;
      ws.onopen = null;
      ws.onmessage = null;
      ws.onerror = null;
      ws.onclose = null;
      try {
        if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type: 'CloseStream' }));
        ws.close();
      } catch {
        // Ignore close errors.
      }
    }
    this.src = null;
    this.proc = null;
    this.sinkGain = null;
    this.ctx = null;
  }
}

interface SpeechRecognitionLike {
  continuous: boolean;
  interimResults: boolean;
  lang: string;
  onresult: ((ev: { resultIndex: number; results: ArrayLike<{ isFinal: boolean; 0?: { transcript?: string } }> }) => void) | null;
  onerror: ((ev: { error?: string }) => void) | null;
  onend: (() => void) | null;
  start(): void;
  stop(): void;
}

function getSpeechRecognitionCtor(): (new () => SpeechRecognitionLike) | null {
  if (typeof window === 'undefined') return null;
  const g = window as unknown as {
    SpeechRecognition?: new () => SpeechRecognitionLike;
    webkitSpeechRecognition?: new () => SpeechRecognitionLike;
  };
  return g.SpeechRecognition ?? g.webkitSpeechRecognition ?? null;
}

const cachedChromeTranslators = new Map<string, Promise<{ translate(t: string): Promise<string> }>>();
let cachedChromeDetector: Promise<{ detect(t: string): Promise<{ detectedLanguage: string; confidence: number }[]> }> | null = null;

/** Optional Chrome on-device Translator for instant (~30ms) private translation, cached per language pair. */
async function translateOnDeviceFallback(
  text: string,
  to: string,
  fromHint?: string | null,
  onlyReady = false,
): Promise<{ text: string; from: string } | null> {
  const g = globalThis as unknown as {
    Translator?: {
      availability(o: { sourceLanguage: string; targetLanguage: string }): Promise<string>;
      create(o: { sourceLanguage: string; targetLanguage: string }): Promise<{ translate(t: string): Promise<string> }>;
    };
    LanguageDetector?: {
      create(): Promise<{ detect(t: string): Promise<{ detectedLanguage: string; confidence: number }[]> }>;
    };
  };
  if (!g.Translator) return null;
  try {
    let source = fromHint ? normalizeCaptionLang(fromHint) : '';
    if (!source && g.LanguageDetector) {
      if (!cachedChromeDetector) {
        cachedChromeDetector = g.LanguageDetector.create().catch((err) => {
          cachedChromeDetector = null;
          throw err;
        });
      }
      const detector = await cachedChromeDetector;
      const detected = await detector.detect(text);
      source = detected[0]?.detectedLanguage ? normalizeCaptionLang(detected[0].detectedLanguage) : '';
    }
    if (!source) return null;
    const target = to === 'zh-Hant' ? 'zh-Hant' : normalizeCaptionLang(to);
    if (source === normalizeCaptionLang(target)) return { text, from: source };
    const key = `${source}->${target}`;
    let trPromise = cachedChromeTranslators.get(key);
    if (!trPromise) {
      const avail = await g.Translator.availability({ sourceLanguage: source, targetLanguage: target });
      if (onlyReady ? avail !== 'available' : avail !== 'available' && avail !== 'downloadable') return null;
      trPromise = g.Translator.create({ sourceLanguage: source, targetLanguage: target }).catch((err) => {
        cachedChromeTranslators.delete(key);
        throw err;
      });
      cachedChromeTranslators.set(key, trPromise);
    }
    const tr = await trPromise;
    const translated = await tr.translate(text);
    return { text: translated.trim() || text, from: source };
  } catch {
    return null;
  }
}

export interface CallCaptionsConfig {
  myPeerId: string;
  myName: string;
  sendCaption: (payload: CallCaptionPayload) => Promise<void>;
  /** Optional WebSocket URL factory for real-time `@cf/deepgram/nova-3` streaming (returns null for E2EE/private spaces). */
  streamTranscribeUrl?: (lang?: string) => string | null;
  /** Optional batch Whisper fallback; omit or return null from `canUseServerTranscribe` in private/E2EE spaces. */
  transcribeChunk?: (wav: Uint8Array<ArrayBuffer>, lang?: string) => Promise<CallTranscribeResponse>;
  /** Dynamic privacy check evaluated before starting any server audio transcription (default: true when transcribeChunk is set). */
  canUseServerTranscribe?: () => boolean;
  translateText?: (text: string, to: string, from?: string | null) => Promise<CallTranslateResponse>;
  onChange: (entries: CallCaptionEntry[]) => void;
  onNotice?: (message: string | null) => void;
}

const MAX_TRANSCRIPT_ENTRIES = 250;
const REMOTE_SELF_CAPTION_GRACE_MS = 14_000;

/**
 * Coordinates live call captions & live translation for Web calls:
 * - Captures local speech via low-latency Web Speech API (falling back to Workers AI Whisper chunks) and broadcasts
 *   `kind: 'caption'` signals to everyone in the call.
 * - Also transcribes remote peers' audio via Whisper chunks if they aren't broadcasting captions themselves,
 *   so turning on CC works immediately even in mixed-device calls.
 * - Translates finalized lines into the viewer's chosen target language via Workers AI Gemma 4 (or on-device fallback).
 */
export class CallCaptionsEngine {
  private entries: CallCaptionEntry[] = [];
  private enabled = false;
  private muted = false;
  private translateTo = '';
  private spokenLang = '';
  private recognition: SpeechRecognitionLike | null = null;
  private speechFallbackToWhisper = false;
  private speechRestartTimer: ReturnType<typeof setTimeout> | null = null;
  private speechDraftId: string | null = null;
  private lastInterimBroadcastMs = 0;
  private localStream: MediaStream | null = null;
  private localWhisper: StreamChunkTranscriber | null = null;
  private localWs: StreamWsTranscriber | null = null;
  private wsFallbackToBatch = false;
  private batchDisabled = false;
  private remoteStreams = new Map<string, { stream: MediaStream; speaker: string }>();
  private remoteWhispers = new Map<string, { stream: MediaStream; stop: () => void }>();
  private remoteDraftIds = new Map<string, string>();
  private peerLastBroadcastMs = new Map<string, number>();
  private destroyed = false;
  private seq = 0;

  constructor(private cfg: CallCaptionsConfig) {}

  setEnabled(next: boolean): void {
    if (this.destroyed || this.enabled === next) return;
    this.enabled = next;
    if (next) {
      if (!this.muted) this.startLocalCapture();
      this.syncRemoteWhisperers();
      if (this.translateTo) {
        const recent = this.entries
          .filter((e) => e.final && e.translatedTo !== this.translateTo)
          .slice(-5);
        for (const entry of recent) {
          void this.translateEntry(entry.id, entry.text, entry.lang, this.translateTo);
        }
      }
    } else {
      this.wsFallbackToBatch = false;
      this.speechFallbackToWhisper = false;
      this.batchDisabled = false;
      this.stopLocalCapture();
      this.stopAllRemoteWhisperers();
    }
  }

  setMuted(muted: boolean): void {
    if (this.muted === muted) return;
    this.muted = muted;
    if (!this.enabled) return;
    // Pause Web Speech recognition while muted so the browser doesn't keep capturing mic audio.
    if (muted) {
      if (this.recognition) this.stopLocalCapture();
    } else if (!this.recognition && !this.localWhisper && !this.localWs) {
      this.startLocalCapture();
    }
  }

  setSpokenLang(lang: string): void {
    if (this.spokenLang === lang) return;
    this.spokenLang = lang;
    this.wsFallbackToBatch = false;
    if (this.enabled) {
      if (this.recognition || this.localWs || this.localWhisper) {
        this.stopLocalCapture();
        if (!this.muted) this.startLocalCapture();
      }
      if (this.remoteWhispers.size > 0) {
        this.stopAllRemoteWhisperers();
        this.syncRemoteWhisperers();
      }
    }
  }

  setTranslateTo(lang: string): void {
    if (this.translateTo === lang) return;
    this.translateTo = lang;
    // Always clear stale translations from any previous target language first.
    this.entries = this.entries.map((e) =>
      e.translated || e.translatedTo ? { ...e, translated: undefined, translatedTo: undefined } : e,
    );
    this.emit();
    if (!lang || !this.enabled) return;
    // Immediately translate the most recent finalized lines so the live subtitle bar updates right away.
    const recent = this.entries.filter((e) => e.final).slice(-5);
    for (const entry of recent) {
      void this.translateEntry(entry.id, entry.text, entry.lang, lang);
    }
  }

  updateStreams(
    localStream: MediaStream | null,
    remoteStreams: Map<string, { stream: MediaStream; speaker: string }>,
  ): void {
    if (this.destroyed) return;
    const localChanged = this.localStream !== localStream;
    this.localStream = localStream;
    this.remoteStreams = remoteStreams;
    if (this.enabled) {
      // Rebind or stop local WS/Whisper whenever the local stream changes (even while muted, so unmuting later
      // doesn't stay stuck on a dead AudioContext/MediaStream after a mic switch or camera toggle).
      if (localChanged && (this.speechFallbackToWhisper || this.localWs != null || this.localWhisper != null)) {
        if (this.muted) {
          this.localWs?.stop();
          this.localWs = null;
          this.localWhisper?.stop();
          this.localWhisper = null;
        } else {
          this.restartLocalWhisper();
        }
      }
      this.syncRemoteWhisperers();
    }
  }

  /** Ingests a `kind: 'caption'` signal broadcast by another participant. */
  handleIncomingCaption(fromPeer: string, speaker: string, payload: unknown): void {
    if (this.destroyed || !payload || typeof payload !== 'object') return;
    const p = payload as Partial<CallCaptionPayload>;
    const id = typeof p.id === 'string' && p.id.trim() ? `${fromPeer}:${p.id.trim()}` : `${fromPeer}:${Date.now()}`;
    const text = typeof p.text === 'string' ? p.text.trim() : '';
    if (!text) return;
    const lang = typeof p.lang === 'string' && p.lang.trim() ? p.lang.trim() : null;
    const isFinal = p.final !== false;
    const existing = this.entries.find((e) => e.id === id);
    if (existing?.final && (!isFinal || existing.text === text)) return;
    const at = typeof p.at === 'number' && Number.isFinite(p.at) ? p.at : Date.now();
    this.peerLastBroadcastMs.set(fromPeer, Date.now());
    this.upsertEntry({
      id,
      peerId: fromPeer,
      speaker,
      isLocal: false,
      text,
      lang,
      final: isFinal,
      at,
    });
    if (this.enabled && isFinal && this.translateTo) {
      void this.translateEntry(id, text, lang, this.translateTo);
    }
  }

  private nextId(): string {
    this.seq += 1;
    return `c-${Date.now().toString(36)}-${this.seq}`;
  }

  private startLocalCapture(): void {
    this.stopLocalCapture();
    // Prefer real-time Deepgram Nova-3 WebSocket streaming FIRST on Web too (far more accurate and faster than
    // legacy browser webkitSpeechRecognition, which drops words on pauses and locks to navigator.language).
    const preferWs =
      this.canUseServerTranscribe() &&
      !this.wsFallbackToBatch &&
      Boolean(this.cfg.streamTranscribeUrl?.(this.spokenLang || undefined));
    if (preferWs) {
      this.speechFallbackToWhisper = true;
      this.restartLocalWhisper();
      return;
    }
    const Ctor = getSpeechRecognitionCtor();
    if (Ctor && !this.speechFallbackToWhisper) {
      try {
        const rec = new Ctor();
        rec.continuous = true;
        rec.interimResults = true;
        rec.lang = this.spokenLang || (typeof navigator !== 'undefined' ? navigator.language : 'en-US') || 'en-US';
        rec.onresult = (ev) => {
          if (this.destroyed || !this.enabled || this.muted) return;
          for (let i = ev.resultIndex; i < ev.results.length; i++) {
            const res = ev.results[i];
            const text = (res?.[0]?.transcript ?? '').trim();
            if (!text) continue;
            const isFinal = Boolean(res.isFinal);
            if (!this.speechDraftId) this.speechDraftId = this.nextId();
            const rawId = this.speechDraftId;
            const fullId = `${this.cfg.myPeerId}:${rawId}`;
            const lang = rec.lang || null;
            const at = Date.now();
            this.upsertEntry({
              id: fullId,
              peerId: this.cfg.myPeerId,
              speaker: this.cfg.myName,
              isLocal: true,
              text,
              lang,
              final: isFinal,
              at,
            });
            if (isFinal) {
              this.speechDraftId = null;
              void this.cfg.sendCaption({ id: rawId, text, lang, final: true, at }).catch(() => undefined);
              if (this.translateTo) {
                void this.translateEntry(fullId, text, lang, this.translateTo);
              }
            } else if (at - this.lastInterimBroadcastMs >= 250) {
              this.lastInterimBroadcastMs = at;
              void this.cfg.sendCaption({ id: rawId, text, lang, final: false, at }).catch(() => undefined);
            }
          }
        };
        rec.onerror = (ev) => {
          if (this.destroyed || !this.enabled) return;
          if (ev.error === 'not-allowed' || ev.error === 'service-not-allowed' || ev.error === 'network') {
            // Browser speech service blocked or unavailable (e.g. Brave/Firefox/headless): fall back cleanly to Whisper.
            this.speechFallbackToWhisper = true;
            this.stopLocalCapture();
            this.restartLocalWhisper();
          }
        };
        rec.onend = () => {
          if (this.destroyed || !this.enabled || this.recognition !== rec) return;
          this.speechRestartTimer = setTimeout(() => {
            if (this.destroyed || !this.enabled || this.recognition !== rec) return;
            try {
              rec.start();
            } catch {
              this.speechFallbackToWhisper = true;
              this.stopLocalCapture();
              this.restartLocalWhisper();
            }
          }, 350);
        };
        this.recognition = rec;
        rec.start();
        return;
      } catch {
        this.speechFallbackToWhisper = true;
      }
    } else {
      this.speechFallbackToWhisper = true;
    }
    this.restartLocalWhisper();
  }

  private canUseServerTranscribe(): boolean {
    if (this.batchDisabled && this.wsFallbackToBatch) return false;
    return this.cfg.canUseServerTranscribe ? this.cfg.canUseServerTranscribe() : !!this.cfg.transcribeChunk;
  }

  private handleTerminalBatchError(err: unknown): boolean {
    if (err instanceof CallHttpError && (err.status === 403 || err.status === 429 || err.status === 501)) {
      this.batchDisabled = true;
      this.wsFallbackToBatch = true;
      this.localWhisper?.stop();
      this.localWhisper = null;
      this.stopAllRemoteWhisperers();
      this.cfg.onNotice?.(err.message);
      return true;
    }
    return false;
  }

  private restartLocalWhisper(): void {
    this.localWs?.stop();
    this.localWs = null;
    this.localWhisper?.stop();
    this.localWhisper = null;
    if (!this.enabled || !this.localStream || this.localStream.getAudioTracks().length === 0) return;
    if (!this.canUseServerTranscribe()) return;

    const wsUrl = !this.wsFallbackToBatch ? this.cfg.streamTranscribeUrl?.(this.spokenLang || undefined) : null;
    if (wsUrl) {
      const ws = new StreamWsTranscriber(
        wsUrl,
        this.localStream,
        () => this.enabled && !this.muted && this.canUseServerTranscribe(),
        (text, isFinal, detectedLang) => {
          if (this.destroyed || !this.enabled || !text) return;
          if (!this.speechDraftId) this.speechDraftId = this.nextId();
          const rawId = this.speechDraftId;
          const fullId = `${this.cfg.myPeerId}:${rawId}`;
          const lang = detectedLang || (this.spokenLang || null);
          const at = Date.now();
          this.upsertEntry({
            id: fullId,
            peerId: this.cfg.myPeerId,
            speaker: this.cfg.myName,
            isLocal: true,
            text,
            lang,
            final: isFinal,
            at,
          });
          if (isFinal) {
            this.speechDraftId = null;
            void this.cfg.sendCaption({ id: rawId, text, lang, final: true, at }).catch(() => undefined);
            if (this.translateTo) {
              void this.translateEntry(fullId, text, lang, this.translateTo);
            }
          } else if (at - this.lastInterimBroadcastMs >= 250) {
            this.lastInterimBroadcastMs = at;
            void this.cfg.sendCaption({ id: rawId, text, lang, final: false, at }).catch(() => undefined);
          }
        },
        () => {
          if (this.destroyed || !this.enabled || this.localWs !== ws) return;
          this.wsFallbackToBatch = true;
          this.localWs = null;
          this.cfg.onNotice?.('Using Whisper batch fallback (streaming captions unavailable).');
          this.restartLocalWhisper();
        },
        () => {
          if (!this.destroyed && this.enabled && this.localWs === ws) this.cfg.onNotice?.(null);
        },
      );
      this.localWs = ws;
      return;
    }

    const transcribeChunk = this.cfg.transcribeChunk;
    if (!transcribeChunk || this.batchDisabled) return;
    this.localWhisper = new StreamChunkTranscriber(
      this.localStream,
      () => this.enabled && !this.muted && this.canUseServerTranscribe(),
      async (wav) => {
        if (!this.canUseServerTranscribe() || this.batchDisabled) return;
        try {
          const res = await transcribeChunk(wav, this.spokenLang || undefined);
          if (this.destroyed || !this.enabled || !res.text) return;
          const rawId = this.nextId();
          const fullId = `${this.cfg.myPeerId}:${rawId}`;
          const at = Date.now();
          this.upsertEntry({
            id: fullId,
            peerId: this.cfg.myPeerId,
            speaker: this.cfg.myName,
            isLocal: true,
            text: res.text,
            lang: res.language,
            final: true,
            at,
          });
          void this.cfg.sendCaption({ id: rawId, text: res.text, lang: res.language, final: true, at }).catch(() => undefined);
          if (this.translateTo) {
            void this.translateEntry(fullId, res.text, res.language, this.translateTo);
          }
        } catch (err) {
          if (!this.handleTerminalBatchError(err)) {
            this.cfg.onNotice?.(err instanceof Error ? err.message : null);
          }
        }
      },
    );
  }

  private stopLocalCapture(): void {
    if (this.speechRestartTimer) {
      clearTimeout(this.speechRestartTimer);
      this.speechRestartTimer = null;
    }
    if (this.recognition) {
      const rec = this.recognition;
      this.recognition = null;
      rec.onresult = null;
      rec.onerror = null;
      rec.onend = null;
      try {
        rec.stop();
      } catch {
        // Ignore stop errors.
      }
    }
    this.speechDraftId = null;
    this.localWs?.stop();
    this.localWs = null;
    this.localWhisper?.stop();
    this.localWhisper = null;
  }

  private syncRemoteWhisperers(): void {
    if (!this.enabled || !this.canUseServerTranscribe()) {
      this.stopAllRemoteWhisperers();
      return;
    }
    // Remove transcribers for peers that left or changed stream.
    for (const [peerId, item] of this.remoteWhispers) {
      const next = this.remoteStreams.get(peerId);
      if (!next || next.stream !== item.stream) {
        item.stop();
        this.remoteWhispers.delete(peerId);
        this.remoteDraftIds.delete(peerId);
      }
    }
    // Start streaming (or batch Whisper fallback) transcribers for remote peers with audio tracks.
    for (const [peerId, { stream }] of this.remoteStreams) {
      if (this.remoteWhispers.has(peerId) || stream.getAudioTracks().length === 0) continue;
      this.startRemoteTranscriber(peerId, stream);
    }
  }

  private startRemoteTranscriber(peerId: string, stream: MediaStream): void {
    if (!this.canUseServerTranscribe()) return;
    const shouldCapture = () => {
      if (!this.enabled || !this.canUseServerTranscribe()) return false;
      const lastSelf = this.peerLastBroadcastMs.get(peerId) ?? 0;
      return Date.now() - lastSelf > REMOTE_SELF_CAPTION_GRACE_MS;
    };
    const wsUrl = !this.wsFallbackToBatch ? this.cfg.streamTranscribeUrl?.(this.spokenLang || undefined) : null;
    if (wsUrl) {
      let entry!: { stream: MediaStream; stop: () => void };
      const ws = new StreamWsTranscriber(
        wsUrl,
        stream,
        shouldCapture,
        (text, isFinal, detectedLang) => {
          if (this.destroyed || !this.enabled || !text) return;
          const speaker = this.remoteStreams.get(peerId)?.speaker ?? 'Participant';
          let rawId = this.remoteDraftIds.get(peerId);
          if (!rawId) {
            rawId = `s-${this.nextId()}`;
            this.remoteDraftIds.set(peerId, rawId);
          }
          const id = `${peerId}:${rawId}`;
          const lang = detectedLang || (this.spokenLang || null);
          const at = Date.now();
          this.upsertEntry({
            id,
            peerId,
            speaker,
            isLocal: false,
            text,
            lang,
            final: isFinal,
            at,
          });
          if (isFinal) {
            this.remoteDraftIds.delete(peerId);
            if (this.translateTo) void this.translateEntry(id, text, lang, this.translateTo);
          }
        },
        () => {
          if (this.destroyed || !this.enabled || this.remoteWhispers.get(peerId) !== entry) return;
          this.wsFallbackToBatch = true;
          this.remoteWhispers.delete(peerId);
          if (this.remoteStreams.get(peerId)?.stream === stream) {
            this.startRemoteTranscriber(peerId, stream);
          }
        },
      );
      entry = { stream, stop: () => ws.stop() };
      this.remoteWhispers.set(peerId, entry);
      return;
    }

    const transcribeChunk = this.cfg.transcribeChunk;
    if (!transcribeChunk || this.batchDisabled) return;
    const transcriber = new StreamChunkTranscriber(
      stream,
      shouldCapture,
      async (wav) => {
        if (!this.canUseServerTranscribe() || this.batchDisabled) return;
        try {
          const res = await transcribeChunk(wav, this.spokenLang || undefined);
          if (this.destroyed || !this.enabled || !res.text) return;
          const speaker = this.remoteStreams.get(peerId)?.speaker ?? 'Participant';
          const detectedLang = res.language || (this.spokenLang || null);
          const id = `${peerId}:w-${this.nextId()}`;
          const at = Date.now();
          this.upsertEntry({
            id,
            peerId,
            speaker,
            isLocal: false,
            text: res.text,
            lang: detectedLang,
            final: true,
            at,
          });
          if (this.translateTo) {
            void this.translateEntry(id, res.text, detectedLang, this.translateTo);
          }
        } catch (err) {
          this.handleTerminalBatchError(err);
        }
      },
    );
    this.remoteWhispers.set(peerId, { stream, stop: () => transcriber.stop() });
  }

  private stopAllRemoteWhisperers(): void {
    for (const item of this.remoteWhispers.values()) item.stop();
    this.remoteWhispers.clear();
    this.remoteDraftIds.clear();
  }

  private async translateEntry(id: string, text: string, fromLang: string | null, toLang: string): Promise<void> {
    if (!toLang || this.destroyed) return;
    if (fromLang && normalizeCaptionLang(fromLang) === normalizeCaptionLang(toLang)) return;
    // Try ready on-device Chrome Translator first (~30ms, free, works in E2EE spaces).
    const fastLocal = await translateOnDeviceFallback(text, toLang, fromLang, true);
    if (fastLocal) {
      if (this.destroyed || this.translateTo !== toLang) return;
      if (normalizeCaptionLang(fastLocal.from) !== normalizeCaptionLang(toLang)) {
        this.patchEntry(id, { lang: fastLocal.from, translated: fastLocal.text, translatedTo: toLang });
      }
      return;
    }
    try {
      if (!this.cfg.translateText) throw new Error('Server translation disabled');
      const res = await this.cfg.translateText(text, toLang, fromLang);
      if (this.destroyed || this.translateTo !== toLang) return;
      if (res.unchanged) {
        this.patchEntry(id, { lang: res.from || fromLang });
      } else {
        this.patchEntry(id, { lang: res.from || fromLang, translated: res.text, translatedTo: toLang });
      }
      return;
    } catch {
      // Server translation unavailable (e.g. encrypted space or offline): try downloadable on-device Translator.
      const local = await translateOnDeviceFallback(text, toLang, fromLang, false);
      if (!local || this.destroyed || this.translateTo !== toLang) return;
      if (normalizeCaptionLang(local.from) !== normalizeCaptionLang(toLang)) {
        this.patchEntry(id, { lang: local.from, translated: local.text, translatedTo: toLang });
      }
    }
  }

  private upsertEntry(entry: CallCaptionEntry): void {
    const idx = this.entries.findIndex((e) => e.id === entry.id);
    if (idx >= 0) {
      const prev = this.entries[idx];
      this.entries = [
        ...this.entries.slice(0, idx),
        { ...prev, ...entry },
        ...this.entries.slice(idx + 1),
      ];
    } else {
      const next = [...this.entries, entry];
      this.entries = next.length > MAX_TRANSCRIPT_ENTRIES ? next.slice(next.length - MAX_TRANSCRIPT_ENTRIES) : next;
    }
    this.emit();
  }

  private patchEntry(id: string, patch: Partial<CallCaptionEntry>): void {
    const idx = this.entries.findIndex((e) => e.id === id);
    if (idx < 0) return;
    this.entries = [
      ...this.entries.slice(0, idx),
      { ...this.entries[idx], ...patch },
      ...this.entries.slice(idx + 1),
    ];
    this.emit();
  }

  private emit(): void {
    if (!this.destroyed) this.cfg.onChange(this.entries);
  }

  destroy(): void {
    this.destroyed = true;
    this.enabled = false;
    this.stopLocalCapture();
    this.stopAllRemoteWhisperers();
    this.remoteStreams.clear();
    this.peerLastBroadcastMs.clear();
  }
}
