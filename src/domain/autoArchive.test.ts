import { describe, expect, it } from 'vitest';
import { doneTodosToArchive } from './autoArchive';
import { parseVaultChatSettings } from './chatSettings';
import { DAY } from './dates';
import { todo } from './testFixtures';
import type { Vault } from './types';

const NOW = 100 * DAY;
const vault = (id: string, archiveDoneDays?: number, over: Partial<Vault> = {}): Vault => ({
  id,
  name: id,
  owner_id: 'o',
  lock: 'none',
  ai_access: 'off',
  created_at: 1,
  pin: null,
  hidden: false,
  chat: archiveDoneDays ? { archiveDoneDays } : null,
  ...over,
});
const done = (id: string, daysAgo: number, over = {}) => todo(id, null, { status: 'done', completedAt: NOW - daysAgo * DAY, updatedAt: NOW - daysAgo * DAY, ...over });
const ids = (list: { id: string }[]) => list.map((t) => t.id);

describe('doneTodosToArchive', () => {
  it('takes done todos left that long, in spaces that ask for it', () => {
    const todos = [done('old', 8), done('new', 3), todo('open', null, { updatedAt: 0 }), done('elsewhere', 40, { vaultId: 'w' })];
    expect(ids(doneTodosToArchive(todos, [vault('v', 7), vault('w')], new Set(), NOW))).toEqual(['old']);
  });

  it('counts from the last change, so one brought back or changed since stays out as long again', () => {
    const changed = done('changed', 10, { updatedAt: NOW - 2 * DAY });
    expect(doneTodosToArchive([changed], [vault('v', 7)], new Set(), NOW)).toEqual([]);
    expect(ids(doneTodosToArchive([changed], [vault('v', 7)], new Set(), NOW + 5 * DAY))).toEqual(['changed']);
  });

  it('leaves spaces locked here, withheld, or not this account’s to change, and entries set to view only', () => {
    const todos = [done('a', 9), done('b', 9, { vaultId: 'locked' }), done('c', 9, { vaultId: 'viewer' }), done('d', 9, { viewOnly: true }), done('e', 9, { vaultId: 'withheld' })];
    const vaults = [vault('v', 7), vault('locked', 7), vault('viewer', 7, { role: 'viewer' }), vault('withheld', 7, { withheld: true })];
    expect(ids(doneTodosToArchive(todos, vaults, new Set(['locked']), NOW))).toEqual(['a']);
  });

  it('is kept with a space’s settings, never set when Never', () => {
    expect(parseVaultChatSettings({ archiveDoneDays: 7 })).toEqual({ archiveDoneDays: 7 });
    expect(parseVaultChatSettings({ archiveDoneDays: 0 })).toBeNull();
    expect(parseVaultChatSettings({ archiveDoneDays: 1.5 })).toBeUndefined();
    expect(parseVaultChatSettings({ archiveDoneDays: 9999 })).toBeUndefined();
  });
});
