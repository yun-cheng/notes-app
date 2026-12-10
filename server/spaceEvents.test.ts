import { describe, expect, it } from 'vitest';
import type { SpaceEvent } from '../src/domain/spaceEvents';
import type { Vault } from '../src/domain/types';
import { people } from './testHarness';

describe("a space's events", () => {
  it('lists who made it, was added, joined, left or was removed, and its renaming, for its members only', async () => {
    const { ann, ben, send, signIn, json } = await people();
    const family = await json<Vault>(send(ann.cookie, 'POST', '/api/vaults', { name: 'Family' }));
    await send(ann.cookie, 'POST', `/api/vaults/${family.id}/members`, { email: 'ben@example.com', role: 'editor' });
    // A role changed and an invite not yet taken up make no line.
    await send(ann.cookie, 'POST', `/api/vaults/${family.id}/members`, { email: 'ben@example.com', role: 'viewer' });
    await send(ann.cookie, 'POST', `/api/vaults/${family.id}/members`, { email: 'cat@example.com', role: 'viewer' });
    const cat = await signIn('cat');
    await send(ann.cookie, 'PATCH', `/api/vaults/${family.id}`, { name: 'Home' });
    await send(cat.cookie, 'DELETE', `/api/vaults/${family.id}/members/${cat.user.id}`);
    await send(ann.cookie, 'DELETE', `/api/vaults/${family.id}/members/${ben.user.id}`);
    const { events } = await json<{ events: SpaceEvent[] }>(send(ann.cookie, 'GET', `/api/vaults/${family.id}/events`));
    const said = events.map((e) => [e.kind, e.actor.id, 'who' in e ? e.who.id : 'name' in e ? e.name : null]);
    expect(said).toEqual([
      ['created', ann.user.id, null],
      ['added', ann.user.id, ben.user.id],
      ['joined', cat.user.id, null],
      ['renamed', ann.user.id, 'Home'],
      ['left', cat.user.id, null],
      ['removed', ann.user.id, ben.user.id],
    ]);
    expect((await send(ben.cookie, 'GET', `/api/vaults/${family.id}/events`)).status).toBe(404);
  });
});
