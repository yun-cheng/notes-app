import { describe, expect, it } from 'vitest';
import { INTEGRATION_LEASE_TTL_MS, type SyncedIntegrationLink } from './integrationSync';
import type { TelegramLeaseResponse } from './telegramSync';
import { setup } from './testHarness';

describe('server generalized integration sync coordinator', () => {
  it('enforces desktop-first priority lease per provider with immediate release and TTL failover', async () => {
    const t = setup();
    const ann = await t.signIn('ann');

    // Mobile takes Notion lease when alone.
    const m1 = (await (
      await t.call('/api/integrations/notion/lease', { method: 'POST', body: JSON.stringify({ deviceId: 'ios-1234', platform: 'mobile_app' }) }, ann.cookie)
    ).json()) as TelegramLeaseResponse;
    expect(m1).toMatchObject({ isLeader: true, leaderDeviceId: 'ios-1234', leaderPlatform: 'mobile_app' });

    // Web desktop preempts mobile for Notion.
    const w1 = (await (
      await t.call('/api/integrations/notion/lease', { method: 'POST', body: JSON.stringify({ deviceId: 'web-desk-1', platform: 'web_desktop' }) }, ann.cookie)
    ).json()) as TelegramLeaseResponse;
    expect(w1).toMatchObject({ isLeader: true, leaderDeviceId: 'web-desk-1', leaderPlatform: 'web_desktop' });

    // Mobile stays follower while web desktop is active.
    const m2 = (await (
      await t.call('/api/integrations/notion/lease', { method: 'POST', body: JSON.stringify({ deviceId: 'ios-1234', platform: 'mobile_app' }) }, ann.cookie)
    ).json()) as TelegramLeaseResponse;
    expect(m2).toMatchObject({ isLeader: false, leaderDeviceId: 'web-desk-1' });

    // After TTL expires, mobile fails over automatically.
    t.advance(INTEGRATION_LEASE_TTL_MS + 1000);
    const m3 = (await (
      await t.call('/api/integrations/notion/lease', { method: 'POST', body: JSON.stringify({ deviceId: 'ios-1234', platform: 'mobile_app' }) }, ann.cookie)
    ).json()) as TelegramLeaseResponse;
    expect(m3).toMatchObject({ isLeader: true, leaderDeviceId: 'ios-1234' });

    // Release clears lease; unknown provider rejected with 400.
    expect((await t.call('/api/integrations/notion/lease?deviceId=ios-1234', { method: 'DELETE' }, ann.cookie)).status).toBe(200);
    expect(
      (await t.call('/api/integrations/unknown/lease', { method: 'POST', body: JSON.stringify({ deviceId: 'ios-1234', platform: 'mobile_app' }) }, ann.cookie)).status,
    ).toBe(400);
  });

  it('syncs linked Notion sources with monotonic lastSyncedAt watermarks and unlink tombstones', async () => {
    const t = setup();
    const ann = await t.signIn('ann');
    const bob = await t.signIn('bob');
    const newSpace = (await (
      await t.call('/api/vaults', { method: 'POST', body: JSON.stringify({ name: 'New Space' }) }, ann.cookie)
    ).json()) as { id: string };

    const put1 = (await (
      await t.call(
        '/api/integrations/notion/links/11111111-2222-3333-4444-555555555555',
        {
          method: 'PUT',
          body: JSON.stringify({ sourceType: 'database', title: 'Product Roadmap', vaultId: ann.vault, lastSyncedAt: 2000 }),
        },
        ann.cookie,
      )
    ).json()) as { link: SyncedIntegrationLink };
    expect(put1.link).toMatchObject({ sourceId: '11111111-2222-3333-4444-555555555555', sourceType: 'database', title: 'Product Roadmap', lastSyncedAt: 2000, deleted: false });

    // A stale update with an older lastSyncedAt never regresses the watermark.
    const put2 = (await (
      await t.call(
        '/api/integrations/notion/links/11111111-2222-3333-4444-555555555555',
        {
          method: 'PUT',
          body: JSON.stringify({ sourceType: 'database', title: 'Product Roadmap', vaultId: ann.vault, lastSyncedAt: 1500 }),
        },
        ann.cookie,
      )
    ).json()) as { link: SyncedIntegrationLink };
    expect(put2.link.lastSyncedAt).toBe(2000);

    // User isolation.
    const bobLinks = (await (await t.call('/api/integrations/notion/links', {}, bob.cookie)).json()) as { links: SyncedIntegrationLink[] };
    expect(bobLinks.links).toHaveLength(0);

    // Unlink writes a tombstone.
    expect((await t.call('/api/integrations/notion/links/11111111-2222-3333-4444-555555555555', { method: 'DELETE' }, ann.cookie)).status).toBe(200);
    const annAfter = (await (await t.call('/api/integrations/notion/links', {}, ann.cookie)).json()) as { links: SyncedIntegrationLink[] };
    expect(annAfter.links).toHaveLength(1);
    expect(annAfter.links[0]).toMatchObject({ sourceId: '11111111-2222-3333-4444-555555555555', deleted: true });

    // Re-linking a tombstoned source resets lastSyncedAt instead of keeping the old high watermark.
    const relink = (await (
      await t.call(
        '/api/integrations/notion/links/11111111-2222-3333-4444-555555555555',
        {
          method: 'PUT',
          body: JSON.stringify({ sourceType: 'database', title: 'Product Roadmap', vaultId: ann.vault, lastSyncedAt: 100 }),
        },
        ann.cookie,
      )
    ).json()) as { link: SyncedIntegrationLink };
    expect(relink.link).toMatchObject({ deleted: false, lastSyncedAt: 100, vaultId: ann.vault });

    // Moving an active source to a different space also resets lastSyncedAt so the new space gets a full sync.
    const moved = (await (
      await t.call(
        '/api/integrations/notion/links/11111111-2222-3333-4444-555555555555',
        {
          method: 'PUT',
          body: JSON.stringify({ sourceType: 'database', title: 'Product Roadmap', vaultId: newSpace.id, lastSyncedAt: 50 }),
        },
        ann.cookie,
      )
    ).json()) as { link: SyncedIntegrationLink };
    expect(moved.link).toMatchObject({ deleted: false, lastSyncedAt: 50, vaultId: newSpace.id });
  });
});
