import { describe, expect, it } from 'vitest';
import { BUILTIN_ALL, BUILTIN_PERSONAL, BUILTIN_SHARED, type ChatFolder } from '../domain/chatFolders';
import type { Vault } from '../domain/types';
import { buildSpacePickerFolders, filterSpacePickerDestinations } from './SpacePickerDialog';

const mkVault = (id: string, name: string, over: Partial<Vault> = {}): Vault => ({
  id,
  name,
  owner_id: 'owner-1',
  role: 'owner',
  lock: 'none',
  ai_access: 'read',
  created_at: 1_766_500_000_000,
  pin: null,
  encryption: null,
  hidden: false,
  ...over,
});

describe('SpacePickerDialog filtering & folder tabs', () => {
  const destinations: Vault[] = [
    mkVault('v-personal', 'Personal'),
    mkVault('v-ideas', 'Side Project Ideas', { pinned_at: 100 }),
    mkVault('v-family', 'Family Chat', { members: 3 }),
    mkVault('v-work', 'Work Notes', { members: 4, pinned_at: 200 }),
  ];
  const folders: ChatFolder[] = [
    { id: 'f-eng', name: 'Engineering', vaultIds: ['v-work', 'v-ideas'] },
    { id: 'f-empty', name: 'Empty Folder', vaultIds: ['v-missing'] },
  ];

  it('builds folder tabs hiding empty custom folders and omits Shared/Personal when only one kind exists', () => {
    const tabs = buildSpacePickerFolders(destinations, folders);
    expect(tabs).toEqual([
      { id: BUILTIN_ALL, label: 'All', count: 4 },
      { id: BUILTIN_SHARED, label: 'Shared', count: 2 },
      { id: BUILTIN_PERSONAL, label: 'Personal', count: 2 },
      { id: 'f-eng', label: 'Engineering', count: 2 },
    ]);

    const personalOnlyTabs = buildSpacePickerFolders([destinations[0], destinations[1]], folders);
    expect(personalOnlyTabs).toEqual([
      { id: BUILTIN_ALL, label: 'All', count: 2 },
      { id: 'f-eng', label: 'Engineering', count: 1 },
    ]);
  });

  it('filters by folder and case-insensitive search while sorting most-recently-pinned spaces first', () => {
    // v-ideas (pinned_at 100) precedes v-work (pinned_at 200) in input, so most-recently-pinned must come first.
    const allOrdered = filterSpacePickerDestinations(destinations, BUILTIN_ALL, folders, '');
    expect(allOrdered.slice(0, 2).map((v) => v.id)).toEqual(['v-work', 'v-ideas']);

    const inEng = filterSpacePickerDestinations(destinations, 'f-eng', folders, '');
    expect(inEng.map((v) => v.id)).toEqual(['v-work', 'v-ideas']);

    const searched = filterSpacePickerDestinations(destinations, BUILTIN_ALL, folders, 'family');
    expect(searched.map((v) => v.id)).toEqual(['v-family']);

    const combined = filterSpacePickerDestinations(destinations, BUILTIN_SHARED, folders, 'work');
    expect(combined.map((v) => v.id)).toEqual(['v-work']);
  });

  it('handles 150+ spaces cleanly when filtering by query and folder', () => {
    const many: Vault[] = Array.from({ length: 150 }, (_, i) =>
      mkVault(`v-${i}`, `Project Space ${String(i).padStart(3, '0')}`, {
        members: i % 3 === 0 ? 3 : 1,
        pinned_at: i === 120 ? 500 : i === 42 ? 900 : null,
      }),
    );
    const all = filterSpacePickerDestinations(many, BUILTIN_ALL, [], '');
    expect(all).toHaveLength(150);
    expect(all.slice(0, 2).map((v) => v.id)).toEqual(['v-42', 'v-120']);

    const narrowed = filterSpacePickerDestinations(many, BUILTIN_SHARED, [], '120');
    expect(narrowed.map((v) => v.id)).toEqual(['v-120']);
  });
});
