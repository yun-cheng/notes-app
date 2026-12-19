import { describe, expect, it } from 'vitest';
import { TELEGRAM_LEASE_TTL_MS, type SyncedTelegramLink, type TelegramLeaseResponse } from './telegramSync';
import { setup } from './testHarness';

describe('server Telegram multi-device coordinator', () => {
  it('enforces desktop-over-mobile priority lease, immediate release, and automatic TTL failover', async () => {
    const t = setup();
    const ann = await t.signIn('ann');

    // 1. Mobile claims lease when alone -> becomes leader.
    const m1 = (await (
      await t.call('/api/telegram/lease', { method: 'POST', body: JSON.stringify({ deviceId: 'android-phone-1', platform: 'mobile_app' }) }, ann.cookie)
    ).json()) as TelegramLeaseResponse;
    expect(m1).toMatchObject({ isLeader: true, leaderDeviceId: 'android-phone-1', leaderPlatform: 'mobile_app' });

    // 2. Web desktop wakes up -> immediately preempts mobile.
    const w1 = (await (
      await t.call('/api/telegram/lease', { method: 'POST', body: JSON.stringify({ deviceId: 'web-desktop-1', platform: 'web_desktop' }) }, ann.cookie)
    ).json()) as TelegramLeaseResponse;
    expect(w1).toMatchObject({ isLeader: true, leaderDeviceId: 'web-desktop-1', leaderPlatform: 'web_desktop' });

    // 3. Mobile heartbeats again -> stays follower while web desktop is active.
    const m2 = (await (
      await t.call('/api/telegram/lease', { method: 'POST', body: JSON.stringify({ deviceId: 'android-phone-1', platform: 'mobile_app' }) }, ann.cookie)
    ).json()) as TelegramLeaseResponse;
    expect(m2).toMatchObject({ isLeader: false, leaderDeviceId: 'web-desktop-1', leaderPlatform: 'web_desktop' });

    // 4. Mac desktop wakes up -> preempts web desktop.
    const mac1 = (await (
      await t.call('/api/telegram/lease', { method: 'POST', body: JSON.stringify({ deviceId: 'mac-mini-1', platform: 'mac_desktop' }) }, ann.cookie)
    ).json()) as TelegramLeaseResponse;
    expect(mac1).toMatchObject({ isLeader: true, leaderDeviceId: 'mac-mini-1', leaderPlatform: 'mac_desktop' });

    // 5. Mac closes cleanly -> releases lease; mobile can now claim immediately.
    expect((await t.call('/api/telegram/lease?deviceId=mac-mini-1', { method: 'DELETE' }, ann.cookie)).status).toBe(200);
    const m3 = (await (
      await t.call('/api/telegram/lease', { method: 'POST', body: JSON.stringify({ deviceId: 'android-phone-1', platform: 'mobile_app' }) }, ann.cookie)
    ).json()) as TelegramLeaseResponse;
    expect(m3).toMatchObject({ isLeader: true, leaderDeviceId: 'android-phone-1', leaderPlatform: 'mobile_app' });

    // 6. Web desktop takes over, then goes silent past TTL -> mobile fails over automatically.
    await t.call('/api/telegram/lease', { method: 'POST', body: JSON.stringify({ deviceId: 'web-desktop-1', platform: 'web_desktop' }) }, ann.cookie);
    t.advance(TELEGRAM_LEASE_TTL_MS + 1000);
    const m4 = (await (
      await t.call('/api/telegram/lease', { method: 'POST', body: JSON.stringify({ deviceId: 'android-phone-1', platform: 'mobile_app' }) }, ann.cookie)
    ).json()) as TelegramLeaseResponse;
    expect(m4).toMatchObject({ isLeader: true, leaderDeviceId: 'android-phone-1', leaderPlatform: 'mobile_app' });

    // Invalid platform or deviceId rejected.
    expect(
      (await t.call('/api/telegram/lease', { method: 'POST', body: JSON.stringify({ deviceId: 'bad', platform: 'unknown' }) }, ann.cookie)).status,
    ).toBe(400);
  });

  it('syncs linked Telegram chats and unlink tombstones per account', async () => {
    const t = setup();
    const ann = await t.signIn('ann');
    const bob = await t.signIn('bob');

    // Put a linked chat for Ann.
    const put = await t.call(
      '/api/telegram/links/123456',
      {
        method: 'PUT',
        body: JSON.stringify({ peerId: 123456, vaultId: 'v-chat-1', name: 'Alice', mode: 'all', since: 1_700_000_000_000 }),
      },
      ann.cookie,
    );
    expect(put.status).toBe(200);

    // Ann sees it; Bob does not.
    const annList = (await (await t.call('/api/telegram/links', {}, ann.cookie)).json()) as { links: SyncedTelegramLink[] };
    expect(annList.links).toHaveLength(1);
    expect(annList.links[0]).toMatchObject({ chatId: '123456', peerId: 123456, vaultId: 'v-chat-1', name: 'Alice', mode: 'all', deleted: false });

    const bobList = (await (await t.call('/api/telegram/links', {}, bob.cookie)).json()) as { links: SyncedTelegramLink[] };
    expect(bobList.links).toHaveLength(0);

    // Unlink writes a tombstone (`deleted: true`) so other devices stop syncing it too.
    expect((await t.call('/api/telegram/links/123456', { method: 'DELETE' }, ann.cookie)).status).toBe(200);
    const afterDel = (await (await t.call('/api/telegram/links', {}, ann.cookie)).json()) as { links: SyncedTelegramLink[] };
    expect(afterDel.links).toHaveLength(1);
    expect(afterDel.links[0]).toMatchObject({ chatId: '123456', deleted: true });

    // peerId === 0 is rejected cleanly.
    const zeroPeer = await t.call(
      '/api/telegram/links/999',
      {
        method: 'PUT',
        body: JSON.stringify({ peerId: 0, vaultId: 'v-chat-1', name: 'Zero', mode: 'all', since: 1_700_000_000_000 }),
      },
      ann.cookie,
    );
    expect(zeroPeer.status).toBe(400);
  });
});
