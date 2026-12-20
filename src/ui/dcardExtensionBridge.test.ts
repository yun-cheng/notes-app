import { beforeEach, describe, expect, it } from 'vitest';
import {
  clearDcardPostAutoSynced,
  clearDcardVerificationNeeded,
  dismissDcardVerificationAlert,
  getDcardVerificationAlert,
  markDcardPostAutoSynced,
  reportDcardVerificationNeeded,
  shouldAutoSyncDcardPost,
} from './dcardExtensionBridge';

describe('dcardExtensionBridge verification store & post sync cooldown', () => {
  beforeEach(() => {
    clearDcardVerificationNeeded();
    clearDcardPostAutoSynced('v1:card-1');
  });

  it('tracks verification alerts per vault, sanitizes verify URLs, and supports dismiss + fresh re-trigger', () => {
    reportDcardVerificationNeeded('v1', {
      message: 'Verify Dcard in browser',
      url: 'https://evil.example.com/phish',
    });

    const alert = getDcardVerificationAlert('v1');
    expect(alert).not.toBeNull();
    expect(alert?.url).toBe('https://www.dcard.tw/f');
    expect(alert?.dismissed).toBe(false);
    // Scoped strictly to v1 (not leaking to another vault v2).
    expect(getDcardVerificationAlert('v2')).toBeNull();

    // Valid Dcard post URL is canonicalized and preserved.
    reportDcardVerificationNeeded('v1', {
      url: 'https://www.dcard.tw/f/tech_job/p/256789101?utm_source=x',
    });
    expect(getDcardVerificationAlert('v1')?.url).toBe('https://www.dcard.tw/f/tech_job/p/256789101');

    // Dismiss hides banner, keepDismissed keeps it dismissed on background PING, fresh failure re-opens it.
    dismissDcardVerificationAlert('v1');
    expect(getDcardVerificationAlert('v1')?.dismissed).toBe(true);
    reportDcardVerificationNeeded('v1', { keepDismissed: true });
    expect(getDcardVerificationAlert('v1')?.dismissed).toBe(true);
    reportDcardVerificationNeeded('v1', { message: 'Fresh failure' });
    expect(getDcardVerificationAlert('v1')?.dismissed).toBe(false);

    clearDcardVerificationNeeded('v1');
    expect(getDcardVerificationAlert('v1')).toBeNull();
  });

  it('clears BOTH vault-scoped and wildcard alerts without short-circuiting', () => {
    reportDcardVerificationNeeded(undefined, { message: 'Global Dcard verify' });
    reportDcardVerificationNeeded('v1', { message: 'Space v1 verify' });
    expect(getDcardVerificationAlert('v1')?.message).toBe('Space v1 verify');

    // Clearing v1 must also clear '*' so v1 does not immediately fall back to a stale wildcard banner.
    clearDcardVerificationNeeded('v1');
    expect(getDcardVerificationAlert('v1')).toBeNull();
    expect(getDcardVerificationAlert(undefined)).toBeNull();
  });

  it('allows clearing post auto-sync cooldown after a verification failure so re-open retries immediately', () => {
    const key = 'v1:card-1';
    expect(shouldAutoSyncDcardPost(key, 1000)).toBe(true);
    markDcardPostAutoSynced(key, 1000);
    expect(shouldAutoSyncDcardPost(key, 2000)).toBe(false);
    clearDcardPostAutoSynced(key);
    expect(shouldAutoSyncDcardPost(key, 2000)).toBe(true);
  });
});
