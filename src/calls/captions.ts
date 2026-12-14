import { VOICE_RATE, wavBytes } from '../domain/voice';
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

/** Downsamples arbitrary-rate mono PCM into 16 kHz PCM for Whisper. */
function downsampleTo16k(input: Float32Array, inputRate: number): Float32Array {
  if (inputRate === VOICE_RATE) return new Float32Array(input);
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

/**
 * Lightweight VAD-gated audio chunker for a single MediaStream (local mic fallback or remote peer audio).
 * Buffers speech above an RMS threshold and flushes a 16 kHz mono WAV on trailing silence (~850 ms) or at 5 s max.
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
      const ctx = new AudioCtx();
      if (ctx.state === 'suspended') void ctx.resume().catch(() => undefined);
      const src = ctx.createMediaStreamSource(this.stream);
      const proc = ctx.createScriptProcessor(4096, 1, 1);
      const sinkGain = ctx.createGain();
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
          if (silenceMs >= 850 || spanMs >= 5000) {
            this.flush();
          }
        }
      };
      src.connect(proc);
      proc.connect(sinkGain);
      sinkGain.connect(ctx.destination);
      this.ctx = ctx;
      this.src = src;
      this.proc = proc;
      this.sinkGain = sinkGain;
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
    // Skip very short clicks/coughs (< 0.35s) or overlapping uploads.
    if (this.stopped || this.inFlight || total < Math.floor(VOICE_RATE * 0.35)) return;
    const merged = new Float32Array(total);
    let off = 0;
    for (const c of chunks) {
      merged.set(c, off);
      off += c.length;
    }
    const wav = wavBytes(merged, VOICE_RATE);
    this.inFlight = true;
    void this.onWavChunk(wav).finally(() => {
      this.inFlight = false;
    });
  }

  stop(): void {
    this.stopped = true;
    this.chunks = [];
    this.totalSamples = 0;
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

/** Optional Chrome on-device Translator fallback for encrypted spaces or offline calls. */
async function translateOnDeviceFallback(text: string, to: string, fromHint?: string | null): Promise<{ text: string; from: string } | null> {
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
      const detector = await g.LanguageDetector.create();
      const detected = await detector.detect(text);
      source = detected[0]?.detectedLanguage ? normalizeCaptionLang(detected[0].detectedLanguage) : '';
    }
    if (!source) return null;
    const target = to === 'zh-Hant' ? 'zh-Hant' : normalizeCaptionLang(to);
    if (source === normalizeCaptionLang(target)) return { text, from: source };
    const avail = await g.Translator.availability({ sourceLanguage: source, targetLanguage: target });
    if (avail !== 'available' && avail !== 'downloadable') return null;
    const tr = await g.Translator.create({ sourceLanguage: source, targetLanguage: target });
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
  transcribeChunk: (wav: Uint8Array<ArrayBuffer>, lang?: string) => Promise<CallTranscribeResponse>;
  translateText: (text: string, to: string, from?: string | null) => Promise<CallTranslateResponse>;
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
  private remoteStreams = new Map<string, { stream: MediaStream; speaker: string }>();
  private remoteWhispers = new Map<string, { stream: MediaStream; transcriber: StreamChunkTranscriber }>();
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
    } else if (!this.recognition && !this.localWhisper) {
      this.startLocalCapture();
    }
  }

  setSpokenLang(lang: string): void {
    if (this.spokenLang === lang) return;
    this.spokenLang = lang;
    if (this.enabled && this.recognition) {
      this.stopLocalCapture();
      if (!this.muted) this.startLocalCapture();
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
      if (localChanged && this.speechFallbackToWhisper) {
        this.restartLocalWhisper();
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
            } else if (at - this.lastInterimBroadcastMs >= 900) {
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

  private restartLocalWhisper(): void {
    this.localWhisper?.stop();
    this.localWhisper = null;
    if (!this.enabled || !this.localStream || this.localStream.getAudioTracks().length === 0) return;
    this.localWhisper = new StreamChunkTranscriber(
      this.localStream,
      () => this.enabled && !this.muted,
      async (wav) => {
        try {
          const res = await this.cfg.transcribeChunk(wav, this.spokenLang || undefined);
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
          this.cfg.onNotice?.(err instanceof Error ? err.message : null);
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
    this.localWhisper?.stop();
    this.localWhisper = null;
  }

  private syncRemoteWhisperers(): void {
    if (!this.enabled) {
      this.stopAllRemoteWhisperers();
      return;
    }
    // Remove whisperers for peers that left or changed stream.
    for (const [peerId, item] of this.remoteWhispers) {
      const next = this.remoteStreams.get(peerId);
      if (!next || next.stream !== item.stream) {
        item.transcriber.stop();
        this.remoteWhispers.delete(peerId);
      }
    }
    // Start whisperers for remote peers with audio tracks.
    for (const [peerId, { stream }] of this.remoteStreams) {
      if (this.remoteWhispers.has(peerId) || stream.getAudioTracks().length === 0) continue;
      const transcriber = new StreamChunkTranscriber(
        stream,
        () => {
          if (!this.enabled) return false;
          // Skip Whisper fallback if this peer is actively broadcasting its own captions.
          const lastSelf = this.peerLastBroadcastMs.get(peerId) ?? 0;
          return Date.now() - lastSelf > REMOTE_SELF_CAPTION_GRACE_MS;
        },
        async (wav) => {
          try {
            const res = await this.cfg.transcribeChunk(wav, this.spokenLang || undefined);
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
          } catch {
            // Ignore transient chunk errors so live captions stay unobtrusive.
          }
        },
      );
      this.remoteWhispers.set(peerId, { stream, transcriber });
    }
  }

  private stopAllRemoteWhisperers(): void {
    for (const item of this.remoteWhispers.values()) item.transcriber.stop();
    this.remoteWhispers.clear();
  }

  private async translateEntry(id: string, text: string, fromLang: string | null, toLang: string): Promise<void> {
    if (!toLang || this.destroyed) return;
    if (fromLang && normalizeCaptionLang(fromLang) === normalizeCaptionLang(toLang)) return;
    try {
      const res = await this.cfg.translateText(text, toLang, fromLang);
      if (this.destroyed || this.translateTo !== toLang) return;
      if (res.unchanged) {
        this.patchEntry(id, { lang: res.from || fromLang });
      } else {
        this.patchEntry(id, { lang: res.from || fromLang, translated: res.text, translatedTo: toLang });
      }
      return;
    } catch {
      // Server translation unavailable (e.g. encrypted space or offline): try Chrome on-device Translator.
      const local = await translateOnDeviceFallback(text, toLang, fromLang);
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
