import { describe, expect, it } from 'vitest';
import { ASK_AT_ONCE, fileKey, nextFiles, WANTED_FOR } from './fileOrder';
import type { ComingFiles } from './telegramLive';

const chat = (ids: number[]) => ({ peer: 1, name: 'x', vault: 'v', ids });

describe('which photos and files come next', () => {
  const coming: ComingFiles = { a: chat([900, 800, 120, 110, 100]), b: chat([500, 400]) };

  it('brings those on screen first, nearest the middle first, skipping ones already in', () => {
    expect(nextFiles(coming, { chat: 'a', ids: [110, 115, 100, 120], at: 0 }, 1000)).toEqual({ chat: 'a', ids: [110, 100, 120], onScreen: true });
  });

  it('else the newest, of the chat with the newest still to come', () => {
    expect(nextFiles(coming, null, 0)).toEqual({ chat: 'a', ids: [900, 800, 120, 110, 100], onScreen: false });
    expect(nextFiles(coming, { chat: 'b', ids: [450], at: 0 }, 1000)?.chat).toBe('a');
  });

  it('forgets what was on screen after a while', () => {
    expect(nextFiles(coming, { chat: 'b', ids: [400], at: 0 }, WANTED_FOR - 1)?.ids).toEqual([400]);
    expect(nextFiles(coming, { chat: 'b', ids: [400], at: 0 }, WANTED_FOR)?.chat).toBe('a');
  });

  it('leaves out those being downloaded', () => {
    const busy = new Set([fileKey('a', 110), fileKey('a', 900), fileKey('a', 800), fileKey('a', 120), fileKey('a', 100)]);
    expect(nextFiles(coming, { chat: 'a', ids: [110, 100], at: 0 }, 1000, busy)).toEqual({ chat: 'b', ids: [500, 400], onScreen: false });
    expect(nextFiles(coming, { chat: 'a', ids: [110, 100, 120], at: 0 }, 1000, new Set([fileKey('a', 110)]))?.ids).toEqual([100, 120]);
  });

  it('a few at a time, and nothing when none are left', () => {
    const many = { a: chat(Array.from({ length: 30 }, (_, i) => 100 - i)) };
    expect(nextFiles(many, null, 0)?.ids).toHaveLength(ASK_AT_ONCE);
    expect(nextFiles({}, null, 0)).toBeNull();
    expect(nextFiles({ a: chat([]) }, null, 0)).toBeNull();
  });
});
