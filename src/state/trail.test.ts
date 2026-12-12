import { describe, expect, it } from 'vitest';
import { note, plainError, plainPage, plainRequest, trail } from './trail';

describe('the trail kept for a report', () => {
  it('names pages without search words, whole IDs or a public link’s key', () => {
    expect(plainPage('/journal', '?q=secret+plan&type=todo&vault=0f8fad5b-d9cb-469f-a165-70867728950e')).toBe('/journal?q=…&type=todo&vault=0f8fad5b…');
    expect(plainPage('/journal/0f8fad5b-d9cb-469f-a165-70867728950e')).toBe('/journal/0f8fad5b…');
    expect(plainPage('/s/abcDEF')).toBe('/s/…');
    expect(plainPage('/join/secret-invite-token')).toBe('/join/…');
    expect(plainRequest('/join/secret-invite-token')).toBe('/join/…');
    expect(plainPage('/pair', '?code=ABCD')).toBe('/pair?code=…');
    expect(plainRequest('/oauth/client?client_id=x')).toBe('/oauth/client');
  });

  it('keeps an error’s kind and place, not what it quotes', () => {
    const error = (() => {
      try {
        return JSON.parse('my "secret" diary');
      } catch (err) {
        return err;
      }
    })();
    const said = plainError(error);
    expect(said).toMatch(/^SyntaxError: /);
    expect(said).not.toMatch(/secret|diary/);
    expect(said).toMatch(/trail\.test\.ts/);
    expect(plainError('Mail ann@example.com at https://x.test/a?b=c')).toBe('Mail …@… at https://x.test/a?…');
    expect(plainError({ note: 'secret' })).toBe('');
  });

  it('holds the latest, each once', () => {
    note('page', '/a', 1000);
    note('page', '/a', 2000);
    for (const what of ['PUT /x', 'PUT /y', 'PUT /x']) note('request', what, 2500);
    expect(trail(5000).map((s) => s.what)).toEqual(['/a', 'PUT /y', 'PUT /x']);
    for (let i = 0; i < 80; i++) note('press', `button.b${i}`, 3000);
    const kept = trail(5000);
    expect(kept).toHaveLength(60);
    expect(kept.at(-1)).toEqual({ ago: 2, kind: 'press', what: 'button.b79' });
  });
});
