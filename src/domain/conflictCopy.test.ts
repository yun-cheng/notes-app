import { describe, expect, it } from 'vitest';
import { isConflictCopy, sameJson } from './conflictCopy';

describe('sameJson', () => {
  it('takes the same photo as each app writes it for the same', () => {
    const android = JSON.parse('{"content":[{"attrs":{"height":960.0,"id":"p","width":1280.0},"type":"photo"}],"type":"doc"}');
    const web = JSON.parse('{"type":"doc","content":[{"type":"photo","attrs":{"id":"p","width":1280,"height":960}}]}');
    expect(sameJson(android, web)).toBe(true);
    expect(sameJson({ a: 1, b: undefined }, { a: 1 })).toBe(true);
  });

  it('tells apart what does differ', () => {
    expect(sameJson({ a: 1 }, { b: 1 })).toBe(false);
    expect(sameJson({ a: 1 }, { a: 1, b: null })).toBe(false);
    expect(sameJson({ toString: 1 }, {})).toBe(false);
    expect(sameJson([1, 2], [2, 1])).toBe(false);
    expect(sameJson([], {})).toBe(false);
    expect(sameJson(null, {})).toBe(false);
    expect(sameJson('1', 1)).toBe(false);
  });
});

it('knows a conflict copy by its title', () => {
  expect(isConflictCopy({ title: 'Photo (conflict copy)' })).toBe(true);
  expect(isConflictCopy({ title: 'About a (conflict copy) here' })).toBe(false);
  expect(isConflictCopy({})).toBe(false);
});
