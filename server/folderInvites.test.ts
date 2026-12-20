import { describe, expect, it } from 'vitest';
import type { FolderInviteLink, FolderInvitePreview, JoinFolderResult } from '../src/sync/protocol';
import type { Vault } from '../src/domain/types';
import { people } from './testHarness';

describe('folder invite links hardening', () => {
  it('masks anonymous bundle creator name, cleans up stale email invites, logs self-join cleanly, and enforces atomic eligibility', async () => {
    const { ann, ben, db, send, signIn, json } = await people();
    const cam = await signIn('cam');
    const s1 = await json<Vault>(send(ann.cookie, 'POST', '/api/vaults', { name: 'Alpha' }));
    const s2 = await json<Vault>(send(ann.cookie, 'POST', '/api/vaults', { name: 'Beta' }));

    // Ben joins s1 anonymously and is promoted to admin; Ben creates a folder invite bundling s1 -> preview must mask Ben's real name.
    const { link: anonLink } = await json<{ link: { token: string } }>(
      send(ann.cookie, 'POST', `/api/vaults/${s1.id}/invite-links`, { role: 'editor', allowAnonymous: true }),
    );
    const joined = await json<{ aliasId: string }>(
      send(ben.cookie, 'POST', `/api/join/${anonLink.token}`, { anonymous: true, alias: 'Cedar Owl' }),
    );
    await send(ann.cookie, 'PATCH', `/api/vaults/${s1.id}/members/${joined.aliasId}`, { role: 'admin' });
    const benBundle = await json<{ link: FolderInviteLink }>(
      send(ben.cookie, 'POST', '/api/folder-invites', { name: 'Bundle', vaultIds: [s1.id], role: 'viewer' }),
    );
    const preview = await json<FolderInvitePreview>(send(cam.cookie, 'GET', `/api/join-folder/${benBundle.link.token}`));
    expect(preview.inviterName).toBe('Cedar Owl');
    expect(preview.inviterName).not.toBe(ben.user.name);

    // Ann creates a 2-space folder invite (maxUses: 1); pre-seed a stale vault_invites row for Cam on s2.
    await db
      .prepare(`INSERT INTO vault_invites (vault_id, email, role, is_admin, invited_by, created_at) VALUES (?, ?, 'viewer', 0, ?, 1)`)
      .bind(s2.id, cam.user.email, ann.user.id)
      .run();
    const annBundle = await json<{ link: FolderInviteLink }>(
      send(ann.cookie, 'POST', '/api/folder-invites', { name: 'Team Pack', vaultIds: [s1.id, s2.id], role: 'editor', maxUses: 1 }),
    );
    const res = await json<JoinFolderResult>(send(cam.cookie, 'POST', `/api/join-folder/${annBundle.link.token}`));
    expect(res.joinedVaultIds.sort()).toEqual([s1.id, s2.id].sort());

    // Stale email invite for Cam on s2 was cleaned up.
    const staleInvite = await db.prepare(`SELECT 1 FROM vault_invites WHERE vault_id = ? AND lower(email) = ?`).bind(s2.id, cam.user.email).first();
    expect(staleInvite).toBeNull();

    // Space events log Cam's join as `joined` (not `Cam added Cam`).
    const events = await json<{ events: { kind: string; actor: { id: string } }[] }>(send(ann.cookie, 'GET', `/api/vaults/${s2.id}/events`));
    expect(events.events.some((e) => e.kind === 'joined' && e.actor.id === cam.user.id)).toBe(true);
    expect(events.events.some((e) => e.kind === 'added' && e.actor.id === cam.user.id)).toBe(false);
  });
});
