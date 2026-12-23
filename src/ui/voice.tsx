import { useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore, type KeyboardEvent, type MouseEvent, type PointerEvent } from 'react';
import { createPortal } from 'react-dom';
import { clipLength, type FileInfo } from '../domain/content';
import { canChangeInTheOpen } from '../domain/access';
import { cueAt, cutPoints, joinTranscripts, PEAK_BARS, VOICE_RATE, wavBytes, type Transcript } from '../domain/voice';
import { decodeVoice } from '../photos/audio';
import type { PhotoService } from '../photos/service';
import { useCardsSelect, useServices } from '../state/CardsContext';
import { transcribePiece, type TranscribeResult } from '../sync/http';
import { ContextMenu, Item, Shield } from './EntryMenu';
import { writeClipboard } from './entryActions';
import { Icon } from './Icon';
import { useToast } from './Toast';
import { useVideoAddress } from './video';
import { readySound, releaseSound, setVoiceVolume, toggleVoiceMute, useVoiceVolume } from './voiceSound';

/**
 * The voice messages on show, so they play one at a time, as Telegram plays them, and on from one that ends to the
 * next while they come one after another: in the same entry, or the entry just after it in the journal.
 */
const players = new Map<HTMLElement, { play: () => boolean; pause: () => void }>();

/** The voice messages on show beside `root` (in the journal, or the same open entry), in order, after it or before it, nearest first. */
function besides(root: HTMLElement, after: boolean): HTMLElement[] {
  const scope = root.closest('.stream, .ProseMirror') ?? document.body;
  const side = after ? Node.DOCUMENT_POSITION_FOLLOWING : Node.DOCUMENT_POSITION_PRECEDING;
  return [...players.keys()]
    .filter((r) => r !== root && scope.contains(r) && root.compareDocumentPosition(r) & side)
    .sort((a, b) => (a.compareDocumentPosition(b) & side ? -1 : 1));
}

/** Plays the voice message after `root` if it comes straight after: in the same entry, or the next one. Whether one did. */
function playAfter(root: HTMLElement): boolean {
  const next = besides(root, true)[0];
  if (!next) return false;
  const entry = root.closest('.stream__entry');
  const nextEntry = next.closest('.stream__entry');
  if (entry !== nextEntry) {
    const scope = root.closest('.stream, .ProseMirror') ?? document.body;
    const entries = [...scope.querySelectorAll('.stream__entry')];
    if (!entry || !nextEntry || entries.indexOf(nextEntry) !== entries.indexOf(entry) + 1) return false;
  }
  return players.get(next)?.play() ?? false;
}

/** Plays the voice message before or after `root`, as the bar's ‹‹ and ›› do, from its start: any on show, the nearest that can play. */
function skip(root: HTMLElement, after: boolean): void {
  for (const r of besides(root, after)) {
    const el = r.querySelector('audio');
    if (el) el.currentTime = 0;
    if (players.get(r)?.play()) return;
  }
}

/**
 * The voice message playing, or played and only paused, as the bar over the page shows it (`VoiceBar`), as Telegram
 * shows one: till it's closed, or it ends with none after it. `owner` is its player, which keeps it up to date.
 */
interface NowPlaying {
  root: HTMLElement;
  name: string;
  /** What's being said, when it's transcribed. */
  saying: string | null;
  playing: boolean;
  time: number;
  total: number;
  speed: number;
  toggle: () => void;
  seek: (to: number) => void;
  faster: () => void;
}
let owner: HTMLElement | null = null;
let now: NowPlaying | null = null;
const nowListeners = new Set<() => void>();
const setNow = (next: NowPlaying | null) => {
  now = next;
  nowListeners.forEach((l) => l());
};
const letGo = (root: HTMLElement | null) => {
  if (!root || owner !== root) return;
  owner = null;
  setNow(null);
};

/**
 * The voice messages whose transcript is hidden on this device, as Telegram folds one away: each one's own choice,
 * kept (the newest few hundred) so it stays hidden.
 */
const HIDDEN_KEY = 'voice-transcripts-hidden';
let voiceHiddenAccountId: string | null = null;
const hiddenStorageKey = (accountId: string | null) => (accountId ? `${HIDDEN_KEY}:${accountId}` : HIDDEN_KEY);

function readHidden(accountId: string | null): ReadonlySet<string> {
  try {
    const ids = JSON.parse(localStorage.getItem(hiddenStorageKey(accountId)) ?? '[]') as unknown;
    return new Set(Array.isArray(ids) ? ids.filter((id): id is string => typeof id === 'string') : []);
  } catch {
    return new Set<string>();
  }
}

let hidden: ReadonlySet<string> = readHidden(null);
const hiddenListeners = new Set<() => void>();

export function setVoiceHiddenAccount(accountId: string | null) {
  voiceHiddenAccountId = accountId;
  hidden = readHidden(accountId);
  hiddenListeners.forEach((l) => l());
}

export function forgetVoiceHidden(accountId: string) {
  if (voiceHiddenAccountId === accountId) {
    hidden = new Set<string>();
    hiddenListeners.forEach((l) => l());
  }
  try {
    localStorage.removeItem(`${HIDDEN_KEY}:${accountId}`);
    localStorage.removeItem(HIDDEN_KEY);
  } catch {
    // Ignore storage errors.
  }
}

function setHidden(id: string, hide: boolean) {
  const next = new Set(hidden);
  next.delete(id);
  if (hide) next.add(id);
  hidden = next;
  try {
    localStorage.setItem(hiddenStorageKey(voiceHiddenAccountId), JSON.stringify([...next].slice(-500)));
  } catch {
    // Hidden this visit only.
  }
  hiddenListeners.forEach((l) => l());
}
const useHidden = (id: string) =>
  useSyncExternalStore(
    (l) => (hiddenListeners.add(l), () => void hiddenListeners.delete(l)),
    () => hidden.has(id),
  );

/** The longest voice message recorded at once: a quarter of what a day's transcribing allows. */
export const MAX_RECORDING_SECONDS = 15 * 60;

type Job = { state: 'working' } | { state: 'done'; words: Transcript } | { state: 'failed'; message: string };

/**
 * Voice messages being transcribed, and how each went, this visit: kept apart from any one view of them, so a
 * transcript that comes back after its editor has closed (an entry sent from the journal box) still reaches the entry,
 * through the next view of it that can change it.
 */
const jobs = new Map<string, Job>();
const listeners = new Set<() => void>();
const setJob = (id: string, job: Job | null) => {
  if (job) jobs.set(id, job);
  else jobs.delete(id);
  listeners.forEach((l) => l());
};
const subscribe = (l: () => void) => (listeners.add(l), () => void listeners.delete(l));

const SPEED_KEY = 'voice-speed';
const VALID_SPEEDS = [1, 1.5, 2] as const;
let voiceSpeed: number = (() => {
  try {
    const raw = Number(localStorage.getItem(SPEED_KEY));
    return VALID_SPEEDS.includes(raw as (typeof VALID_SPEEDS)[number]) ? raw : 1;
  } catch {
    return 1;
  }
})();
const speedListeners = new Set<() => void>();
function setVoiceSpeed(next: number) {
  voiceSpeed = next;
  try {
    localStorage.setItem(SPEED_KEY, String(next));
  } catch {
    // Kept for this visit only.
  }
  speedListeners.forEach((l) => l());
}
const useVoiceSpeed = () =>
  useSyncExternalStore(
    (l) => (speedListeners.add(l), () => void speedListeners.delete(l)),
    () => voiceSpeed,
  );

/** Bounded map so orphaned recorded audio buffers never accumulate unbounded RAM. */
class BoundedVoiceMap extends Map<string, Float32Array | null> {
  private readonly max = 5;
  override set(key: string, value: Float32Array | null): this {
    this.delete(key);
    super.set(key, value);
    while (this.size > this.max) {
      const oldest = this.keys().next().value;
      if (oldest === undefined) break;
      this.delete(oldest);
    }
    return this;
  }
}

/**
 * Voice messages recorded on this device this visit, transcribed as soon as a view of them that can change them
 * shows, each with its sound as decoded when it was added (null if it couldn't be), so it isn't decoded again.
 */
export const recordedHere: Map<string, Float32Array | null> = new BoundedVoiceMap();

/** Monotonic lock/sign-out epoch so in-flight transcriptions abort immediately when private spaces lock. */
let voiceEpoch = 0;

/** Clears in-memory recorded audio buffers, pauses active players, hides VoiceBar, and aborts in-flight transcriptions when private spaces lock. */
export function forgetVoiceMemory() {
  voiceEpoch++;
  for (const p of players.values()) p.pause();
  if (owner || now) {
    owner = null;
    setNow(null);
  }
  if (!recordedHere.size && !jobs.size) return;
  recordedHere.clear();
  jobs.clear();
  listeners.forEach((l) => l());
}

const PROBLEM: Record<Exclude<TranscribeResult, { text: string }>['error'], string> = {
  encrypted: 'Voice in an encrypted space reaches the server only encrypted, so it isn’t transcribed.',
  limit: 'That’s an hour of voice transcribed today, as much as a day has. Try again tomorrow.',
  not_set_up: 'This server can’t transcribe voice.',
  offline: 'Transcribing needs a connection. Try again once you’re online.',
  failed: 'Couldn’t transcribe it. Try again.',
};

/** Transcribes a voice message on the server, a piece of up to two minutes at a time, cut between words. */
async function transcribe(id: string, vaultId: string, photos: PhotoService, decoded: Float32Array | null = null): Promise<void> {
  if (jobs.get(id)?.state === 'working') return;
  const myEpoch = voiceEpoch;
  setJob(id, { state: 'working' });
  try {
    const blob = decoded ? null : await photos.blob(id).catch(() => null);
    if (myEpoch !== voiceEpoch) return;
    if (!decoded && !blob) return setJob(id, { state: 'failed', message: 'This recording isn’t here yet: it hasn’t been uploaded from its device.' });
    const samples = decoded ?? (await decodeVoice(blob!).catch(() => null));
    if (myEpoch !== voiceEpoch) return;
    if (!samples || !samples.length) return setJob(id, { state: 'failed', message: 'This browser can’t read this recording to transcribe it.' });
    const bounds = [0, ...cutPoints(samples), samples.length];
    const pieces = [];
    for (let i = 0; i + 1 < bounds.length; i++) {
      if (myEpoch !== voiceEpoch) return;
      const got = await transcribePiece(vaultId, wavBytes(samples.subarray(bounds[i], bounds[i + 1])));
      if (myEpoch !== voiceEpoch) return;
      if ('error' in got) return setJob(id, { state: 'failed', message: PROBLEM[got.error] });
      pieces.push({ offset: bounds[i] / VOICE_RATE, ...got });
    }
    if (myEpoch !== voiceEpoch) return;
    setJob(id, { state: 'done', words: joinTranscripts(pieces) });
  } catch {
    if (myEpoch !== voiceEpoch) return;
    setJob(id, { state: 'failed', message: PROBLEM.failed });
  }
}

/** Reads a finite playable duration from an `<audio>` element, falling back to `seekable` for WebM streams with `Infinity` duration. */
function readDuration(el: HTMLAudioElement): number | null {
  if (Number.isFinite(el.duration) && el.duration > 0) return el.duration;
  if (el.seekable.length > 0) {
    const end = el.seekable.end(el.seekable.length - 1);
    if (Number.isFinite(end) && end > 0) return end;
  }
  return null;
}

/**
 * A voice message (any sound attached) playing where it is: a play button, its loudness drawn along its length to
 * seek in, the time, a speed to play it at, and the volume all voice messages play at (`voiceSound`), each evened out. One plays at a time, and one that ends runs on to the next while they come one after another (`playAfter`). Under it, its transcript, each stretch pressed to play from there and
 * the one being said marked; or, where `onTranscript` can save one, Transcribe, which a recording made here does by
 * itself. `vaultId` is the vault of the entry holding it.
 */
export function VoiceMessage({ file, vaultId, onTranscript }: { file: FileInfo; vaultId?: string; onTranscript?: (words: Transcript) => void }) {
  const { photos } = useServices();
  const vault = useCardsSelect((v) => v.vaults.find((x) => x.id === vaultId));
  const toast = useToast();
  const { address, failed, unreadable } = useVideoAddress(file.id);
  const audio = useRef<HTMLAudioElement>(null);
  const pendingSeek = useRef<number | null>(null);
  const scrubbing = useRef(false);
  const [playing, setPlaying] = useState(false);
  const [time, setTime] = useState(0);
  const [length, setLength] = useState<number | null>(file.duration ?? null);
  const speed = useVoiceSpeed();
  const [broken, setBroken] = useState(false);
  const job = useSyncExternalStore(subscribe, () => jobs.get(file.id));
  // Its own menu, from a right-click on it: what's done with its transcript now and then. Under the transcript is no row of
  // buttons (since 2026-12-09): the entry's copy button copies it, and the player's button of lines hides it.
  const [menuAt, setMenuAt] = useState<{ x: number; y: number } | null>(null);
  const can = !!onTranscript && canChangeInTheOpen(vault);
  const latest = useRef(onTranscript);
  latest.current = onTranscript;

  // Reset per-file playback state whenever the rendered file changes (without interrupting active playback on duration updates).
  useEffect(() => {
    setPlaying(false);
    setTime(0);
    setLength(file.duration ?? null);
    setBroken(false);
    setMenuAt(null);
    pendingSeek.current = null;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [file.id]);

  // Sync updated metadata duration for the same file without resetting active playback.
  useEffect(() => {
    if (file.duration != null) setLength(file.duration);
  }, [file.id, file.duration]);

  // Recover from an earlier playback error once a fresh address loads.
  useEffect(() => {
    if (address) setBroken(false);
  }, [address]);

  // Keep this player's rate in sync with the shared voice playback speed.
  useEffect(() => {
    const el = audio.current;
    if (!el) return;
    el.defaultPlaybackRate = speed;
    el.playbackRate = speed;
  }, [speed, address]);

  // One recorded here is transcribed at once; one transcribed while no view could save it is saved now.
  useEffect(() => {
    if (!can || !vaultId) return;
    if (recordedHere.has(file.id) && !file.transcript) {
      const decoded = recordedHere.get(file.id) ?? null;
      recordedHere.delete(file.id);
      void transcribe(file.id, vaultId, photos, decoded);
    }
  }, [can, vaultId, file.id, file.transcript, photos]);
  useEffect(() => {
    if (!can || !latest.current) return;
    // Read again, not `job`: with the entry open in the journal too, the first view to get here saves it, alone.
    const cur = jobs.get(file.id);
    if (cur?.state !== 'done') return;
    setJob(file.id, null);
    latest.current(cur.words);
  }, [job, file.id, can]);

  useEffect(() => {
    const el = audio.current;
    return () => void (el && releaseSound(el));
  }, [address]);
  const root = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const me = root.current;
    if (!me) return;
    players.set(me, {
      play: () => {
        const el = audio.current;
        if (!el || broken) return false;
        start(el);
        return true;
      },
      pause: () => audio.current?.pause(),
    });
    return () => void players.delete(me);
  });
  useEffect(() => {
    const me = root.current;
    return () => letGo(me);
  }, []);

  const total = length ?? file.duration ?? 0;
  /** Starts it, pausing any other playing voice note first and flagging only genuine format errors. */
  const start = (el: HTMLAudioElement) => {
    for (const [r, p] of players) if (r !== root.current) p.pause();
    el.defaultPlaybackRate = speed;
    el.playbackRate = speed;
    readySound(el);
    void el.play().catch((err: { name?: string }) => {
      if (err?.name === 'NotSupportedError') {
        setBroken(true);
        letGo(root.current);
      }
    });
  };
  const play = (e?: MouseEvent) => {
    e?.stopPropagation();
    const el = audio.current;
    if (!el) return;
    if (el.paused) start(el);
    else el.pause();
  };
  const seek = (to: number, andPlay = false) => {
    const el = audio.current;
    if (!el || !Number.isFinite(to)) return;
    if (!total && !andPlay) return;
    const target = total > 0 ? Math.max(0, Math.min(total, to)) : Math.max(0, to);
    if (el.readyState === 0) {
      const shouldLoad = pendingSeek.current === null;
      pendingSeek.current = target;
      setTime(target);
      if (andPlay) start(el);
      else if (shouldLoad) el.load();
      return;
    }
    pendingSeek.current = null;
    el.currentTime = target;
    setTime(el.currentTime);
    if (andPlay && el.paused) start(el);
  };
  const seekFromPointer = (el: HTMLElement, clientX: number) => {
    const box = el.getBoundingClientRect();
    // Not laid out (a hidden page): no place to point at.
    if (box.width && total > 0) {
      const ratio = Math.max(0, Math.min(1, (clientX - box.left) / box.width));
      seek(ratio * total);
    }
  };
  const seekAt = (e: PointerEvent<HTMLElement>) => {
    e.stopPropagation();
    // Only the main button: a right-click opens the menu, and leaves where it's playing alone.
    if (e.button !== 0) return;
    scrubbing.current = true;
    e.currentTarget.setPointerCapture?.(e.pointerId);
    seekFromPointer(e.currentTarget, e.clientX);
  };
  const scrubMove = (e: PointerEvent<HTMLElement>) => {
    if (!scrubbing.current) return;
    e.stopPropagation();
    seekFromPointer(e.currentTarget, e.clientX);
  };
  const scrubEnd = (e: PointerEvent<HTMLElement>) => {
    if (!scrubbing.current) return;
    scrubbing.current = false;
    e.currentTarget.releasePointerCapture?.(e.pointerId);
  };
  const keys = (e: KeyboardEvent) => {
    const step = e.key === 'ArrowRight' ? 5 : e.key === 'ArrowLeft' ? -5 : 0;
    if (!step) return;
    e.preventDefault();
    e.stopPropagation();
    seek(time + step);
  };
  const faster = (e?: MouseEvent) => {
    e?.stopPropagation();
    const next = speed === 1 ? 1.5 : speed === 1.5 ? 2 : 1;
    setVoiceSpeed(next);
    if (audio.current) {
      audio.current.defaultPlaybackRate = next;
      audio.current.playbackRate = next;
    }
  };

  const bars = file.peaks?.length ? file.peaks : Array.from({ length: PEAK_BARS }, () => 30);
  const done = total ? time / total : 0;
  const cues = file.cues ?? [];
  const saying = playing || time > 0 ? cueAt(cues, time) : -1;
  const words = file.transcript ?? null;
  const folded = useHidden(file.id);
  // The bar over the page follows the one playing.
  useEffect(() => {
    const me = root.current;
    if (!me || owner !== me) return;
    setNow({ root: me, name: file.name.replace(/\.[^.]+$/, ''), saying: cues[saying]?.text ?? null, playing, time, total, speed, toggle: () => play(), seek: (to) => seek(to), faster: () => faster() });
  });

  const copyWords = () => void writeClipboard(words ?? '').then((ok) => toast(ok ? 'Copied the transcript.' : 'The transcript couldn’t be copied here.'));
  const again = can && words !== null && job?.state !== 'working';
  const openMenu = (e: MouseEvent) => {
    if (words === null) return;
    e.preventDefault();
    e.stopPropagation();
    // From the menu key, which gives no point, under its top left corner.
    const r = e.currentTarget.getBoundingClientRect();
    setMenuAt(e.clientX || e.clientY ? { x: e.clientX, y: e.clientY } : { x: r.left + 12, y: r.top + 12 });
  };

  return (
    <div ref={root} className="voice" data-voice-id={file.id} onClick={(e) => e.stopPropagation()} onContextMenu={openMenu}>
      <div className="voice__player">
        <button type="button" className="voice__play" aria-label={playing ? 'Pause' : `Play ${file.name}`} title={playing ? 'Pause' : 'Play'} disabled={!address || broken} onClick={play}>
          <Icon name={playing ? 'pause' : 'play'} size={18} />
        </button>
        <span
          className="voice__wave"
          role="slider"
          tabIndex={0}
          aria-label="Position"
          aria-valuemin={0}
          aria-valuemax={Math.round(total)}
          aria-valuenow={Math.round(time)}
          aria-valuetext={`${clipLength(time)} of ${clipLength(total)}`}
          onPointerDown={seekAt}
          onPointerMove={scrubMove}
          onPointerUp={scrubEnd}
          onPointerCancel={scrubEnd}
          onKeyDown={keys}
        >
          {bars.map((p, i) => (
            <span key={i} className={(i + 0.5) / bars.length <= done ? 'is-played' : undefined} style={{ height: `${Math.max(12, p)}%` }} />
          ))}
        </span>
        <span className="voice__time">{broken ? 'Can’t play here' : unreadable ? 'Can’t be opened' : failed ? 'Not available offline' : playing || time ? clipLength(time) : total ? clipLength(total) : '—'}</span>
        <button type="button" className="voice__speed" title="Playback speed" aria-label={`Playback speed ${speed}×`} onClick={faster}>
          {speed}×
        </button>
        <VolumeButton />
        {words !== null && (
          <button
            type="button"
            className={`voice__words${folded ? '' : ' is-active'}`}
            aria-pressed={!folded}
            aria-label={folded ? 'Show transcript' : 'Hide transcript'}
            title={folded ? 'Show transcript' : 'Hide transcript'}
            onClick={(e) => {
              e.stopPropagation();
              setHidden(file.id, !folded);
            }}
          >
            <Icon name="transcript" size={16} />
          </button>
        )}
        {address && (
          <audio
            ref={audio}
            src={address}
            // Its length is kept with it, so nothing is fetched (from Google Drive, for one from another device) until it plays.
            preload="none"
            onLoadedMetadata={(e) => {
              const el = e.currentTarget;
              el.defaultPlaybackRate = speed;
              el.playbackRate = speed;
              const dur = readDuration(el);
              if (dur !== null) setLength(dur);
              if (pendingSeek.current !== null) {
                const target = dur !== null ? Math.max(0, Math.min(dur, pendingSeek.current)) : Math.max(0, pendingSeek.current);
                pendingSeek.current = null;
                el.currentTime = target;
                setTime(el.currentTime);
              }
            }}
            onDurationChange={(e) => {
              const dur = readDuration(e.currentTarget);
              if (dur !== null) setLength(dur);
            }}
            onTimeUpdate={(e) => setTime(e.currentTarget.currentTime)}
            onPlay={() => {
              owner = root.current;
              setPlaying(true);
              for (const [r, p] of players) if (r !== root.current) p.pause();
            }}
            onPause={() => setPlaying(false)}
            onEnded={(e) => {
              const el = e.currentTarget;
              const dur = readDuration(el) ?? (Number.isFinite(el.currentTime) && el.currentTime > 0 ? el.currentTime : null);
              if (dur !== null && length === null) setLength(dur);
              setPlaying(false);
              setTime(0);
              // Back to the start, for one that ends short of the length it gives, which would play on from there.
              el.currentTime = 0;
              if (root.current && !playAfter(root.current)) letGo(root.current);
            }}
            onError={() => {
              setPlaying(false);
              setBroken(true);
              letGo(root.current);
            }}
          />
        )}
      </div>
      {words !== null ? (
        folded ? null : (
          <div className="voice__transcript">
            <p lang={file.language ?? undefined}>
              {words === '' ? (
                <span className="voice__quiet">No words were heard.</span>
              ) : cues.length ? (
                cues.map((cue, i) => (
                  <span key={i}>
                    <span
                      className={`voice__cue${i === saying ? ' is-saying' : ''}`}
                      role="button"
                      tabIndex={0}
                      title={`Play from ${clipLength(cue.start)}`}
                      onClick={() => seek(cue.start, true)}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter' || e.key === ' ') {
                          e.preventDefault();
                          seek(cue.start, true);
                        }
                      }}
                    >
                      {cue.text}
                    </span>{' '}
                  </span>
                ))
              ) : (
                words
              )}
            </p>
            {job?.state === 'working' && <span className="voice__status">Transcribing…</span>}
            {job?.state === 'failed' && <span className="voice__status">{job.message}</span>}
          </div>
        )
      ) : job?.state === 'working' ? (
        <p className="voice__status">Transcribing…</p>
      ) : job?.state === 'failed' ? (
        <p className="voice__status">
          {job.message}{' '}
          {can && (
            <button type="button" className="voice__retry" onClick={() => void transcribe(file.id, vaultId!, photos)}>
              Try again
            </button>
          )}
        </p>
      ) : can ? (
        <button type="button" className="voice__transcribe" onClick={() => void transcribe(file.id, vaultId!, photos)}>
          <Icon name="notes" size={14} /> Transcribe
        </button>
      ) : null}
      {menuAt &&
        createPortal(
          <Shield>
            <ContextMenu at={menuAt} label="Voice message" onClose={() => setMenuAt(null)}>
              <div className="style-menu__group">
                <Item icon="transcript" onClick={() => (setMenuAt(null), setHidden(file.id, !folded))}>
                  {folded ? 'Show transcript' : 'Hide transcript'}
                </Item>
                {words && (
                  <Item icon="copy" onClick={() => (setMenuAt(null), copyWords())}>
                    Copy transcript
                  </Item>
                )}
                {again && (
                  <Item icon="repeat" onClick={() => (setMenuAt(null), void transcribe(file.id, vaultId!, photos))}>
                    Transcribe again
                  </Item>
                )}
              </div>
            </ContextMenu>
          </Shield>,
          document.body,
        )}
    </div>
  );
}

/** A recording just made: the sound, when it started, and how long it ran by the clock, in seconds. */
export interface Recording {
  blob: Blob;
  startedAt: number;
  seconds: number;
}

/**
 * The volume all voice messages play at, as Telegram's desktop app has it: pointed at, a slider standing over it; pressed,
 * muted or back. On a touch screen, which can't point, a press shows the slider instead.
 */
function VolumeButton() {
  const { volume, muted } = useVoiceVolume();
  const [open, setOpen] = useState(false);
  const box = useRef<HTMLSpanElement>(null);
  const touch = useRef(false);
  const silent = muted || volume === 0;
  useEffect(() => {
    if (!open) return;
    const away = (e: Event) => box.current?.contains(e.target as Node) || setOpen(false);
    document.addEventListener('pointerdown', away, true);
    return () => document.removeEventListener('pointerdown', away, true);
  }, [open]);
  const shown = silent ? 0 : Math.round(volume * 100);
  // Above it, unless the title bar (or the window's top) is too near: below then.
  const [below, setBelow] = useState(false);
  const aim = () => {
    const top = box.current?.getBoundingClientRect().top ?? 0;
    const bar = document.querySelector('.page__head')?.getBoundingClientRect().bottom ?? 0;
    setBelow(top - Math.max(0, bar) < 136);
  };
  return (
    <span
      ref={box}
      className={`voice__volume${open ? ' is-open' : ''}${below ? ' is-below' : ''}`}
      onPointerDown={(e) => e.stopPropagation()}
      onPointerEnter={aim}
      onFocus={aim}
    >
      <button
        type="button"
        aria-label={silent ? 'Unmute voice messages' : 'Mute voice messages'}
        title={silent ? 'Unmute' : 'Mute'}
        onPointerDown={(e) => (touch.current = e.pointerType === 'touch')}
        onClick={(e) => {
          e.stopPropagation();
          if (touch.current) setOpen((o) => !o);
          else toggleVoiceMute();
          touch.current = false;
        }}
      >
        <Icon name={silent ? 'mute' : volume < 0.5 ? 'volumeLow' : 'volume'} size={16} />
      </button>
      <span className="voice__volume-pop">
        <input
          type="range"
          min={0}
          max={100}
          step={1}
          value={shown}
          aria-label="Voice message volume"
          aria-valuetext={`${shown}%`}
          onChange={(e) => setVoiceVolume(Number(e.target.value) / 100)}
        />
      </span>
    </span>
  );
}

/**
 * The voice message playing, in a bar along the foot of the title bar while it plays and while it's only paused, as
 * Telegram has one over a chat: play and pause between the previous and next voice message on show, its name (pressed, it's scrolled to) and what's being said, the time,
 * the speed and the volume, a line along its foot to seek in, and a close. It's always there, empty while nothing
 * plays, so the page under it is moved as it comes and goes, and what's on screen stays put.
 */
export function VoiceBar() {
  const current = useSyncExternalStore(
    (l) => (nowListeners.add(l), () => void nowListeners.delete(l)),
    () => now,
  );
  const bar = useRef<HTMLDivElement>(null);
  const scrubbing = useRef(false);
  const tall = useRef(0);
  // Where the page was before it came or went: once it's gone, the page is shorter, and at its foot already moved.
  const was = useRef(0);
  was.current = window.scrollY;
  const shown = !!current;
  useLayoutEffect(() => {
    if (shown) {
      tall.current = bar.current ? grows(bar.current) : 0;
      window.scrollTo(0, was.current + tall.current);
    } else if (tall.current) {
      window.scrollTo(0, was.current - tall.current);
      tall.current = 0;
    }
  }, [shown]);
  if (!current) return null;
  const { root, name, saying, playing, time, total, speed } = current;
  const seekFromPointer = (el: HTMLElement, clientX: number) => {
    const box = el.getBoundingClientRect();
    if (box.width && total > 0) {
      const ratio = Math.max(0, Math.min(1, (clientX - box.left) / box.width));
      current.seek(ratio * total);
    }
  };
  const seekAt = (e: PointerEvent<HTMLElement>) => {
    if (e.button !== 0) return;
    scrubbing.current = true;
    e.currentTarget.setPointerCapture?.(e.pointerId);
    seekFromPointer(e.currentTarget, e.clientX);
  };
  const scrubMove = (e: PointerEvent<HTMLElement>) => {
    if (!scrubbing.current) return;
    seekFromPointer(e.currentTarget, e.clientX);
  };
  const scrubEnd = (e: PointerEvent<HTMLElement>) => {
    if (!scrubbing.current) return;
    scrubbing.current = false;
    e.currentTarget.releasePointerCapture?.(e.pointerId);
  };
  const seekKeys = (e: KeyboardEvent) => {
    const step = e.key === 'ArrowRight' ? 5 : e.key === 'ArrowLeft' ? -5 : 0;
    if (!step) return;
    e.preventDefault();
    current.seek(time + step);
  };
  return (
    <div ref={bar} className="voice-bar" role="region" aria-label="Voice message playing">
      <span className="voice-bar__controls">
        <button type="button" className="voice-bar__skip" aria-label="Previous voice message" title="Previous voice message" disabled={!besides(root, false).length} onClick={() => skip(root, false)}>
          <Icon name="previous" size={16} />
        </button>
        <button type="button" className="voice-bar__play" aria-label={playing ? 'Pause' : 'Play'} title={playing ? 'Pause' : 'Play'} onClick={current.toggle}>
          <Icon name={playing ? 'pause' : 'play'} size={16} />
        </button>
        <button type="button" className="voice-bar__skip" aria-label="Next voice message" title="Next voice message" disabled={!besides(root, true).length} onClick={() => skip(root, true)}>
          <Icon name="next" size={16} />
        </button>
      </span>
      <button type="button" className="voice-bar__what" title="Show it" onClick={() => root.scrollIntoView({ block: 'center', behavior: 'smooth' })}>
        <strong>{name}</strong>
        {saying && <span>{saying}</span>}
      </button>
      <span className="voice-bar__time">
        {clipLength(time)}
        <span> / {clipLength(total)}</span>
      </span>
      <button type="button" className="voice__speed" title="Playback speed" aria-label={`Playback speed ${speed}×`} onClick={current.faster}>
        {speed}×
      </button>
      <VolumeButton />
      <button
        type="button"
        className="voice-bar__close"
        aria-label="Stop and close"
        title="Stop and close"
        onClick={() => {
          players.get(root)?.pause();
          letGo(root);
        }}
      >
        <Icon name="close" size={16} />
      </button>
      <span
        className="voice-bar__line"
        role="slider"
        tabIndex={0}
        aria-label="Position"
        aria-valuemin={0}
        aria-valuemax={Math.round(total)}
        aria-valuenow={Math.round(time)}
        aria-valuetext={`${clipLength(time)} of ${clipLength(total)}`}
        onPointerDown={seekAt}
        onPointerMove={scrubMove}
        onPointerUp={scrubEnd}
        onPointerCancel={scrubEnd}
        onKeyDown={seekKeys}
      >
        <span style={{ width: `${total ? Math.min(100, (time / total) * 100) : 0}%` }} />
      </span>
    </div>
  );
}

/** How much taller the voice bar makes what holds it: the title bar (a row, and the gap above it), or its own slot. */
function grows(bar: HTMLElement): number {
  const host = bar.parentElement;
  const slot = host?.classList.contains('voice-bar-slot') ? host : null;
  const box = slot ?? bar;
  const style = getComputedStyle(box);
  const gap = slot || !host ? 0 : parseFloat(getComputedStyle(host).rowGap) || 0;
  return box.offsetHeight + parseFloat(style.marginTop) + parseFloat(style.marginBottom) + gap;
}

/** What a browser records in, best first: Opus in WebM (Chrome, Firefox, Edge), else AAC in MP4 (Safari). */
const RECORD_TYPES = ['audio/webm;codecs=opus', 'audio/mp4', 'audio/ogg;codecs=opus', 'audio/webm'];
const LEVELS = 28;

/**
 * Recording a voice message from the microphone: `start` asks for it and starts, and `view` is the bar that shows
 * while recording, with the time, how loud it is now, Discard and Done. Only Discard throws it away: Done, stopping by
 * itself at `MAX_RECORDING_SECONDS`, or the microphone going (unplugged, or taken by the system) hands what was
 * recorded to `onRecorded`.
 */
export function useVoiceRecorder(onRecorded: (recording: Recording) => void) {
  const toast = useToast();
  const [shown, setShown] = useState<{ seconds: number; levels: number[]; paused: boolean; canPause: boolean } | null>(null);
  const live = useRef<{
    recorder: MediaRecorder;
    keep: boolean;
    paused: boolean;
    accumulatedMs: number;
    segmentStart: number;
    togglePause: () => void;
    cleanup: () => void;
    emitIfKept: () => void;
  } | null>(null);
  // Asking for the microphone, so a second press meanwhile doesn't start a second recording.
  const asking = useRef(false);
  const mounted = useRef(true);
  const latest = useRef(onRecorded);
  latest.current = onRecorded;

  /** Stops recording, keeping what was recorded or discarding & releasing mic/AudioContext synchronously. */
  const finish = (keep: boolean) => {
    const cur = live.current;
    if (!cur) return;
    cur.keep = keep;
    if (!keep) {
      cur.recorder.onstop = null;
      cur.recorder.onerror = null;
      try {
        if (cur.recorder.state !== 'inactive') cur.recorder.stop();
      } catch {
        // Ignore browser errors when tearing down a discarded recorder.
      }
      cur.cleanup();
      return;
    }
    try {
      if (cur.recorder.state !== 'inactive') {
        cur.recorder.stop();
        return;
      }
    } catch {
      // Fall through to synchronous cleanup + emit so tracks never leak.
    }
    cur.emitIfKept();
  };
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      finish(false);
    };
  }, []);

  const start = async () => {
    if (live.current || asking.current) return;
    if (!navigator.mediaDevices?.getUserMedia || typeof MediaRecorder === 'undefined') return toast('This browser can’t record sound.');
    let stream: MediaStream;
    asking.current = true;
    try {
      stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true } });
    } catch (err) {
      const name = (err as { name?: string }).name;
      return toast(name === 'NotAllowedError' || name === 'SecurityError' ? 'Allow the microphone for this site to record a voice message.' : 'No microphone was found to record with.');
    } finally {
      asking.current = false;
    }
    // Gone while the browser asked: nothing to record into.
    if (!mounted.current) return stream.getTracks().forEach((t) => t.stop());

    let tick: ReturnType<typeof setInterval> | null = null;
    let context: AudioContext | null = null;
    let cleaned = false;
    const onTrackEnded = () => finish(true);
    const tracks = stream.getTracks();

    const cleanup = () => {
      if (cleaned) return;
      cleaned = true;
      if (tick !== null) {
        clearInterval(tick);
        tick = null;
      }
      for (const t of tracks) {
        t.removeEventListener('ended', onTrackEnded);
        t.stop();
      }
      if (context) {
        const ctx = context;
        context = null;
        void ctx.close().catch(() => undefined);
      }
      live.current = null;
      if (mounted.current) setShown(null);
    };

    const type = RECORD_TYPES.find((t) => MediaRecorder.isTypeSupported(t));
    let recorder: MediaRecorder;
    try {
      recorder = new MediaRecorder(stream, type ? { mimeType: type } : undefined);
    } catch {
      cleanup();
      return toast('This browser can’t start recording sound.');
    }

    const canPause = typeof recorder.pause === 'function' && typeof recorder.resume === 'function';
    const chunks: Blob[] = [];
    const startedAt = Date.now();
    // How loud it is now, from the microphone itself.
    let analyser: AnalyserNode | null = null;
    try {
      context = new AudioContext();
      analyser = context.createAnalyser();
      analyser.fftSize = 1024;
      context.createMediaStreamSource(stream).connect(analyser);
      // Made after the microphone was asked for, so maybe no longer in the press that started it: a phone's browser
      // may hold it suspended, the levels flat, until it's resumed.
      void context.resume().catch(() => undefined);
    } catch {
      if (context) {
        void context.close().catch(() => undefined);
        context = null;
      }
      analyser = null;
    }
    const data = new Uint8Array(1024);
    let levels: number[] = Array.from({ length: LEVELS }, () => 0);

    const elapsedSeconds = () => {
      const cur = live.current;
      if (!cur) return (Date.now() - startedAt) / 1000;
      const ms = cur.accumulatedMs + (cur.paused ? 0 : Date.now() - cur.segmentStart);
      return ms / 1000;
    };

    const togglePause = () => {
      const cur = live.current;
      if (!cur || !canPause) return;
      try {
        if (!cur.paused && recorder.state === 'recording') {
          recorder.pause();
          cur.accumulatedMs += Date.now() - cur.segmentStart;
          cur.paused = true;
          setShown({ seconds: cur.accumulatedMs / 1000, levels, paused: true, canPause });
        } else if (cur.paused && recorder.state === 'paused') {
          recorder.resume();
          cur.segmentStart = Date.now();
          cur.paused = false;
          setShown({ seconds: cur.accumulatedMs / 1000, levels, paused: false, canPause });
        }
      } catch {
        // Keep current recorder state intact if browser refuses pause/resume.
      }
    };

    const emitIfKept = () => {
      const finalSeconds = elapsedSeconds();
      const was = live.current;
      cleanup();
      if (!was?.keep || !chunks.length) return;
      latest.current({ blob: new Blob(chunks, { type: recorder.mimeType || type || 'audio/webm' }), startedAt, seconds: finalSeconds });
    };

    for (const t of tracks) t.addEventListener('ended', onTrackEnded);
    tick = setInterval(() => {
      const cur = live.current;
      if (!cur || cur.paused) return;
      const seconds = elapsedSeconds();
      if (analyser) {
        analyser.getByteTimeDomainData(data);
        let sum = 0;
        for (const v of data) sum += ((v - 128) / 128) ** 2;
        levels = [...levels.slice(1), Math.min(100, Math.round(Math.sqrt(sum / data.length) * 400))];
      }
      setShown({ seconds, levels, paused: false, canPause });
      if (seconds >= MAX_RECORDING_SECONDS) {
        if (tick !== null) {
          clearInterval(tick);
          tick = null;
        }
        finish(true);
      }
    }, 100);
    recorder.ondataavailable = (e) => e.data.size && chunks.push(e.data);
    recorder.onstop = emitIfKept;
    recorder.onerror = () => {
      const keep = live.current?.keep;
      emitIfKept();
      if (keep && !chunks.length && mounted.current) toast('Recording stopped unexpectedly.');
    };
    live.current = { recorder, keep: true, paused: false, accumulatedMs: 0, segmentStart: startedAt, togglePause, cleanup, emitIfKept };
    setShown({ seconds: 0, levels, paused: false, canPause });
    try {
      recorder.start(1000);
    } catch {
      cleanup();
      toast('This browser can’t start recording sound.');
    }
  };

  const view = shown
    ? createPortal(
        <div className="voice-recorder" role="group" aria-label={shown.paused ? 'Voice message paused' : 'Recording a voice message'}>
          <span className={`voice-recorder__dot${shown.paused ? ' is-paused' : ''}`} aria-hidden="true" />
          <span className="voice-recorder__time" aria-live="off">
            {clipLength(Math.floor(shown.seconds))}
          </span>
          <span className="voice-recorder__levels" aria-hidden="true">
            {shown.levels.map((l, i) => (
              <span key={i} style={{ height: `${Math.max(8, l)}%` }} />
            ))}
          </span>
          {shown.canPause && (
            <button
              type="button"
              className="icon-btn"
              aria-label={shown.paused ? 'Resume recording' : 'Pause recording'}
              title={shown.paused ? 'Resume' : 'Pause'}
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => live.current?.togglePause()}
            >
              <Icon name={shown.paused ? 'play' : 'pause'} size={18} />
            </button>
          )}
          <button type="button" className="icon-btn" aria-label="Discard the recording" title="Discard" onMouseDown={(e) => e.preventDefault()} onClick={() => finish(false)}>
            <Icon name="trash" size={18} />
          </button>
          <button type="button" className="voice-recorder__done" title="Stop and add it" onMouseDown={(e) => e.preventDefault()} onClick={() => finish(true)}>
            <Icon name="stop" size={16} /> Done
          </button>
        </div>,
        document.body,
      )
    : null;
  return { start: () => void start(), recording: !!shown, view };
}
