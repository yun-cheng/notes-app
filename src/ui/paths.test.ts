import { describe, expect, it } from 'vitest';
import { FILES_PATH, libraryFilter, libraryPath, LINKS_PATH, PHOTOS_PATH, spacePath } from './paths';

describe('libraryPath', () => {
  it("leaves out the type and a todo status, which the Photos, Links and Files pages don't take", () => {
    expect(libraryPath(PHOTOS_PATH, { type: 'todo', status: 'open', tagId: 't1' })).toBe('/photos?tag=t1');
    expect(libraryPath(FILES_PATH, { type: 'stack' })).toBe('/files');
    expect(libraryFilter({ type: 'note', status: 'done', vaultId: 'v1' })).toEqual(expect.objectContaining({ type: undefined, status: undefined, vaultId: 'v1' }));
  });

  it("keeps Photos' own switch", () => {
    expect(libraryPath(PHOTOS_PATH, { type: 'todo' }, new URLSearchParams('show=videos'))).toBe('/photos?show=videos');
    expect(libraryPath(PHOTOS_PATH, {}, new URLSearchParams('fav=1'))).toBe('/photos?fav=1');
    expect(libraryPath(PHOTOS_PATH, { vaultId: 'v1' }, undefined, 'photos', true)).toBe('/photos?vault=v1&show=photos&fav=1');
    expect(libraryPath(FILES_PATH, { tagId: 't1' }, new URLSearchParams('kind=pdf'))).toBe('/files?tag=t1&kind=pdf');
    expect(libraryPath(LINKS_PATH, {}, new URLSearchParams('kind=pdf&show=videos'))).toBe('/links');
  });
});

describe('spacePath', () => {
  it('routes a space to its configured default layout, defaulting to the journal stream', () => {
    expect(spacePath({ id: 'v1', chat: null })).toBe('/journal?vault=v1');
    expect(spacePath({ id: 'v1', chat: { defaultLayout: 'list' } }, 'edited')).toBe('/journal?sort=edited&vault=v1');
    expect(spacePath({ id: 'cam', chat: { defaultLayout: 'photos' } })).toBe('/photos?vault=cam');
    expect(spacePath({ id: 'docs', chat: { defaultLayout: 'files' } })).toBe('/files?vault=docs');
    expect(spacePath({ id: 'trip', chat: { defaultLayout: 'map' } })).toBe('/map?vault=trip');
    expect(spacePath({ id: 'plan', chat: { defaultLayout: 'calendar' } })).toBe('/calendar?vault=plan');
    expect(spacePath({ id: 'road', chat: { defaultLayout: 'timeline' } })).toBe('/timeline?vault=road');
    expect(spacePath({ id: 'read', chat: { defaultLayout: 'links' } })).toBe('/links?vault=read');
    expect(spacePath({ id: 'work', chat: { defaultLayout: 'board' } })).toBe('/journal?vault=work&board=state');
  });
});
