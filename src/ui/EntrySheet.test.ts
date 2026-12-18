import { describe, expect, it } from 'vitest';
import { EMPTY_DOC, type NoteCard, type TodoCard } from '../domain/types';
import { buildDiscardPatch, isDiscardDirty } from './EntrySheet';

const base = {
  id: 'c1',
  vaultId: 'v1',
  createdAt: 100,
  updatedAt: 100,
  deleted: false,
  seq: 1,
  title: '',
  content: EMPTY_DOC,
  tags: [] as string[],
};

describe('EntrySheet discard helpers', () => {
  it('treats toggling waiting on a todo as dirty and restores waiting in the discard patch', () => {
    const opened: TodoCard = { ...base, type: 'todo', status: 'open', due: null, completedAt: null };
    const mutated: TodoCard = { ...opened, waiting: true };
    const toggledBack: TodoCard = { ...opened, waiting: false };
    expect(isDiscardDirty(mutated, opened)).toBe(true);
    expect(isDiscardDirty(toggledBack, opened)).toBe(false);
    expect(buildDiscardPatch(opened)).toMatchObject({ waiting: false });
  });

  it('treats clearing media/batch on a batched photo note as dirty and restores both in the discard patch', () => {
    const opened: NoteCard = { ...base, type: 'note', media: 'photo', batch: 'album-1' };
    const mutated: NoteCard = { ...opened, title: 'Caption', media: undefined, batch: undefined };
    expect(isDiscardDirty(mutated, opened)).toBe(true);
    expect(buildDiscardPatch(opened)).toMatchObject({ title: '', media: 'photo', batch: 'album-1' });
  });
});
