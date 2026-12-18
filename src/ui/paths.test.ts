import { describe, expect, it } from 'vitest';
import { FILES_PATH, libraryFilter, libraryPath, LINKS_PATH, MAP_FOCUS_ZOOM, mapFocusIn, mapFocusPath, PHOTOS_PATH, sheetState, spacePath } from './paths';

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

describe('mapFocusPath / mapFocusIn', () => {
  it('encodes and parses a zoomed map target with optional entry and photo focus', () => {
    const url = mapFocusPath({ lat: 35.689487, lng: 139.691711 }, { cardId: 'c1', photoId: 'p1' });
    expect(url).toBe(`/map?lat=35.68949&lng=139.69171&z=${MAP_FOCUS_ZOOM}&focus=c1&photo=p1`);
    const parsed = mapFocusIn(new URLSearchParams(url.split('?')[1]));
    expect(parsed).toEqual({ lat: 35.68949, lng: 139.69171, zoom: MAP_FOCUS_ZOOM, cardId: 'c1', photoId: 'p1' });
  });

  it('clamps zoom and rejects invalid or missing coordinates', () => {
    expect(mapFocusIn(new URLSearchParams('lat=25.03&lng=121.56&z=99'))).toEqual({ lat: 25.03, lng: 121.56, zoom: 18, cardId: undefined, photoId: undefined });
    expect(mapFocusIn(new URLSearchParams('lat=25.03&lng=121.56'))).toEqual({ lat: 25.03, lng: 121.56, zoom: MAP_FOCUS_ZOOM, cardId: undefined, photoId: undefined });
    expect(mapFocusIn(new URLSearchParams('lat=95&lng=121.56'))).toBeNull();
    expect(mapFocusIn(new URLSearchParams('lat=0&lng=0'))).toBeNull();
    expect(mapFocusIn(new URLSearchParams('focus=c1'))).toBeNull();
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

describe('sheetState', () => {
  it('strips transient overlay markers from background location state while preserving other fields', () => {
    const note = { id: 'n1', type: 'note', deleted: false } as Parameters<typeof sheetState>[1];
    const loc = { pathname: '/journal', search: '?vault=v1', hash: '', state: { overlay: true, fromSpace: true }, key: 'k1' };
    const result = sheetState(loc, note, { edit: true });
    expect(result?.edit).toBe(true);
    expect(result?.background?.state).toEqual({ fromSpace: true });
    expect((result?.background?.state as Record<string, unknown>)?.overlay).toBeUndefined();

    const onlyOverlay = { pathname: '/journal', search: '', hash: '', state: { overlay: true }, key: 'k2' };
    expect(sheetState(onlyOverlay, note)?.background?.state).toBeNull();
  });
});
