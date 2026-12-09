import { describe, expect, it } from 'vitest';
import { setup } from './testHarness';

describe('a chat imported from Telegram', () => {
  it('stays marked as one when an app that doesn’t know the mark saves the space’s settings', async () => {
    const t = setup();
    const ann = await t.signIn('ann');
    const send = (method: string, path: string, body?: unknown) =>
      t.call(path, { method, ...(body === undefined ? {} : { body: JSON.stringify(body) }) }, ann.cookie);
    const telegram = { chat: '4001001', me: 'user1001' };
    const space = (await (await send('POST', '/api/vaults', { name: 'Hiking crew' })).json()) as { id: string };
    await send('PATCH', `/api/vaults/${space.id}`, { chat: { telegram } });
    await send('PATCH', `/api/vaults/${space.id}`, { chat: { archiveDoneDays: 7 } });
    await send('PATCH', `/api/vaults/${space.id}`, { chat: null });
    const row = t.db.raw.prepare('SELECT chat_settings FROM vaults WHERE id = ?').get(space.id) as { chat_settings: string };
    expect(JSON.parse(row.chat_settings)).toEqual({ telegram });
  });
});
