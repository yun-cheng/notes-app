import { afterEach, describe, expect, it, vi } from 'vitest';
import { CallHttpError } from './api';
import { CallCaptionsEngine } from './captions';

function makeAudioStream(id: string): MediaStream {
  const track = { id, kind: 'audio', enabled: true, readyState: 'live' } as MediaStreamTrack;
  return {
    getAudioTracks: () => [track],
    getTracks: () => [track],
  } as unknown as MediaStream;
}

describe('CallCaptionsEngine hardening', () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('never creates an AudioContext or calls server transcription in private/E2EE calls', () => {
    const audioCtxSpy = vi.fn();
    vi.stubGlobal('window', { AudioContext: audioCtxSpy });
    const transcribeChunk = vi.fn(async () => ({ text: 'secret', language: 'en' }));

    const engine = new CallCaptionsEngine({
      myPeerId: 'p-1',
      myName: 'Alice',
      canUseServerTranscribe: () => false,
      transcribeChunk,
      sendCaption: vi.fn(async () => undefined),
      onChange: vi.fn(),
    });
    engine.updateStreams(makeAudioStream('mic-1'), new Map([['p-2', { speaker: 'Bob', stream: makeAudioStream('rem-1') }]]));
    engine.setMuted(false);
    engine.setEnabled(true);

    expect(audioCtxSpy).not.toHaveBeenCalled();
    expect(transcribeChunk).not.toHaveBeenCalled();
    engine.destroy();
  });

  it('closes AudioContext if setup throws inside StreamChunkTranscriber.start()', () => {
    const closeSpy = vi.fn(async () => undefined);
    class FailingAudioContext {
      sampleRate = 16000;
      state = 'running';
      createMediaStreamSource() {
        throw new Error('audio graph failed');
      }
      close = closeSpy;
    }
    vi.stubGlobal('window', { AudioContext: FailingAudioContext });

    const engine = new CallCaptionsEngine({
      myPeerId: 'p-1',
      myName: 'Alice',
      transcribeChunk: vi.fn(async () => ({ text: '', language: '' })),
      sendCaption: vi.fn(async () => undefined),
      onChange: vi.fn(),
    });
    engine.updateStreams(makeAudioStream('mic-1'), new Map());
    engine.setMuted(false);
    engine.setEnabled(true);

    expect(closeSpy).toHaveBeenCalledTimes(1);
    engine.destroy();
  });

  it('stops stale local capture when localStream changes while muted and restarts cleanly on unmute', () => {
    const closeSpies: ReturnType<typeof vi.fn>[] = [];
    class FakeAudioContext {
      sampleRate = 16000;
      state = 'running';
      destination = {};
      close = vi.fn(async () => undefined);
      constructor() {
        closeSpies.push(this.close);
      }
      createMediaStreamSource() {
        return { connect: vi.fn(), disconnect: vi.fn() };
      }
      createScriptProcessor() {
        return { connect: vi.fn(), disconnect: vi.fn(), onaudioprocess: null };
      }
      createGain() {
        return { gain: { value: 0 }, connect: vi.fn(), disconnect: vi.fn() };
      }
    }
    vi.stubGlobal('window', { AudioContext: FakeAudioContext });

    const engine = new CallCaptionsEngine({
      myPeerId: 'p-1',
      myName: 'Alice',
      transcribeChunk: vi.fn(async () => ({ text: '', language: '' })),
      sendCaption: vi.fn(async () => undefined),
      onChange: vi.fn(),
    });
    const s1 = makeAudioStream('mic-1');
    const s2 = makeAudioStream('mic-2');

    engine.updateStreams(s1, new Map());
    engine.setMuted(false);
    engine.setEnabled(true);
    expect(closeSpies).toHaveLength(1);

    // Mute and switch microphone stream -> old AudioContext must be torn down immediately.
    engine.setMuted(true);
    engine.updateStreams(s2, new Map());
    expect(closeSpies[0]).toHaveBeenCalledTimes(1);

    // Unmuting must start a fresh capture on the new stream.
    engine.setMuted(false);
    expect(closeSpies).toHaveLength(2);
    engine.destroy();
  });

  it('pauses batch transcription on terminal HTTP 403/429 errors and resets on setEnabled(false)', async () => {
    vi.useFakeTimers();
    let processor: { onaudioprocess: ((ev: { inputBuffer: { getChannelData: () => Float32Array } }) => void) | null } | null = null;
    class FakeAudioContext {
      sampleRate = 16000;
      state = 'running';
      destination = {};
      close = vi.fn(async () => undefined);
      createMediaStreamSource() {
        return { connect: vi.fn(), disconnect: vi.fn() };
      }
      createScriptProcessor() {
        processor = { onaudioprocess: null };
        return Object.assign(processor, { connect: vi.fn(), disconnect: vi.fn() });
      }
      createGain() {
        return { gain: { value: 0 }, connect: vi.fn(), disconnect: vi.fn() };
      }
    }
    vi.stubGlobal('window', { AudioContext: FakeAudioContext });

    const transcribeChunk = vi.fn<() => Promise<{ text: string; language: string }>>(async () => {
      throw new CallHttpError(429, 'quota exceeded');
    });
    const onNotice = vi.fn();
    const engine = new CallCaptionsEngine({
      myPeerId: 'p-1',
      myName: 'Alice',
      transcribeChunk,
      sendCaption: vi.fn(async () => undefined),
      onChange: vi.fn(),
      onNotice,
    });
    engine.updateStreams(makeAudioStream('mic-1'), new Map());
    engine.setMuted(false);
    engine.setEnabled(true);

    // Feed loud PCM then silence after 1.5s to flush one WAV chunk.
    const loud = new Float32Array(16000).fill(0.2);
    processor!.onaudioprocess!({ inputBuffer: { getChannelData: () => loud } });
    vi.advanceTimersByTime(1500);
    const quiet = new Float32Array(4096).fill(0);
    processor!.onaudioprocess!({ inputBuffer: { getChannelData: () => quiet } });
    await vi.advanceTimersByTimeAsync(10);

    expect(transcribeChunk).toHaveBeenCalledTimes(1);
    expect(onNotice).toHaveBeenCalledWith('quota exceeded');
    // Terminal error tore down the batch transcriber & audio tap immediately.
    expect(processor!.onaudioprocess).toBeNull();

    // Disabling & re-enabling resets terminal pause so a fresh attempt works.
    transcribeChunk.mockResolvedValueOnce({ text: 'back online', language: 'en' });
    engine.setEnabled(false);
    engine.setEnabled(true);
    expect(processor!.onaudioprocess).toBeTypeOf('function');
    processor!.onaudioprocess!({ inputBuffer: { getChannelData: () => loud } });
    vi.advanceTimersByTime(1500);
    processor!.onaudioprocess!({ inputBuffer: { getChannelData: () => quiet } });
    await vi.advanceTimersByTimeAsync(10);
    expect(transcribeChunk).toHaveBeenCalledTimes(2);
    engine.destroy();
  });
});
