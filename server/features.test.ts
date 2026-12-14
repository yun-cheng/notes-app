import { describe, expect, it } from 'vitest';
import type { UserFeaturesState } from '../src/domain/features';
import type { SessionInfo } from '../src/sync/protocol';
import { setup } from './testHarness';

describe('feature flags API (/api/me/features & /api/admin/features)', () => {
  it('returns default resolved features on /api/me and lets users persist overrides & goals', async () => {
    const t = setup({ owner: 'ann@example.com' });
    const ben = await t.signIn('ben');

    const me = (await (await t.call('/api/me', {}, ben.cookie)).json()) as SessionInfo;
    expect(me.features?.resolved.boards).toBe(true);
    expect(me.features?.resolved.planning).toBe(true);
    expect(me.features?.resolved.meetings).toBe(true);

    // User picks Simple mode (turns off specialized tools) — non-user keys like 'calls' are ignored.
    const put = await t.call(
      '/api/me/features',
      {
        method: 'PUT',
        body: JSON.stringify({
          goals: ['simple'],
          overrides: { boards: false, planning: false, meetings: false, templates: false, private_spaces: false, calls: false },
        }),
      },
      ben.cookie,
    );
    expect(put.status).toBe(200);
    const updated = (await put.json()) as UserFeaturesState;
    expect(updated.goals).toEqual(['simple']);
    expect(updated.resolved.boards).toBe(false);
    expect(updated.resolved.planning).toBe(false);
    expect(updated.resolved.meetings).toBe(false);
    expect(updated.resolved.templates).toBe(false);
    expect(updated.resolved.private_spaces).toBe(false);
    // Global dev-only key cannot be turned off by a regular user override.
    expect(updated.resolved.calls).toBe(true);

    // Persisted across subsequent /api/me fetches.
    const me2 = (await (await t.call('/api/me', {}, ben.cookie)).json()) as SessionInfo;
    expect(me2.features?.resolved.boards).toBe(false);
    expect(me2.features?.goals).toEqual(['simple']);
  });

  it('gates /api/admin/features to owners and applies owner-only & kill-switch modes immediately', async () => {
    const t = setup({ owner: 'ann@example.com' });
    const ann = await t.signIn('ann');
    const ben = await t.signIn('ben');

    expect((await t.call('/api/admin/features', {}, ben.cookie)).status).toBe(403);
    expect((await t.call('/api/admin/features/boards', { method: 'PUT', body: JSON.stringify({ mode: 'off' }) }, ben.cookie)).status).toBe(403);

    // Owner sets boards -> owner-only and calls -> off.
    const r1 = await t.call('/api/admin/features/boards', { method: 'PUT', body: JSON.stringify({ mode: 'owner' }) }, ann.cookie);
    expect(r1.status).toBe(200);
    const r2 = await t.call('/api/admin/features/calls', { method: 'PUT', body: JSON.stringify({ mode: 'off' }) }, ann.cookie);
    expect(r2.status).toBe(200);

    // Invalid key or mode rejected with 400.
    expect((await t.call('/api/admin/features/nope', { method: 'PUT', body: JSON.stringify({ mode: 'off' }) }, ann.cookie)).status).toBe(400);
    expect((await t.call('/api/admin/features/boards', { method: 'PUT', body: JSON.stringify({ mode: 'bad' }) }, ann.cookie)).status).toBe(400);

    const annState = (await (await t.call('/api/me/features', {}, ann.cookie)).json()) as UserFeaturesState;
    const benState = (await (await t.call('/api/me/features', {}, ben.cookie)).json()) as UserFeaturesState;

    // Owner sees boards, regular user does not.
    expect(annState.resolved.boards).toBe(true);
    expect(annState.serverAllowed.boards).toBe(true);
    expect(benState.resolved.boards).toBe(false);
    expect(benState.serverAllowed.boards).toBe(false);

    // Global calls kill switch disables both calls and meetings for everyone.
    expect(annState.resolved.calls).toBe(false);
    expect(annState.resolved.meetings).toBe(false);
    expect(annState.serverAllowed.meetings).toBe(false);
    expect(benState.resolved.calls).toBe(false);
    expect(benState.resolved.meetings).toBe(false);
    expect(benState.serverAllowed.meetings).toBe(false);
  });
});
