import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { BEFORE_LOCK_EVENT } from '../domain/locks';
import {
  flushFeedSignals,
  markFeedCardEngaged,
  queueFeedSignal,
  resetFeedSignalsSession,
  setFeedSignalsAccount,
  settleFeedSignals,
  startFeedPassRound,
} from './useFeedSignals';

vi.mock('../sync/http', () => ({
  sendFeedFeedbackBatch: vi.fn(async () => ({ profile: null, processed: 1 })),
}));

import { sendFeedFeedbackBatch } from '../sync/http';

describe('useFeedSignals expand_summary & anti-skip behavior', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    setFeedSignalsAccount('acct-1');
    resetFeedSignalsSession();
  });

  afterEach(() => {
    vi.useRealTimers();
    setFeedSignalsAccount(null);
  });

  it('deduplicates expand_summary across flushes and suppresses subsequent skip signals', async () => {
    queueFeedSignal('card-1', 'expand_summary');
    queueFeedSignal('card-1', 'expand_summary');
    queueFeedSignal('card-1', 'skip');

    await flushFeedSignals();
    expect(sendFeedFeedbackBatch).toHaveBeenCalledTimes(1);
    expect(sendFeedFeedbackBatch).toHaveBeenCalledWith([{ cardId: 'card-1', signal: 'expand_summary' }], {}, 'acct-1');

    // Re-expanding the same card after flush stays deduplicated for the session.
    queueFeedSignal('card-1', 'expand_summary');
    await flushFeedSignals();
    expect(sendFeedFeedbackBatch).toHaveBeenCalledTimes(1);
  });

  it('drops an unsent queued skip when the user scrolls back and expands the summary or marks engaged', async () => {
    vi.useFakeTimers();
    queueFeedSignal('card-2', 'skip');
    queueFeedSignal('card-2', 'expand_summary');

    await flushFeedSignals();
    expect(sendFeedFeedbackBatch).toHaveBeenCalledTimes(1);
    expect(sendFeedFeedbackBatch).toHaveBeenCalledWith([{ cardId: 'card-2', signal: 'expand_summary' }], {}, 'acct-1');

    // Direct engagement (e.g. Like/Save/Open) also strips an unsent queued skip and cancels the idle timer.
    queueFeedSignal('card-2b', 'skip');
    markFeedCardEngaged('card-2b');
    await vi.advanceTimersByTimeAsync(5_000);
    expect(sendFeedFeedbackBatch).toHaveBeenCalledTimes(1);
  });

  it('allows open after expand_summary so expanding never suppresses full-post opens', async () => {
    queueFeedSignal('card-4', 'expand_summary');
    queueFeedSignal('card-4', 'open');

    await flushFeedSignals();
    expect(sendFeedFeedbackBatch).toHaveBeenCalledTimes(1);
    expect(sendFeedFeedbackBatch).toHaveBeenCalledWith(
      [
        { cardId: 'card-4', signal: 'expand_summary' },
        { cardId: 'card-4', signal: 'open' },
      ],
      {},
      'acct-1',
    );
  });

  it('resets queued signals cleanly on account switch', async () => {
    queueFeedSignal('card-3', 'expand_summary');
    setFeedSignalsAccount('acct-2');

    await flushFeedSignals();
    expect(sendFeedFeedbackBatch).not.toHaveBeenCalled();

    queueFeedSignal('card-3', 'expand_summary');
    await flushFeedSignals();
    expect(sendFeedFeedbackBatch).toHaveBeenCalledTimes(1);
    expect(sendFeedFeedbackBatch).toHaveBeenCalledWith([{ cardId: 'card-3', signal: 'expand_summary' }], {}, 'acct-2');
  });

  it('ignores local account and purges queued signals & timers immediately on BEFORE_LOCK_EVENT', async () => {
    vi.useFakeTimers();
    setFeedSignalsAccount('local');
    queueFeedSignal('card-local', 'expand_summary');
    await flushFeedSignals();
    expect(sendFeedFeedbackBatch).not.toHaveBeenCalled();

    // Switch to a real account, queue a signal, and lock vaults before the debounce timer fires.
    setFeedSignalsAccount('acct-1');
    queueFeedSignal('card-priv', 'expand_summary');
    // Simulate lock via resetFeedSignalsSession / BEFORE_LOCK_EVENT.
    if (typeof window !== 'undefined' && typeof window.dispatchEvent === 'function') {
      window.dispatchEvent(new Event(BEFORE_LOCK_EVENT));
    } else {
      resetFeedSignalsSession();
    }
    await vi.advanceTimersByTimeAsync(5_000);
    expect(sendFeedFeedbackBatch).not.toHaveBeenCalled();
  });

  it('counts scrolling past a post once until the feed is refreshed, and never once it was opened', async () => {
    expect(queueFeedSignal('card-1', 'skip')).toBe(true);
    expect(queueFeedSignal('card-1', 'skip')).toBe(false);
    await flushFeedSignals();
    startFeedPassRound(['card-1']);
    expect(queueFeedSignal('card-1', 'skip')).toBe(true);
    queueFeedSignal('card-1', 'open');
    startFeedPassRound(['card-1']);
    expect(queueFeedSignal('card-1', 'skip')).toBe(false);
    // Refreshing one space leaves the others' posts counted.
    expect(queueFeedSignal('card-2', 'skip')).toBe(true);
    startFeedPassRound(['card-1']);
    expect(queueFeedSignal('card-2', 'skip')).toBe(false);
    // A refresh lets a post be passed again, not opened again.
    expect(queueFeedSignal('card-1', 'open')).toBe(false);
  });

  it('waits before a refresh for all that is queued and on its way', async () => {
    let answerFirst = () => {};
    vi.mocked(sendFeedFeedbackBatch).mockImplementationOnce(
      () => new Promise((resolve) => (answerFirst = () => resolve({ profile: null, processed: 20 } as never))),
    );
    for (let i = 0; i < 50; i++) queueFeedSignal(`card-${i}`, 'skip');
    let settled = false;
    const settling = settleFeedSignals().then(() => (settled = true));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(settled).toBe(false);
    answerFirst();
    await settling;
    const sent = vi.mocked(sendFeedFeedbackBatch).mock.calls.flatMap(([batch]) => batch);
    expect(new Set(sent.map((e) => e.cardId)).size).toBe(50);
  });

  it('does not hang when signed-in state was reset while a batch was on its way', async () => {
    vi.mocked(sendFeedFeedbackBatch).mockImplementationOnce(() => new Promise(() => {}));
    queueFeedSignal('card-1', 'skip');
    void flushFeedSignals();
    resetFeedSignalsSession();
    for (const id of ['card-2', 'card-3']) {
      queueFeedSignal(id, 'skip');
      void flushFeedSignals();
    }
    await settleFeedSignals();
    const sent = vi.mocked(sendFeedFeedbackBatch).mock.calls.flatMap(([batch]) => batch.map((e) => e.cardId));
    expect(sent).toEqual(['card-1', 'card-2', 'card-3']);
  });

  it('gives up waiting after two seconds, so a refresh is never stuck', async () => {
    vi.useFakeTimers();
    vi.mocked(sendFeedFeedbackBatch).mockImplementationOnce(() => new Promise(() => {}));
    queueFeedSignal('card-1', 'skip');
    let settled = false;
    void settleFeedSignals().then(() => (settled = true));
    await vi.advanceTimersByTimeAsync(1_900);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(200);
    expect(settled).toBe(true);
  });
});
