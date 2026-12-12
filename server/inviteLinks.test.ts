import { describe, expect, it } from 'vitest';
import type { InviteLinkPreview, JoinInviteResult, VaultInviteLink } from '../src/sync/protocol';
import { DAY, setup } from './testHarness';

async function withUsers() {
  const t = setup();
  const ann = await t.signIn('ann');
  const ben = await t.signIn('ben');
  const cam = await t.signIn('cam');
  const created = (await (
    await t.call('/api/vaults', { method: 'POST', body: JSON.stringify({ name: 'Team Room' }) }, ann.cookie)
  ).json()) as { id: string };
  return { ...t, ann, ben, cam, vaultId: created.id };
}

describe('space invite links', () => {
  it('lets owners create, list, preview, join, and enforce max uses', async () => {
    const { call, ann, ben, cam, vaultId } = await withUsers();

    // Non-member cannot create or list invite links.
    expect((await call(`/api/vaults/${vaultId}/invite-links`, {}, ben.cookie)).status).toBe(404);
    expect(
      (
        await call(
          `/api/vaults/${vaultId}/invite-links`,
          { method: 'POST', body: JSON.stringify({ role: 'editor' }) },
          ben.cookie,
        )
      ).status,
    ).toBe(404);

    // Invalid inputs are rejected.
    expect(
      (
        await call(
          `/api/vaults/${vaultId}/invite-links`,
          { method: 'POST', body: JSON.stringify({ role: 'admin' }) },
          ann.cookie,
        )
      ).status,
    ).toBe(400);
    expect(
      (
        await call(
          `/api/vaults/${vaultId}/invite-links`,
          { method: 'POST', body: JSON.stringify({ role: 'editor', maxUses: 0 }) },
          ann.cookie,
        )
      ).status,
    ).toBe(400);

    // Owner creates a 1-use editor link valid for 7 days.
    const createRes = await call(
      `/api/vaults/${vaultId}/invite-links`,
      { method: 'POST', body: JSON.stringify({ role: 'editor', expiresInDays: 7, maxUses: 1 }) },
      ann.cookie,
    );
    expect(createRes.status).toBe(201);
    const { link, links } = (await createRes.json()) as { link: VaultInviteLink; links: VaultInviteLink[] };
    expect(links).toHaveLength(1);
    expect(link.role).toBe('editor');
    expect(link.maxUses).toBe(1);
    expect(link.uses).toBe(0);
    expect(link.expiresAt).not.toBeNull();

    // Public preview requires no session and exposes only safe metadata.
    const previewRes = await call(`/api/join/${link.token}`);
    expect(previewRes.status).toBe(200);
    const preview = (await previewRes.json()) as InviteLinkPreview;
    expect(preview).toMatchObject({
      vaultName: 'Team Room',
      role: 'editor',
      encrypted: false,
      membersNeedPin: false,
      membersCount: 1,
      remainingUses: 1,
    });

    // Owner opening their own invite link does not consume a use.
    const ownerJoinRes = await call(`/api/join/${link.token}`, { method: 'POST' }, ann.cookie);
    expect(ownerJoinRes.status).toBe(200);
    const ownerJoin = (await ownerJoinRes.json()) as JoinInviteResult;
    expect(ownerJoin.alreadyMember).toBe(true);

    // Ben joins and consumes the 1 use.
    const benJoinRes = await call(`/api/join/${link.token}`, { method: 'POST' }, ben.cookie);
    expect(benJoinRes.status).toBe(200);
    const benJoin = (await benJoinRes.json()) as JoinInviteResult;
    expect(benJoin).toMatchObject({ vaultId, vaultName: 'Team Room', role: 'editor', alreadyMember: false });

    // Ben appears in members and the space event log records a joined event.
    const events = (await (await call(`/api/vaults/${vaultId}/events`, {}, ann.cookie)).json()) as {
      events: { kind: string; actor: { id: string } }[];
    };
    expect(events.events.some((e) => e.kind === 'joined' && e.actor.id === ben.user.id)).toBe(true);

    // Exhausted link is no longer listed as active and rejects Cam with 410.
    const listed = (await (await call(`/api/vaults/${vaultId}/invite-links`, {}, ann.cookie)).json()) as {
      links: VaultInviteLink[];
    };
    expect(listed.links).toHaveLength(0);
    expect((await call(`/api/join/${link.token}`)).status).toBe(410);
    expect((await call(`/api/join/${link.token}`, { method: 'POST' }, cam.cookie)).status).toBe(410);
  });

  it('handles expiry and revocation cleanly', async () => {
    const { call, ann, ben, vaultId, advance } = await withUsers();

    // Revoking immediately invalidates a link.
    const { link: revLink } = (await (
      await call(
        `/api/vaults/${vaultId}/invite-links`,
        { method: 'POST', body: JSON.stringify({ role: 'viewer' }) },
        ann.cookie,
      )
    ).json()) as { link: VaultInviteLink };
    const delRes = await call(`/api/vaults/${vaultId}/invite-links/${revLink.token}`, { method: 'DELETE' }, ann.cookie);
    expect(delRes.status).toBe(200);
    const revPreview = await call(`/api/join/${revLink.token}`);
    expect(revPreview.status).toBe(410);
    expect(((await revPreview.json()) as { error: string }).error).toMatch(/revoked/i);

    // Expiration rejects after the deadline passes.
    const { link: expLink } = (await (
      await call(
        `/api/vaults/${vaultId}/invite-links`,
        { method: 'POST', body: JSON.stringify({ role: 'editor', expiresInDays: 1 }) },
        ann.cookie,
      )
    ).json()) as { link: VaultInviteLink };
    advance(2 * DAY);
    const expJoin = await call(`/api/join/${expLink.token}`, { method: 'POST' }, ben.cookie);
    expect(expJoin.status).toBe(410);
    expect(((await expJoin.json()) as { error: string }).error).toMatch(/expired/i);

    // Unknown token returns 404.
    expect((await call('/api/join/nonexistent-token')).status).toBe(404);
  });

  it('supports opt-in anonymous joining with per-space aliases while hiding real identity everywhere', async () => {
    const { call, ann, ben, cam, vaultId } = await withUsers();

    // Standard link without allowAnonymous rejects anonymous joins.
    const { link: normalLink } = (await (
      await call(
        `/api/vaults/${vaultId}/invite-links`,
        { method: 'POST', body: JSON.stringify({ role: 'editor' }) },
        ann.cookie,
      )
    ).json()) as { link: VaultInviteLink };
    expect(
      (
        await call(
          `/api/join/${normalLink.token}`,
          { method: 'POST', body: JSON.stringify({ anonymous: true, alias: 'Blue Otter' }) },
          ben.cookie,
        )
      ).status,
    ).toBe(400);

    // Owner creates an anonymous-enabled invite link.
    const { link: anonLink } = (await (
      await call(
        `/api/vaults/${vaultId}/invite-links`,
        { method: 'POST', body: JSON.stringify({ role: 'editor', allowAnonymous: true }) },
        ann.cookie,
      )
    ).json()) as { link: VaultInviteLink };
    expect(anonLink.allowAnonymous).toBe(true);

    // Preview advertises allowAnonymous and suggests an unused alias.
    const preview = (await (await call(`/api/join/${anonLink.token}`)).json()) as InviteLinkPreview;
    expect(preview.allowAnonymous).toBe(true);
    expect(preview.suggestedAlias).toBeTruthy();

    // Ben joins anonymously as "Blue Otter".
    const joinRes = await call(
      `/api/join/${anonLink.token}`,
      { method: 'POST', body: JSON.stringify({ anonymous: true, alias: 'Blue Otter' }) },
      ben.cookie,
    );
    expect(joinRes.status).toBe(200);
    const joined = (await joinRes.json()) as JoinInviteResult;
    expect(joined).toMatchObject({ vaultId, anonymous: true, alias: 'Blue Otter' });
    expect(joined.aliasId).toMatch(/^anon:/);

    // Duplicate alias (case/space-insensitive handle match) is rejected for Cam.
    expect(
      (
        await call(
          `/api/join/${anonLink.token}`,
          { method: 'POST', body: JSON.stringify({ anonymous: true, alias: 'blueotter' }) },
          cam.cookie,
        )
      ).status,
    ).toBe(409);

    // Members list seen by Ann hides Ben's real user_id, real name, and email.
    const people = (await (await call(`/api/vaults/${vaultId}/members`, {}, ann.cookie)).json()) as {
      members: { user_id: string; name: string; email: string; role: string; anonymous?: boolean }[];
    };
    const anonMember = people.members.find((m) => m.name === 'Blue Otter');
    expect(anonMember).toBeDefined();
    expect(anonMember!.anonymous).toBe(true);
    expect(anonMember!.email).toBe('');
    expect(anonMember!.user_id).toBe(joined.aliasId);
    expect(anonMember!.user_id).not.toBe(ben.user.id);

    // Ben's own /api/me vault record carries my_alias and my_alias_id.
    const benMe = (await (await call('/api/me', {}, ben.cookie)).json()) as {
      vaults: { id: string; my_alias?: string; my_alias_id?: string }[];
    };
    expect(benMe.vaults.find((v) => v.id === vaultId)).toMatchObject({
      my_alias: 'Blue Otter',
      my_alias_id: joined.aliasId,
    });

    // Space events show "Blue Otter" rather than Ben's real name or email.
    const events = (await (await call(`/api/vaults/${vaultId}/events`, {}, ann.cookie)).json()) as {
      events: { kind: string; actor: { id: string; name: string } }[];
    };
    const joinEvent = events.events.find((e) => e.kind === 'joined');
    expect(joinEvent?.actor).toEqual({ id: joined.aliasId, name: 'Blue Otter' });

    // Owner can change role and remove the anonymous member by aliasId without ever knowing their email.
    const patchRes = await call(
      `/api/vaults/${vaultId}/members/${encodeURIComponent(joined.aliasId!)}`,
      { method: 'PATCH', body: JSON.stringify({ role: 'viewer' }) },
      ann.cookie,
    );
    expect(patchRes.status).toBe(200);
    const updatedPeople = (await patchRes.json()) as { members: { user_id: string; role: string }[] };
    expect(updatedPeople.members.find((m) => m.user_id === joined.aliasId)?.role).toBe('viewer');

    const delRes = await call(
      `/api/vaults/${vaultId}/members/${encodeURIComponent(joined.aliasId!)}`,
      { method: 'DELETE' },
      ann.cookie,
    );
    expect(delRes.status).toBe(200);
  });
});
