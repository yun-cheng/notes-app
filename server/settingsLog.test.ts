import { describe, expect, it } from 'vitest';
import { setup } from './testHarness';

interface Change {
  scope: string;
  field: string;
  before: unknown;
  after: unknown;
  actor_name: string | null;
  vault_name: string | null;
}

describe('settings history', () => {
  it('keeps what changed in a space for its members, a member’s own for them alone, and no PIN', async () => {
    const t = setup();
    const ann = await t.signIn('ann');
    const ben = await t.signIn('ben');
    const send = (cookie: string, method: string, path: string, body?: unknown) =>
      t.call(path, { method, ...(body === undefined ? {} : { body: JSON.stringify(body) }) }, cookie);
    const history = async (cookie: string, vault?: string) =>
      ((await (await send(cookie, 'GET', `/api/settings-history${vault ? `?vault=${vault}` : ''}`)).json()) as { changes: Change[] }).changes;

    const family = (await (await send(ann.cookie, 'POST', '/api/vaults', { name: 'Family' })).json()) as { id: string };
    await send(ann.cookie, 'PATCH', `/api/vaults/${family.id}`, { name: 'Home', chat: { archiveDoneDays: 7 } });
    await send(ann.cookie, 'POST', `/api/vaults/${family.id}/members`, { email: ben.user.email, role: 'editor' });
    await send(ben.cookie, 'PATCH', `/api/vaults/${family.id}`, { notify: { mode: 'replies' } });
    const pin = { salt: 's'.repeat(24), hash: 'h'.repeat(44), iterations: 600_000 };
    await send(ann.cookie, 'PATCH', `/api/vaults/${family.id}`, { pin });

    const annSees = await history(ann.cookie, family.id);
    expect(annSees.map((c) => c.field).sort()).toEqual(['archiveDoneDays', 'member', 'name', 'private']);
    expect(annSees.find((c) => c.field === 'name')).toMatchObject({ scope: 'space', before: 'Family', after: 'Home', vault_name: 'Home' });
    expect(annSees.find((c) => c.field === 'private')).toMatchObject({ before: false, after: true });
    expect(JSON.stringify(annSees)).not.toContain('h'.repeat(44));

    // Ben sees the space's changes and his own notifications, not Ann's own.
    const benSees = await history(ben.cookie, family.id);
    expect(benSees.find((c) => c.field === 'notify')).toMatchObject({ scope: 'member', after: { mode: 'replies' } });
    expect(benSees.filter((c) => c.scope === 'space')).toHaveLength(4);

    // An account's own change, in its history across spaces.
    await send(ann.cookie, 'PUT', '/api/notify-default', { mode: 'off' });
    expect((await history(ann.cookie)).find((c) => c.field === 'notify_default')).toMatchObject({ scope: 'account', before: 'all', after: 'off' });
    expect((await history(ben.cookie)).some((c) => c.field === 'notify_default')).toBe(false);

    // Once Ben is removed from the space (or withheld from vault_access), querying ?vault=<id> returns nothing and never leaks the renamed vault's live name.
    await send(ann.cookie, 'DELETE', `/api/vaults/${family.id}/members/${ben.user.id}`);
    await send(ann.cookie, 'PATCH', `/api/vaults/${family.id}`, { name: 'TopSecretRename' });
    const benAfterRemoval = await history(ben.cookie, family.id);
    expect(benAfterRemoval).toEqual([]);
    expect(JSON.stringify(benAfterRemoval)).not.toContain('TopSecretRename');
  });
});
