import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { BEFORE_LOCK_EVENT } from '../domain/locks';
import {
  flushFeedSignals,
  markFeedCardEngaged,
  queueFeedSignal,
  resetFeedSignalsSession,
  setFeedSignalsAccount,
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
});
