/**
 * Lightweight Discord-style audio cues synthesized via Web Audio API (zero audio file assets).
 * Safe in headless browsers and SSR — silently no-ops if Web Audio is unavailable or blocked.
 */

export type CallSoundCue =
  | 'join'
  | 'leave'
  | 'peerJoin'
  | 'peerLeave'
  | 'mute'
  | 'unmute'
  | 'deafen'
  | 'undeafen';

let sharedCtx: AudioContext | null = null;

function getAudioContext(): AudioContext | null {
  if (typeof window === 'undefined') return null;
  if (sharedCtx && sharedCtx.state !== 'closed') return sharedCtx;
  const AudioCtx =
    window.AudioContext ?? (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
  if (!AudioCtx) return null;
  try {
    sharedCtx = new AudioCtx();
    return sharedCtx;
  } catch {
    return null;
  }
}

interface ToneStep {
  freq: number;
  offset: number;
  duration: number;
  gain?: number;
  type?: OscillatorType;
}

const CUE_PATTERNS: Record<CallSoundCue, ToneStep[]> = {
  join: [
    { freq: 440, offset: 0, duration: 0.09, gain: 0.045 },
    { freq: 587.33, offset: 0.075, duration: 0.13, gain: 0.05 },
  ],
  leave: [
    { freq: 440, offset: 0, duration: 0.08, gain: 0.045 },
    { freq: 311.13, offset: 0.07, duration: 0.13, gain: 0.04 },
  ],
  peerJoin: [
    { freq: 523.25, offset: 0, duration: 0.07, gain: 0.035 },
    { freq: 659.25, offset: 0.06, duration: 0.11, gain: 0.04 },
  ],
  peerLeave: [
    { freq: 493.88, offset: 0, duration: 0.07, gain: 0.035 },
    { freq: 369.99, offset: 0.06, duration: 0.1, gain: 0.035 },
  ],
  mute: [{ freq: 310, offset: 0, duration: 0.075, gain: 0.04, type: 'triangle' }],
  unmute: [{ freq: 520, offset: 0, duration: 0.075, gain: 0.04, type: 'triangle' }],
  deafen: [
    { freq: 392, offset: 0, duration: 0.065, gain: 0.04, type: 'triangle' },
    { freq: 261.63, offset: 0.055, duration: 0.09, gain: 0.04, type: 'triangle' },
  ],
  undeafen: [
    { freq: 392, offset: 0, duration: 0.065, gain: 0.04, type: 'triangle' },
    { freq: 587.33, offset: 0.055, duration: 0.09, gain: 0.04, type: 'triangle' },
  ],
};

export function playCallCue(cue: CallSoundCue): void {
  const ctx = getAudioContext();
  if (!ctx) return;
  try {
    if (ctx.state === 'suspended') void ctx.resume().catch(() => undefined);
    const base = ctx.currentTime;
    for (const step of CUE_PATTERNS[cue]) {
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = step.type ?? 'sine';
      osc.frequency.setValueAtTime(step.freq, base + step.offset);
      const peak = step.gain ?? 0.04;
      gain.gain.setValueAtTime(0.0001, base + step.offset);
      gain.gain.exponentialRampToValueAtTime(peak, base + step.offset + 0.015);
      gain.gain.exponentialRampToValueAtTime(0.0001, base + step.offset + step.duration);
      osc.connect(gain);
      gain.connect(ctx.destination);
      osc.start(base + step.offset);
      osc.stop(base + step.offset + step.duration + 0.02);
    }
  } catch {
    // Autoplay blocked or audio graph unavailable.
  }
}
