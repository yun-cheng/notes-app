import { describe, expect, it } from 'vitest';
import type { ChatPrivacy, Member, SpacePresenceResponse, VaultInviteLink } from '../src/sync/protocol';
import type { Vault } from '../src/domain/types';
import { ONLINE_WINDOW_MS, TYPING_TTL_MS } from './presence';
import { setup } from './testHarness';

async function withSharedSpace() {
  const t = setup();
  const ann = await t.signIn('ann');
  const ben = await t.signIn('ben');
  const cam = await t.signIn('cam');
  const created = (await (
    await t.call('/api/vaults', { method: 'POST', body: JSON.stringify({ name: 'Team Chat' }) }, ann.cookie)
  ).json()) as { id: string };
  await t.call(
    `/api/vaults/${created.id}/members`,
    { method: 'POST', body: JSON.stringify({ email: ben.user.email, role: 'editor' }) },
    ann.cookie,
  );
  return { ...t, ann, ben, cam, vaultId: created.id };
}

describe('chat presence, read receipts, typing, and avatars', () => {
  it('validates custom avatars and propagates them across /me, /members, and 1-on-1 vault peers', async () => {
    const { call, ann, ben, vaultId } = await withSharedSpace();

    // Invalid inputs are rejected.
    expect((await call('/api/account/avatar', { method: 'PUT', body: JSON.stringify({ avatar: 'a'.repeat(30) }) }, ben.cookie)).status).toBe(400);
    expect((await call('/api/account/avatar', { method: 'PUT', body: JSON.stringify({ avatar: 'data:image/svg+xml;base64,PHN2Zz4=' }) }, ben.cookie)).status).toBe(400);
    expect((await call('/api/account/avatar', { method: 'PUT', body: JSON.stringify({ avatar: '<b>x</b>' }) }, ben.cookie)).status).toBe(400);

    // Valid emoji avatar updates /me, /members, and Ann's 1-on-1 vault.peer.
    const setEmoji = await call('/api/account/avatar', { method: 'PUT', body: JSON.stringify({ avatar: '🦊' }) }, ben.cookie);
    expect(setEmoji.status).toBe(200);
    expect(((await setEmoji.json()) as ChatPrivacy).avatar).toBe('🦊');

    const me = (await (await call('/api/me', {}, ben.cookie)).json()) as { user: { picture: string | null } };
    expect(me.user.picture).toBe('🦊');

    const members = (await (await call(`/api/vaults/${vaultId}/members`, {}, ann.cookie)).json()) as { members: Member[] };
    expect(members.members.find((m) => m.user_id === ben.user.id)?.picture).toBe('🦊');

    const annMe = (await (await call('/api/me', {}, ann.cookie)).json()) as { vaults: Vault[] };
    const shared = annMe.vaults.find((v) => v.id === vaultId);
    expect(shared?.peer).toMatchObject({ id: ben.user.id, name: ben.user.name, picture: '🦊' });
    expect(shared?.peer?.anonymous).toBeFalsy();

    // Valid tiny PNG data URL is accepted.
    const tinyPng = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
    const setImg = await call('/api/account/avatar', { method: 'PUT', body: JSON.stringify({ avatar: tinyPng }) }, ben.cookie);
    expect(setImg.status).toBe(200);
    expect(((await setImg.json()) as ChatPrivacy).avatar).toBe(tinyPng);

    // Resetting to null clears the custom avatar.
    const reset = await call('/api/account/avatar', { method: 'PUT', body: JSON.stringify({ avatar: null }) }, ben.cookie);
    expect(reset.status).toBe(200);
    expect(((await reset.json()) as ChatPrivacy).avatar).toBeNull();
  });

  it('tracks online/last-seen status and enforces reciprocal shareOnline privacy', async () => {
    const { call, ann, ben, vaultId, advance } = await withSharedSpace();

    // Both ping presence -> both see each other online and the vault in /presence/online.
    expect((await call('/api/presence/ping', { method: 'POST' }, ann.cookie)).status).toBe(200);
    expect((await call('/api/presence/ping', { method: 'POST' }, ben.cookie)).status).toBe(200);

    const onlineRes = (await (await call('/api/presence/online', {}, ann.cookie)).json()) as {
      onlineVaultIds: string[];
      shareOnline: boolean;
    };
    expect(onlineRes.shareOnline).toBe(true);
    expect(onlineRes.onlineVaultIds).toContain(vaultId);

    const pres1 = (await (await call(`/api/vaults/${vaultId}/presence`, {}, ann.cookie)).json()) as SpacePresenceResponse;
    const benRow1 = pres1.members.find((m) => m.id === ben.user.id);
    expect(benRow1?.online).toBe(true);
    expect(benRow1?.lastSeenAt).toBeTypeOf('number');

    // After ONLINE_WINDOW_MS without Ben pinging, Ben flips to offline with a lastSeenAt timestamp.
    advance(ONLINE_WINDOW_MS + 5_000);
    const pres2 = (await (await call(`/api/vaults/${vaultId}/presence`, {}, ann.cookie)).json()) as SpacePresenceResponse;
    const benRow2 = pres2.members.find((m) => m.id === ben.user.id);
    expect(benRow2?.online).toBe(false);
    expect(benRow2?.lastSeenAt).toBeTypeOf('number');

    // Ben pings again, then disables shareOnline -> reciprocal hiding hides Ben from Ann AND Ann from Ben!
    await call('/api/presence/ping', { method: 'POST' }, ben.cookie);
    const privRes = await call('/api/account/privacy', { method: 'PUT', body: JSON.stringify({ shareOnline: false }) }, ben.cookie);
    expect(privRes.status).toBe(200);
    expect(((await privRes.json()) as ChatPrivacy).shareOnline).toBe(false);

    // Ann cannot see Ben's online status or lastSeenAt.
    const annSees = (await (await call(`/api/vaults/${vaultId}/presence`, {}, ann.cookie)).json()) as SpacePresenceResponse;
    expect(annSees.shareOnline).toBe(true);
    const benToAnn = annSees.members.find((m) => m.id === ben.user.id);
    expect(benToAnn?.online).toBeNull();
    expect(benToAnn?.lastSeenAt).toBeNull();

    // Ben also cannot see Ann's online status (reciprocal) and gets empty /presence/online.
    const benSees = (await (await call(`/api/vaults/${vaultId}/presence`, {}, ben.cookie)).json()) as SpacePresenceResponse;
    expect(benSees.shareOnline).toBe(false);
    const annToBen = benSees.members.find((m) => m.id === ann.user.id);
    expect(annToBen?.online).toBeNull();
    expect(annToBen?.lastSeenAt).toBeNull();

    const benOnlineList = (await (await call('/api/presence/online', {}, ben.cookie)).json()) as {
      onlineVaultIds: string[];
      shareOnline: boolean;
    };
    expect(benOnlineList.shareOnline).toBe(false);
    expect(benOnlineList.onlineVaultIds).toEqual([]);
  });

  it('tracks monotonic read watermarks and enforces reciprocal shareRead privacy', async () => {
    const { call, ann, ben, cam, vaultId } = await withSharedSpace();

    // Non-member cannot report read watermark.
    expect((await call(`/api/vaults/${vaultId}/read`, { method: 'POST', body: JSON.stringify({ at: 1000 }) }, cam.cookie)).status).toBe(404);

    // Ben reports reading up to t=1000, then tries a stale t=500 -> watermark stays 1000.
    expect((await call(`/api/vaults/${vaultId}/read`, { method: 'POST', body: JSON.stringify({ at: 1000 }) }, ben.cookie)).status).toBe(200);
    expect((await call(`/api/vaults/${vaultId}/read`, { method: 'POST', body: JSON.stringify({ at: 500 }) }, ben.cookie)).status).toBe(200);
    expect((await call(`/api/vaults/${vaultId}/read`, { method: 'POST', body: JSON.stringify({ at: 2000 }) }, ann.cookie)).status).toBe(200);

    const annSees = (await (await call(`/api/vaults/${vaultId}/presence`, {}, ann.cookie)).json()) as SpacePresenceResponse;
    expect(annSees.members.find((m) => m.id === ben.user.id)?.readAt).toBe(1000);

    // Ben disables shareRead -> Ann no longer sees Ben's readAt, AND Ben no longer sees Ann's readAt.
    await call('/api/account/privacy', { method: 'PUT', body: JSON.stringify({ shareRead: false }) }, ben.cookie);

    const annAfter = (await (await call(`/api/vaults/${vaultId}/presence`, {}, ann.cookie)).json()) as SpacePresenceResponse;
    expect(annAfter.shareRead).toBe(true);
    expect(annAfter.members.find((m) => m.id === ben.user.id)?.readAt).toBeNull();

    const benAfter = (await (await call(`/api/vaults/${vaultId}/presence`, {}, ben.cookie)).json()) as SpacePresenceResponse;
    expect(benAfter.shareRead).toBe(false);
    expect(benAfter.members.find((m) => m.id === ann.user.id)?.readAt).toBeNull();
  });

  it('tracks typing indicators with TTL expiry and masks anonymous members across presence, typing, and peer avatar', async () => {
    const { call, ann, cam, advance } = await withSharedSpace();

    // Create a fresh space so Ann + anonymous Cam form a 2-member room (testing vault.peer masking too).
    const anonVault = (await (
      await call('/api/vaults', { method: 'POST', body: JSON.stringify({ name: 'Incognito Room' }) }, ann.cookie)
    ).json()) as { id: string };

    // Give Cam a custom avatar first, then have Cam join anonymously as "Silver Fox".
    await call('/api/account/avatar', { method: 'PUT', body: JSON.stringify({ avatar: '🦉' }) }, cam.cookie);
    const { link } = (await (
      await call(
        `/api/vaults/${anonVault.id}/invite-links`,
        { method: 'POST', body: JSON.stringify({ role: 'editor', allowAnonymous: true }) },
        ann.cookie,
      )
    ).json()) as { link: VaultInviteLink };
    expect(
      (
        await call(
          `/api/join/${link.token}`,
          { method: 'POST', body: JSON.stringify({ anonymous: true, alias: 'Silver Fox' }) },
          cam.cookie,
        )
      ).status,
    ).toBe(200);

    // Ann's vault.peer shows alias "Silver Fox" with picture: null (never Cam's real name or 🦉 avatar).
    const annVaults = (await (await call('/api/me', {}, ann.cookie)).json()) as { vaults: Vault[] };
    const peer = annVaults.vaults.find((v) => v.id === anonVault.id)?.peer;
    expect(peer?.name).toBe('Silver Fox');
    expect(peer?.picture).toBeNull();
    expect(peer?.anonymous).toBe(true);
    expect(peer?.id).not.toBe(cam.user.id);

    // Cam starts typing and reads the room -> Ann sees "Silver Fox" typing and reading, never Cam's real identity/avatar.
    expect((await call(`/api/vaults/${anonVault.id}/typing`, { method: 'POST', body: JSON.stringify({ typing: true }) }, cam.cookie)).status).toBe(200);
    expect((await call(`/api/vaults/${anonVault.id}/read`, { method: 'POST', body: JSON.stringify({ at: 5000 }) }, cam.cookie)).status).toBe(200);

    const pres = (await (await call(`/api/vaults/${anonVault.id}/presence`, {}, ann.cookie)).json()) as SpacePresenceResponse;
    expect(pres.typing).toHaveLength(1);
    expect(pres.typing[0].name).toBe('Silver Fox');
    expect(pres.typing[0].id).not.toBe(cam.user.id);
    const foxMember = pres.members.find((m) => m.name === 'Silver Fox');
    expect(foxMember?.picture).toBeNull();
    expect(foxMember?.anonymous).toBe(true);
    expect(foxMember?.readAt).toBe(5000);

    // Typing expires automatically after TYPING_TTL_MS.
    advance(TYPING_TTL_MS + 1_000);
    const afterExpiry = (await (await call(`/api/vaults/${anonVault.id}/presence`, {}, ann.cookie)).json()) as SpacePresenceResponse;
    expect(afterExpiry.typing).toHaveLength(0);

    // Explicit typing: false clears immediately.
    await call(`/api/vaults/${anonVault.id}/typing`, { method: 'POST', body: JSON.stringify({ typing: true }) }, cam.cookie);
    await call(`/api/vaults/${anonVault.id}/typing`, { method: 'POST', body: JSON.stringify({ typing: false }) }, cam.cookie);
    const afterStop = (await (await call(`/api/vaults/${anonVault.id}/presence`, {}, ann.cookie)).json()) as SpacePresenceResponse;
    expect(afterStop.typing).toHaveLength(0);

    // Anonymous member's global online/lastSeenAt is NEVER exposed to other members (blocks cross-space timestamp correlation).
    await call('/api/presence/ping', { method: 'POST' }, cam.cookie);
    const annPres = (await (await call(`/api/vaults/${anonVault.id}/presence`, {}, ann.cookie)).json()) as SpacePresenceResponse;
    const fox = annPres.members.find((m) => m.name === 'Silver Fox')!;
    expect(fox.online).toBeNull();
    expect(fox.lastSeenAt).toBeNull();
    const annOnline = (await (await call('/api/presence/online', {}, ann.cookie)).json()) as { onlineVaultIds: string[] };
    expect(annOnline.onlineVaultIds).not.toContain(anonVault.id);

    // Broadcast-only room (onlyAdminsPost) blocks regular editors from broadcasting typing indicators, while allowing owners.
    await call(`/api/vaults/${anonVault.id}`, { method: 'PATCH', body: JSON.stringify({ chat: { onlyAdminsPost: true } }) }, ann.cookie);
    expect((await call(`/api/vaults/${anonVault.id}/typing`, { method: 'POST', body: JSON.stringify({ typing: true }) }, cam.cookie)).status).toBe(404);
    expect((await call(`/api/vaults/${anonVault.id}/typing`, { method: 'POST', body: JSON.stringify({ typing: true }) }, ann.cookie)).status).toBe(200);
  });
});
