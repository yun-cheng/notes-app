import { describe, expect, it } from 'vitest';
import { canWriteIn, diaryVault, mainVault, permissions, quickNotesVault } from './access';
import { note } from './testFixtures';
import type { Vault } from './types';

const vault = (id: string, role?: Vault['role'], created_at = 1): Vault => ({ id, name: id, owner_id: 'o', lock: 'none', ai_access: 'off', created_at, pin: null, hidden: false, role });

describe('permissions', () => {
  it('follows the role in the card’s vault', () => {
    expect(permissions(note('n', 'x', { vaultId: 'v' }), [vault('v', 'owner')], new Map())).toMatchObject({ edit: true, manage: true, share: true, note: null });
    expect(permissions(note('n', 'x', { vaultId: 'v' }), [vault('v', 'viewer')], new Map())).toMatchObject({ edit: false, comment: true, manage: false, share: false });
    expect(permissions(note('n', 'x', { vaultId: 'v' }), [vault('v')], new Map()).edit).toBe(true);
  });
  it('follows a share for a card outside the account’s vaults', () => {
    const shared = new Map([['n', { card_id: 'n', role: 'edit' as const, shared_by: 'Ann' }]]);
    expect(permissions(note('n', 'x', { vaultId: 'elsewhere' }), [vault('v')], shared)).toMatchObject({ edit: true, manage: false, share: false, sharedBy: 'Ann' });
    expect(permissions(note('m', 'x', { vaultId: 'elsewhere' }), [vault('v')], shared)).toMatchObject({ edit: false, comment: false });
  });
  it('keeps a card set to view only from being changed, by anyone who could, until they turn it off', () => {
    const kept = note('n', 'x', { vaultId: 'v', viewOnly: true });
    expect(permissions(kept, [vault('v', 'owner')], new Map())).toMatchObject({ edit: false, manage: false, comment: true, share: true, protect: true });
    expect(permissions(kept, [vault('v', 'viewer')], new Map())).toMatchObject({ edit: false, protect: false });
    expect(permissions(note('n', 'x', { vaultId: 'v' }), [vault('v', 'editor')], new Map())).toMatchObject({ edit: true, protect: true });
  });
  it('lets a line about the chat be removed, never edited, pinned or shared', () => {
    const line = note('n', '', { vaultId: 'v', service: 'pinned' });
    expect(permissions(line, [vault('v', 'owner')], new Map())).toMatchObject({ edit: false, comment: false, pin: false, share: false, protect: false, manage: true });
  });
  it('finds the account’s diary by its ID, whatever it is called', () => {
    expect(diaryVault([vault('vault-ann'), { ...vault('diary-ann'), name: 'Journal' }], 'ann')?.name).toBe('Journal');
    expect(diaryVault([vault('diary-ben', 'editor')], 'ann')).toBeUndefined();
  });
  it('finds the account’s own main vault even when a shared one is older', () => {
    expect(mainVault([vault('vault-ann', 'viewer', 1), vault('vault-ben', 'owner', 5)], 'ben').id).toBe('vault-ben');
  });
  it('finds the account’s Quick notes by its ID, and its main space before it has one', () => {
    expect(quickNotesVault([vault('vault-ann'), { ...vault('notes-ann'), name: 'Inbox' }], 'ann')?.name).toBe('Inbox');
    expect(quickNotesVault([vault('vault-ann'), vault('notes-ben', 'editor')], 'ann')?.id).toBe('vault-ann');
  });
  it('treats dedicated Feed Spaces as read-only for canWriteIn (new notes, moves, forwards)', () => {
    const feedVault: Vault = { ...vault('feed-1', 'owner'), chat: { feed: { enabled: true, retentionDays: 14 } } };
    expect(canWriteIn(feedVault, new Set())).toBe(false);
    expect(canWriteIn(vault('normal-1', 'owner'), new Set())).toBe(true);
  });
});
