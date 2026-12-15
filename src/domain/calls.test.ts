import { describe, expect, it } from 'vitest';
import {
  callCardId,
  canShowVoiceRoom,
  callPresentation,
  deriveCallSafetyEmojis,
  extractSdpFingerprint,
  formatCallDuration,
  formatCallTimer,
  normalizeCallInfo,
} from './calls';

describe('calls domain helpers', () => {
  it('normalizes valid CallInfo payloads and rejects malformed ones', () => {
    expect(normalizeCallInfo(null)).toBeNull();
    expect(normalizeCallInfo({ outcome: 'unknown' })).toBeNull();
    expect(
      normalizeCallInfo({
        kind: 'video',
        group: true,
        outcome: 'answered',
        duration: 125.4,
        callId: 'abc',
        participants: ['Ann', ' ', 'Sam'],
      }),
    ).toEqual({
      kind: 'video',
      group: true,
      outcome: 'answered',
      duration: 125,
      callId: 'abc',
      participants: ['Ann', 'Sam'],
    });
    expect(callCardId('xyz')).toBe('call-xyz');
  });

  it('formats durations, timers, and viewer-relative call presentations', () => {
    expect(formatCallDuration(42)).toBe('42 s');
    expect(formatCallDuration(195)).toBe('3 min 15 s');
    expect(formatCallDuration(3660)).toBe('1 h 1 min');
    expect(formatCallTimer(42)).toBe('00:42');
    expect(formatCallTimer(3665)).toBe('1:01:05');

    expect(callPresentation({ kind: 'voice', outcome: 'missed' }, false)).toEqual({
      title: 'Missed voice call',
      subtitle: 'Tap to call back',
      missed: true,
    });
    expect(callPresentation({ kind: 'video', outcome: 'answered', duration: 90 }, true)).toEqual({
      title: 'Outgoing video call',
      subtitle: '1 min 30 s',
      missed: false,
    });
    expect(callPresentation({ kind: 'video', group: true, outcome: 'answered', duration: 600, participants: ['Ann', 'Sam', 'Bo'] }, false)).toEqual({
      title: 'Group video call',
      subtitle: '10 min · 3 people',
      missed: false,
    });
  });

  it('derives order-independent 4-emoji DTLS safety codes and extracts SDP fingerprints', async () => {
    const fp1 = 'sha-256 AA:BB:CC:11';
    const fp2 = 'sha-256 DD:EE:FF:22';
    const a = await deriveCallSafetyEmojis(fp1, fp2);
    const b = await deriveCallSafetyEmojis(fp2, fp1);
    expect(a).toHaveLength(4);
    expect(a).toEqual(b);

    const sdp = 'v=0\r\na=fingerprint:sha-256 12:34:56:78\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\n';
    expect(extractSdpFingerprint(sdp)).toBe('sha-256 12:34:56:78');
    expect(extractSdpFingerprint('v=0\r\n')).toBeNull();
  });
});

describe('canShowVoiceRoom', () => {
  const base = { shared: false, meetingsOn: false, hasActiveRoom: false, inThisRoom: false };

  it('hides drop-in voice rooms in solo spaces when no room is active', () => {
    expect(canShowVoiceRoom({ ...base, meetingsOn: true })).toBe(false);
    expect(canShowVoiceRoom(base)).toBe(false);
  });

  it('shows drop-in voice rooms in shared spaces only when Meetings is enabled', () => {
    expect(canShowVoiceRoom({ ...base, shared: true, meetingsOn: true })).toBe(true);
    expect(canShowVoiceRoom({ ...base, shared: true })).toBe(false);
  });

  it('keeps an active or joined voice room reachable regardless of space type or feature flag', () => {
    expect(canShowVoiceRoom({ ...base, hasActiveRoom: true })).toBe(true);
    expect(canShowVoiceRoom({ ...base, inThisRoom: true })).toBe(true);
  });
});
