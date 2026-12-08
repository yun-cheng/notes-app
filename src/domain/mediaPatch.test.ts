import { describe, expect, it } from 'vitest';
import { patchEach, patchMediaAttrs, removePhotoFromCard } from './mediaPatch';
import type { JSONNode, NoteCard } from './types';

const doc = (...content: JSONNode[]): JSONNode => ({ type: 'doc', content });

const card = (content: JSONNode, pages?: JSONNode[]): NoteCard => ({
  id: 'c1',
  type: 'note',
  title: '',
  content,
  ...(pages ? { pages } : {}),
  tags: [],
  vaultId: 'v1',
  createdAt: 1,
  updatedAt: 1,
  deleted: false,
  seq: 0,
});

describe('patchMediaAttrs', () => {
  it('sets and clears favorite on a photo block without touching sibling photos', () => {
    const c = card(doc({ type: 'photo', attrs: { id: 'p1', width: 100, height: 80 } }, { type: 'photo', attrs: { id: 'p2' } }));
    const starred = patchMediaAttrs(c, 'p1', { favorite: true });
    expect(starred?.content?.content?.[0].attrs).toEqual({ id: 'p1', width: 100, height: 80, favorite: true });
    expect(starred?.content?.content?.[1].attrs).toEqual({ id: 'p2' });

    const unstarred = patchMediaAttrs({ ...c, content: starred!.content! }, 'p1', { favorite: false });
    expect(unstarred?.content?.content?.[0].attrs).toEqual({ id: 'p1', width: 100, height: 80 });
    expect('favorite' in (unstarred?.content?.content?.[0].attrs ?? {})).toBe(false);
  });

  it('updates video file blocks and media on extra pages', () => {
    const c = card(doc({ type: 'paragraph' }), [doc({ type: 'file', attrs: { id: 'v1', name: 'clip.mp4', mime: 'video/mp4', size: 100 } })]);
    const res = patchMediaAttrs(c, 'v1', { favorite: true, taken: '2026-05-01T14:30:00+08:00' });
    expect(res?.content).toBeUndefined();
    expect(res?.pages?.[0].content?.[0].attrs).toEqual({
      id: 'v1',
      name: 'clip.mp4',
      mime: 'video/mp4',
      size: 100,
      favorite: true,
      taken: '2026-05-01T14:30:00+08:00',
    });
  });

  it('returns null when nothing changes or the media ID is missing', () => {
    const c = card(doc({ type: 'photo', attrs: { id: 'p1', favorite: true } }));
    expect(patchMediaAttrs(c, 'p1', { favorite: true })).toBeNull();
    expect(patchMediaAttrs(c, 'missing', { favorite: true })).toBeNull();
  });

  it('removes a single inline photo block from a note without disturbing surrounding content', () => {
    const c = card(doc({ type: 'paragraph', content: [{ type: 'text', text: 'Keep me' }] }, { type: 'photo', attrs: { id: 'p1' } }, { type: 'photo', attrs: { id: 'p2' } }));
    const res = removePhotoFromCard(c, 'p1');
    expect(res?.content?.content).toHaveLength(2);
    expect(res?.content?.content?.[1].attrs?.id).toBe('p2');
    expect(removePhotoFromCard(c, 'missing')).toBeNull();
  });

  it('changes several in one patch, on the front and other pages, and counts them', () => {
    const c = card(doc({ type: 'photo', attrs: { id: 'p1' } }, { type: 'photo', attrs: { id: 'p2' } }), [doc({ type: 'photo', attrs: { id: 'p3' } })]);
    const { patch, changed } = patchEach(c, ['p1', 'p2', 'p3', 'missing'], (at, id) => patchMediaAttrs(at, id, { favorite: true }));
    expect(changed).toBe(3);
    expect(patch?.content?.content?.map((n) => n.attrs?.favorite)).toEqual([true, true]);
    expect(patch?.pages?.[0].content?.[0].attrs?.favorite).toBe(true);
    expect(patchEach(c, ['missing'], removePhotoFromCard)).toEqual({ patch: null, changed: 0 });
  });
});
