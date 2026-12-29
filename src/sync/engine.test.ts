import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createApp } from '../../server/app';
import { createTestDb } from '../../server/testDb';
import { Keyring } from '../crypto/keyring';
import type { JSONNode, TodoCard, Vault } from '../domain/types';
import { MemoryStore } from '../storage/memoryStore';
import { CardRepository } from '../storage/repository';
import { jsonCodec } from '../storage/types';
import { describeSync, syncSummary, SyncAuthExpired, SyncEngine, SyncHttpError, SyncOffline, type SyncTransport } from './engine';
import { httpTransport, setRequestAccount } from './http';
import { PUSH_LIMIT, type PullResponse, type PushResult, type SessionInfo, type SharedResponse } from './protocol';

const doc = (t: string): JSONNode => ({ type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: t }] }] });

let clock = 1000;
let ids = 0;

function createServer() {
  const db = createTestDb();
  const app = createApp({ verifyGoogle: async (c) => ({ sub: c, email: `${c}@x.y`, name: c }), now: () => 5 });
  const env = { DB: db, GOOGLE_CLIENT_ID: 'client' };
  const signIn = async (who: string) => {
    const res = await app.request('/api/auth/google', { method: 'POST', body: JSON.stringify({ credential: who }) }, env);
    return { info: (await res.json()) as SessionInfo, cookie: res.headers.get('set-cookie')!.split(';')[0] };
  };
  const transport = (cookie: string): SyncTransport & { online: boolean; pushes: number } => {
    const t = {
      online: true,
      pushes: 0,
      async push(records: never[]) {
        if (!t.online) throw new SyncOffline();
        t.pushes++;
        const res = await app.request('/api/sync/push', { method: 'POST', headers: { cookie }, body: JSON.stringify({ records }) }, env);
        if (res.status === 401) throw new SyncAuthExpired();
        return ((await res.json()) as { results: PushResult[] }).results;
      },
      async pull(since: number) {
        if (!t.online) throw new SyncOffline();
        const res = await app.request(`/api/sync/pull?since=${since}`, { headers: { cookie } }, env);
        if (res.status === 401) throw new SyncAuthExpired();
        return (await res.json()) as PullResponse;
      },
      async vaults() {
        if (!t.online) throw new SyncOffline();
        const res = await app.request('/api/me', { headers: { cookie } }, env);
        if (res.status === 401) throw new SyncAuthExpired();
        return ((await res.json()) as SessionInfo).vaults;
      },
      async shared() {
        if (!t.online) throw new SyncOffline();
        const res = await app.request('/api/shared', { headers: { cookie } }, env);
        if (res.status === 401) throw new SyncAuthExpired();
        return (await res.json()) as SharedResponse;
      },
      async createVault(input: Record<string, unknown>) {
        if (!t.online) throw new SyncOffline();
        const res = await app.request('/api/vaults', { method: 'POST', headers: { cookie }, body: JSON.stringify(input) }, env);
        if (res.status === 401) throw new SyncAuthExpired();
        if (!res.ok) throw new SyncHttpError(res.status, await res.text());
        return (await res.json()) as Vault;
      },
      async updateVault(id: string, changes: Record<string, unknown>) {
        if (!t.online) throw new SyncOffline();
        const res = await app.request(`/api/vaults/${encodeURIComponent(id)}`, { method: 'PATCH', headers: { cookie }, body: JSON.stringify(changes) }, env);
        if (res.status === 401) throw new SyncAuthExpired();
        if (!res.ok) throw new SyncHttpError(res.status, await res.text());
        return (await res.json()) as Vault;
      },
      async updateAiDefaultAccess(default_access: 'off' | 'read' | 'write') {
        if (!t.online) throw new SyncOffline();
        const res = await app.request('/api/ai/settings', { method: 'PATCH', headers: { cookie }, body: JSON.stringify({ default_access }) }, env);
        if (res.status === 401) throw new SyncAuthExpired();
        return (await res.json()) as { default_access: 'off' | 'read' | 'write'; vaults: Vault[] };
      },
    };
    return t;
  };
  return { signIn, transport, app, env, db };
}

async function createDevice(vaults: Vault[], transport: SyncTransport & { online?: boolean }, mainVault?: string) {
  const store = new MemoryStore();
  await store.putVaults(vaults);
  const repo = new CardRepository(store, jsonCodec, () => clock++, () => `id-${++ids}`, undefined, mainVault);
  await repo.init();
  const engine = new SyncEngine(repo, transport, 0, () => clock);
  const cards = async () => Promise.all((await store.listCards()).map((r) => repo.decode(r)));
  const titles = async () => (await cards()).filter((c) => !c.deleted).map((c) => c.title).sort();
  return { store, repo, engine, cards, titles, transport };
}

async function twoDevices() {
  const server = createServer();
  const { info, cookie } = await server.signIn('ann');
  const phone = await createDevice(info.vaults, server.transport(cookie));
  const mac = await createDevice(info.vaults, server.transport(cookie));
  return { server, phone, mac, cookie, info };
}

beforeEach(() => {
  clock = 1000;
  ids = 0;
});

describe('syncing between two devices', () => {
  it('carries new cards, edits and deletes across', async () => {
    const { phone, mac } = await twoDevices();
    const card = await phone.repo.createNote({ title: 'Plan' });
    await phone.engine.sync();
    await mac.engine.sync();
    expect(await mac.titles()).toEqual(['Plan']);

    await mac.repo.update(card.id, { title: 'Plan v2' });
    await mac.engine.sync();
    await phone.engine.sync();
    expect(await phone.titles()).toEqual(['Plan v2']);

    await phone.repo.setDeleted(card.id, true);
    await phone.engine.sync();
    await mac.engine.sync();
    expect(await mac.titles()).toEqual([]);
    expect(phone.engine.getStatus()).toMatchObject({ state: 'idle', pending: 0 });
  });

  it('settles with nothing left to send and sends nothing when idle', async () => {
    const { phone } = await twoDevices();
    await phone.repo.createNote({ title: 'x' });
    await phone.engine.sync();
    const before = (phone.transport as unknown as { pushes: number }).pushes;
    await phone.engine.sync();
    expect((phone.transport as unknown as { pushes: number }).pushes).toBe(before);
    expect(await phone.repo.pushable()).toEqual([]);
  });

  it('handles more cards than fit in one push', async () => {
    const { phone, mac } = await twoDevices();
    await Promise.all(Array.from({ length: PUSH_LIMIT * 2 + 3 }, (_, i) => phone.repo.createNote({ title: `n${i}` })));
    await phone.engine.sync();
    await mac.engine.sync();
    expect(await mac.titles()).toHaveLength(PUSH_LIMIT * 2 + 3);
    expect((phone.transport as unknown as { pushes: number }).pushes).toBe(3);
  });

  it('keeps cards in the same place when a second device signs in later', async () => {
    const { phone, mac } = await twoDevices();
    const entry = await phone.repo.createNote({ content: doc('from phone') });
    await phone.engine.sync();
    await mac.engine.sync();
    expect((await mac.cards()).find((c) => c.id === entry.id)?.vaultId).toBe(entry.vaultId);
  });

  it('does not upload notes that were opened but never written in', async () => {
    const { phone, mac } = await twoDevices();
    await phone.repo.createNote();
    await phone.engine.sync();
    await mac.engine.sync();
    expect(await mac.cards()).toEqual([]);
    expect(phone.engine.getStatus().pending).toBe(0);
  });

  it('leaves such a note out of what waits to be sent, so the badge says Synced', async () => {
    const { phone } = await twoDevices();
    const blank = await phone.repo.createNote();
    const written = await phone.repo.createNote({ title: 'Plan' });
    expect(await phone.repo.waiting([blank.id, written.id])).toEqual([written.id]);
    await phone.engine.sync();
    expect(await phone.repo.waiting([blank.id])).toEqual([]);
  });
});

describe('conflicts', () => {
  async function bothEdit(olderOn: 'phone' | 'mac') {
    const t = await twoDevices();
    const card = await t.phone.repo.createNote({ title: 'Base' });
    await t.phone.engine.sync();
    await t.mac.engine.sync();
    const first = olderOn === 'phone' ? t.phone : t.mac;
    const second = olderOn === 'phone' ? t.mac : t.phone;
    await first.repo.update(card.id, { content: doc('older edit') });
    await second.repo.update(card.id, { content: doc('newer edit') });
    return { ...t, first, second, card };
  }

  it('keeps the newest as the card and the other as a copy when the newer side pushes second', async () => {
    const { first, second, card } = await bothEdit('phone');
    await first.engine.sync();
    await second.engine.sync();
    await first.engine.sync();
    for (const device of [first, second]) {
      const cards = await device.cards();
      expect(cards.find((c) => c.id === card.id)?.content).toEqual(doc('newer edit'));
      const copy = cards.find((c) => c.title === 'Base (conflict copy)');
      expect(copy?.content).toEqual(doc('older edit'));
    }
  });

  it('keeps the other side of a conflict on a later page as a copy, with its pages', async () => {
    const t = await twoDevices();
    const card = await t.phone.repo.createNote({ title: 'Base', pages: [doc('page two')] });
    await t.phone.engine.sync();
    await t.mac.engine.sync();
    await t.phone.repo.update(card.id, { pages: [doc('older page edit')] });
    await t.mac.repo.update(card.id, { pages: [doc('newer page edit')] });
    await t.phone.engine.sync();
    await t.mac.engine.sync();
    await t.phone.engine.sync();
    for (const device of [t.phone, t.mac]) {
      const cards = await device.cards();
      expect(cards.find((c) => c.id === card.id)?.pages).toEqual([doc('newer page edit')]);
      expect(cards.find((c) => c.title === 'Base (conflict copy)')?.pages).toEqual([doc('older page edit')]);
    }
  });

  it('makes no copy of a Telegram message two devices each brought in, when only the order of its fields differs', async () => {
    const { phone, mac } = await twoDevices();
    const vaultId = (await phone.repo.createNote({ title: 'elsewhere' })).vaultId;
    const from = { id: 'telegram:user7', name: 'Kim' };
    const message = (content: JSONNode) => ({ id: 'tg-1', vaultId, createdAt: 5, content, author: from, telegram: { chat: '42', id: 9 } });
    await phone.repo.createNote(message({ type: 'doc', content: [{ type: 'photo', attrs: { id: 'p', width: 1280, height: 960 } }] }));
    await mac.repo.createNote(message({ content: [{ attrs: { height: 960, id: 'p', width: 1280 }, type: 'photo' }], type: 'doc' }));
    await phone.engine.sync();
    await mac.engine.sync();
    await phone.engine.sync();
    for (const device of [phone, mac]) expect((await device.cards()).filter((c) => c.title.includes('conflict'))).toEqual([]);
  });

  it('keeps who wrote the losing side on its copy', async () => {
    const { phone, mac } = await twoDevices();
    const from = { id: 'telegram:user7', name: 'Kim' };
    const card = await phone.repo.createNote({ title: 'Base', author: from });
    await phone.engine.sync();
    await mac.engine.sync();
    await phone.repo.update(card.id, { content: doc('one') });
    await mac.repo.update(card.id, { content: doc('two') });
    await phone.engine.sync();
    await mac.engine.sync();
    expect((await mac.cards()).find((c) => c.title === 'Base (conflict copy)')?.author).toEqual(from);
  });

  it('takes the server\'s version of a card it may no longer change, keeping what was typed as a copy of its own', async () => {
    const server = createServer();
    const ann = await server.signIn('ann');
    const bob = await server.signIn('bob');
    const annVault = ann.info.vaults[0].id;
    server.db.raw.prepare(`INSERT INTO vault_members (vault_id, user_id, role) VALUES (?, ?, 'editor')`).run(annVault, bob.info.user.id);
    const annPhone = await createDevice(ann.info.vaults, server.transport(ann.cookie));
    const card = await annPhone.repo.createNote({ title: 'Shared plan', vaultId: annVault });
    await annPhone.engine.sync();
    const bobTransport = server.transport(bob.cookie);
    const bobPhone = await createDevice(await bobTransport.vaults(), bobTransport, bob.info.vaults[0].id);
    await bobPhone.engine.sync();
    await bobPhone.repo.update(card.id, { content: doc('bob was here') });
    // Made a viewer before his edit went up.
    server.db.raw.prepare(`UPDATE vault_members SET role = 'viewer' WHERE vault_id = ? AND user_id = ?`).run(annVault, bob.info.user.id);
    await bobPhone.engine.sync();
    const cards = await bobPhone.cards();
    expect(cards.find((c) => c.id === card.id)?.content).not.toEqual(doc('bob was here'));
    const copy = cards.find((c) => c.title === 'Shared plan (conflict copy)');
    expect(copy?.content).toEqual(doc('bob was here'));
    expect(copy?.vaultId).toBe(bob.info.vaults[0].id);
    expect(bobPhone.engine.getStatus().pending).toBe(0);
  });

  it('reaches the same result when the newer side pushes first', async () => {
    const { first, second, card } = await bothEdit('phone');
    await second.engine.sync();
    await first.engine.sync();
    await second.engine.sync();
    for (const device of [first, second]) {
      const cards = await device.cards();
      expect(cards.find((c) => c.id === card.id)?.content).toEqual(doc('newer edit'));
      expect(cards.find((c) => c.title === 'Base (conflict copy)')?.content).toEqual(doc('older edit'));
      expect(cards).toHaveLength(2);
    }
    expect(first.engine.getStatus().pending).toBe(0);
    expect(second.engine.getStatus().pending).toBe(0);
  });

  it('keeps what was typed while a losing push was on its way', async () => {
    const { first, second, card } = await bothEdit('phone');
    await second.engine.sync();
    const push = first.transport.push.bind(first.transport);
    let typed = false;
    first.transport.push = async (records) => {
      const results = await push(records);
      if (!typed) await first.repo.update(card.id, { content: doc('typed since') });
      typed = true;
      return results;
    };
    await first.engine.sync();
    await second.engine.sync();
    for (const device of [first, second]) {
      const cards = await device.cards();
      expect(cards.find((c) => c.id === card.id)?.content).toEqual(doc('typed since'));
      expect(cards.find((c) => c.title === 'Base (conflict copy)')?.content).toEqual(doc('newer edit'));
    }
    expect(first.engine.getStatus().pending).toBe(0);
  });

  it('keeps an edit when the other device deleted the card', async () => {
    const { phone, mac } = await twoDevices();
    const card = await phone.repo.createNote({ title: 'Doc' });
    await phone.engine.sync();
    await mac.engine.sync();
    await mac.repo.update(card.id, { content: doc('important') });
    await phone.repo.setDeleted(card.id, true);
    await mac.engine.sync();
    await phone.engine.sync();
    await mac.engine.sync();
    const copy = (await mac.cards()).find((c) => c.title === 'Doc (conflict copy)');
    expect(copy?.deleted).toBe(false);
    expect(copy?.content).toEqual(doc('important'));
  });

  it('makes no copy when only a todo status or tag pin differs', async () => {
    const { phone, mac } = await twoDevices();
    const todo = await phone.repo.createTodo({ title: 'Call', due: '2026-11-10' });
    const tag = await phone.repo.createTag({ title: 'Work' });
    await phone.engine.sync();
    await mac.engine.sync();
    await phone.repo.update(todo.id, { status: 'done' });
    await mac.repo.update(todo.id, { due: '2026-12-01' });
    await phone.repo.update(tag.id, { pinned: true });
    await mac.repo.update(tag.id, { content: doc('edited description') });
    await phone.engine.sync();
    await mac.engine.sync();
    await phone.engine.sync();
    expect(await phone.cards()).toHaveLength(2);
    expect(((await phone.cards()).find((c) => c.id === todo.id) as TodoCard).due).toBe('2026-12-01');
  });

  it('makes no copy when a push is resent after its response was lost', async () => {
    const { phone, mac, server, cookie } = await twoDevices();
    const card = await phone.repo.createNote({ title: 'Once' });
    const record = (await phone.store.listDirty())[0];
    await server.transport(cookie).push([record] as never[]);
    await phone.engine.sync();
    await mac.engine.sync();
    expect(await phone.titles()).toEqual(['Once']);
    expect(await mac.titles()).toEqual(['Once']);
    expect((await phone.store.getCard(card.id))!.seq).toBeGreaterThan(0);
  });
});

describe('safety while syncing', () => {
  it('keeps an edit made while a push is in flight, and sends it too', async () => {
    const { phone, mac } = await twoDevices();
    const card = await phone.repo.createNote({ title: 'one' });
    const realPush = phone.transport.push.bind(phone.transport);
    let edited = false;
    phone.transport.push = async (records) => {
      const results = await realPush(records);
      if (!edited) {
        edited = true;
        await phone.repo.update(card.id, { title: 'two' });
      }
      return results;
    };
    await phone.engine.sync();
    await mac.engine.sync();
    expect(await phone.repo.pushable()).toEqual([]);
    expect(await phone.titles()).toEqual(['two']);
    expect(await mac.titles()).toEqual(['two']);
  });

  it('does not let a pull overwrite unpushed local changes', async () => {
    const { phone, mac } = await twoDevices();
    const card = await phone.repo.createNote({ title: 'Base' });
    await phone.engine.sync();
    await mac.engine.sync();
    await mac.repo.update(card.id, { title: 'remote' });
    await mac.engine.sync();
    await phone.repo.update(card.id, { title: 'local' });
    const page = await phone.transport.pull(0);
    await phone.repo.applyRemote(page.records);
    expect(await phone.titles()).toEqual(['local']);
  });

  it('holds changes offline and delivers them on reconnect', async () => {
    const { phone, mac } = await twoDevices();
    (phone.transport as { online: boolean }).online = false;
    await phone.repo.createNote({ title: 'On the train' });
    await phone.engine.sync();
    expect(phone.engine.getStatus()).toMatchObject({ state: 'offline', pending: 1 });
    (phone.transport as { online: boolean }).online = true;
    await phone.engine.sync();
    await mac.engine.sync();
    expect(await mac.titles()).toEqual(['On the train']);
  });

  it('stops and keeps local changes when the session ends', async () => {
    const { server, info } = await twoDevices();
    const device = await createDevice(info.vaults, server.transport('session=expired'));
    await device.repo.createNote({ title: 'Mine' });
    await device.engine.sync();
    expect(device.engine.getStatus()).toMatchObject({ state: 'expired', pending: 1 });
    expect(await device.titles()).toEqual(['Mine']);
  });

  it('reports refused records without blocking the rest', async () => {
    const { server, info, cookie } = await twoDevices();
    const other = await server.signIn('bob');
    const intruder = await createDevice(other.info.vaults, server.transport(other.cookie));
    await intruder.repo.createNote({ title: 'fine' });
    await intruder.store.putCards([{ id: 'x', vault_id: info.vaults[0].id, updated_at: 1, deleted: false, seq: 0, payload: JSON.stringify({ type: 'note', title: 'bad', content: doc('x'), tags: [], createdAt: 1 }) }]);
    await intruder.engine.sync();
    // Refused, then dropped from the device, since it is in a vault this account can't see.
    expect(intruder.engine.getStatus()).toMatchObject({ state: 'error', pending: 0 });
    expect(await intruder.titles()).toEqual(['fine']);
    expect(await server.transport(cookie).pull(0)).toMatchObject({ records: [] });
  });

  it('puts several pages of a long pull away at once', async () => {
    const { phone, mac } = await twoDevices();
    for (let i = 0; i < 450; i++) await mac.repo.createNote({ title: `n${i}` });
    await mac.engine.sync();
    const pulls = vi.spyOn(phone.transport, 'pull');
    const puts = vi.spyOn(phone.repo, 'applyRemote');
    await phone.engine.sync();
    expect(pulls.mock.calls.length).toBeGreaterThanOrEqual(3);
    expect(puts).toHaveBeenCalledTimes(1);
    expect((await phone.titles()).length).toBe(450);
  });

  it('runs one sync at a time and follows up when asked mid-run', async () => {
    const { phone } = await twoDevices();
    const spy = vi.spyOn(phone.transport, 'pull');
    await phone.repo.createNote({ title: 'x' });
    const first = phone.engine.sync();
    void phone.engine.sync();
    void phone.engine.sync();
    await first;
    expect(spy).toHaveBeenCalledTimes(2);
  });

  it('cancels a pending scheduled sync when sync() runs immediately', async () => {
    const server = createServer();
    const { info, cookie } = await server.signIn('ann');
    const store = new MemoryStore();
    await store.putVaults(info.vaults);
    const repo = new CardRepository(store, jsonCodec, () => clock++, () => `id-${++ids}`);
    await repo.init();
    const transport = server.transport(cookie);
    const engine = new SyncEngine(repo, transport, 50, () => clock);
    const spy = vi.spyOn(transport, 'pull');
    engine.schedule();
    await engine.sync();
    await new Promise((r) => setTimeout(r, 80));
    expect(spy).toHaveBeenCalledTimes(1);
  });
});

describe('vaults across devices', () => {
  it('brings a vault and its cards to another device', async () => {
    const { phone, mac, server, cookie } = await twoDevices();
    const res = await server.app.request('/api/vaults', { method: 'POST', headers: { cookie }, body: JSON.stringify({ name: 'Private' }) }, server.env);
    const vault = (await res.json()) as Vault;
    await phone.engine.sync();
    await phone.repo.createNote({ title: 'In private', vaultId: vault.id });
    await phone.engine.sync();
    await mac.engine.sync();
    expect((await mac.store.listVaults()).map((v) => v.name)).toContain('Private');
    expect((await mac.cards()).map((c) => c.vaultId)).toEqual([vault.id]);
    expect(mac.engine.getStatus()).toMatchObject({ state: 'idle', pending: 0 });
  });

  it('creates and updates a vault offline, writes entries into it, and syncs everything once back online', async () => {
    const { phone, mac, info } = await twoDevices();
    phone.transport.online = false;
    const vault = await phone.repo.createVaultLocal(info.user.id, { id: 'offline-vault-trip', name: 'Trip' });
    await phone.repo.updateVaultLocal(vault.id, { name: 'Kyoto Trip' });
    await phone.repo.createNote({ title: 'Book Shinkansen', vaultId: vault.id });
    await phone.engine.sync();
    expect(phone.engine.getStatus()).toMatchObject({ state: 'offline', pending: 2 });
    // Come back online: vault create flushes first, then the note pushes into it cleanly.
    phone.transport.online = true;
    await phone.engine.sync();
    expect(phone.engine.getStatus()).toMatchObject({ state: 'idle', pending: 0 });
    await mac.engine.sync();
    expect((await mac.store.listVaults()).find((v) => v.id === vault.id)?.name).toBe('Kyoto Trip');
    expect((await mac.cards()).map((c) => ({ title: c.title, vaultId: c.vaultId }))).toEqual([{ title: 'Book Shinkansen', vaultId: vault.id }]);
  });
});

describe('vaults the server refuses', () => {
  it('keeps a space made offline, and what was written in it, when the server refuses to make it', async () => {
    const server = createServer();
    const ann = await server.signIn('ann');
    const ben = await server.signIn('ben');
    // Ben already has a space with the ID Ann's phone picks, so the server refuses hers.
    await server.app.request('/api/vaults', { method: 'POST', headers: { cookie: ben.cookie }, body: JSON.stringify({ id: 'taken-space-id', name: 'Ben' }) }, server.env);
    const phone = await createDevice(ann.info.vaults, server.transport(ann.cookie));
    const vault = await phone.repo.createVaultLocal(ann.info.user.id, { id: 'taken-space-id', name: 'Trip' });
    await phone.repo.createNote({ title: 'Book Shinkansen', vaultId: vault.id });
    await phone.engine.sync();
    expect(phone.engine.getStatus().state).toBe('error');
    await phone.engine.sync();
    expect((await phone.store.listVaults()).map((v) => v.name)).toContain('Trip');
    expect(await phone.titles()).toEqual(['Book Shinkansen']);
  });

  it('says the sync failed when a change to a space is refused, and takes the server\'s version back', async () => {
    const { phone, info } = await twoDevices();
    await phone.engine.sync();
    const main = info.vaults.find((v) => v.id === `vault-${info.user.id}`)!;
    // The main space can't take a PIN.
    await phone.repo.updateVaultLocal(main.id, { pin: { salt: 'c2FsdA==', hash: 'aGFzaA==', iterations: 100_000 } });
    await phone.engine.sync();
    expect(phone.engine.getStatus().state).toBe('error');
    await phone.engine.sync();
    expect(phone.engine.getStatus().state).toBe('idle');
    expect((await phone.store.listVaults()).find((v) => v.id === main.id)?.lock).toBe('none');
  });

  it('cuts a long name made offline to what the server takes, so the space reaches it', async () => {
    const { phone, mac, info } = await twoDevices();
    const vault = await phone.repo.createVaultLocal(info.user.id, { id: 'offline-long-name', name: `  ${'🙂'.repeat(50)}  ` });
    await phone.engine.sync();
    expect(phone.engine.getStatus()).toMatchObject({ state: 'idle', pending: 0 });
    await mac.engine.sync();
    expect((await mac.store.listVaults()).find((v) => v.id === vault.id)?.name).toBe('🙂'.repeat(40));
  });

  it('keeps a space pinned before it reached the server', async () => {
    const { phone, mac, info } = await twoDevices();
    phone.transport.online = false;
    const vault = await phone.repo.createVaultLocal(info.user.id, { id: 'offline-vault-trip', name: 'Trip' });
    await phone.repo.updateVaultLocal(vault.id, { pinned_at: 1234, notify: { mode: 'replies' } });
    phone.transport.online = true;
    await phone.engine.sync();
    await phone.engine.sync();
    expect((await phone.store.listVaults()).find((v) => v.id === vault.id)?.pinned_at).toBe(1234);
    await mac.engine.sync();
    expect((await mac.store.listVaults()).find((v) => v.id === vault.id)?.pinned_at).toBe(1234);
  });
});

describe('separate accounts', () => {
  it('never shows one account the other\'s cards', async () => {
    const server = createServer();
    const ann = await server.signIn('ann');
    const bob = await server.signIn('bob');
    const a = await createDevice(ann.info.vaults, server.transport(ann.cookie));
    const b = await createDevice(bob.info.vaults, server.transport(bob.cookie));
    await a.repo.createNote({ title: 'Ann private' });
    await b.repo.createNote({ title: 'Bob private' });
    await a.engine.sync();
    await b.engine.sync();
    await a.engine.sync();
    expect(await a.titles()).toEqual(['Ann private']);
    expect(await b.titles()).toEqual(['Bob private']);
  });
});

describe('sharing', () => {
  async function annAndBen() {
    const server = createServer();
    const ann = await server.signIn('ann');
    const ben = await server.signIn('ben');
    const a = await createDevice(ann.info.vaults, server.transport(ann.cookie));
    const b = await createDevice(ben.info.vaults, server.transport(ben.cookie));
    const call = (cookie: string, method: string, path: string, body?: unknown) =>
      server.app.request(path, { method, headers: { cookie }, ...(body ? { body: JSON.stringify(body) } : {}) }, server.env);
    return { server, ann, ben, a, b, call };
  }

  it("brings in a vault's older cards when it is shared, and removes them when access ends", async () => {
    const { ann, ben, a, b, call } = await annAndBen();
    await a.repo.createNote({ title: 'Family recipe' });
    await a.engine.sync();
    await b.repo.createNote({ title: 'Ben note' });
    await b.engine.sync();
    expect(await b.titles()).toEqual(['Ben note']);

    const vault = ann.info.vaults[0].id;
    await call(ann.cookie, 'POST', `/api/vaults/${vault}/members`, { email: 'ben@x.y', role: 'viewer' });
    await b.engine.sync();
    expect(await b.titles()).toEqual(['Ben note', 'Family recipe']);
    expect((await b.store.listVaults()).find((v) => v.id === vault)?.role).toBe('viewer');

    await call(ann.cookie, 'DELETE', `/api/vaults/${vault}/members/${ben.info.user.id}`);
    await b.engine.sync();
    expect(await b.titles()).toEqual(['Ben note']);
    expect((await b.store.listVaults()).map((v) => v.id)).toEqual(ben.info.vaults.map((v) => v.id));
  });
  it('rescues unsynced offline edits as a conflict copy in the user’s own vault when removed from a shared space', async () => {
    const { ann, ben, a, b, call } = await annAndBen();
    const shared = ann.info.vaults[0].id;
    await call(ann.cookie, 'POST', `/api/vaults/${shared}/members`, { email: 'ben@x.y', role: 'editor' });
    const existing = await a.repo.createNote({ title: 'Shared plan', content: doc('v1') });
    await a.engine.sync();
    await b.engine.sync();

    // Ben writes a new note and edits the shared note while offline; meanwhile Ann removes him from the space.
    await b.repo.createNote({ title: 'Offline draft', content: doc('dont lose me'), vaultId: shared });
    await b.repo.update(existing.id, { content: doc('my offline edit') });
    await call(ann.cookie, 'DELETE', `/api/vaults/${shared}/members/${ben.info.user.id}`);

    await b.engine.sync();
    const rescued = (await b.cards()).filter((c) => !c.deleted);
    expect(rescued.map((c) => c.title).sort()).toEqual(['Offline draft (conflict copy)', 'Shared plan (conflict copy)']);
    expect(rescued.every((c) => c.vaultId === ben.info.vaults[0].id)).toBe(true);
    // The rescued copies sync cleanly to Ben's own space on the next sync.
    await b.engine.sync();
    expect(b.engine.getStatus()).toMatchObject({ state: 'idle', pending: 0 });
  });
  it('completes sync without wedging when rescuing dirty cards while the default vault is encrypted and locked', async () => {
    const { ann, ben, a, call, server } = await annAndBen();
    const shared = ann.info.vaults[0].id;
    await call(ann.cookie, 'POST', `/api/vaults/${shared}/members`, { email: 'ben@x.y', role: 'editor' });
    await a.repo.createNote({ title: 'Shared plan', content: doc('v1') });
    await a.engine.sync();

    const keyring = new Keyring();
    const store = new MemoryStore();
    const benDefault = ben.info.vaults[0].id;
    await store.putVaults(ben.info.vaults);
    const repo = new CardRepository(store, keyring, () => clock++, () => `id-${++ids}`, undefined, benDefault);
    await repo.init();
    const engine = new SyncEngine(repo, server.transport(ben.cookie), 10, () => clock);
    await engine.sync();

    await repo.createNote({ title: 'Offline draft', content: doc('unsynced'), vaultId: shared });
    // Mark Ben's own default space as encrypted in the keyring without unlocking its key.
    keyring.setVaults([{ ...ben.info.vaults[0], encryption: { version: 1, kdf: { name: 'argon2id', salt: 's', memory: 1, iterations: 1, parallelism: 1 }, wrapped: 'w', recovery: 'r' } }]);
    await call(ann.cookie, 'DELETE', `/api/vaults/${shared}/members/${ben.info.user.id}`);

    await engine.sync();
    expect(engine.getStatus().pending).toBe(0);
    await engine.sync();
    expect(engine.getStatus()).toMatchObject({ state: 'idle', pending: 0 });
  });
  it('rescues unsynced offline edits to an individually shared card when the share is revoked, and never leaks from a newly encrypted space', async () => {
    const { ann, ben, a, b, call } = await annAndBen();
    const sharedCard = await a.repo.createNote({ title: 'Collab', content: doc('v1') });
    await a.engine.sync();
    await call(ann.cookie, 'POST', `/api/cards/${sharedCard.id}/shares`, { email: 'ben@x.y', role: 'edit' });
    const room = ((await (await call(ann.cookie, 'POST', '/api/vaults', { name: 'Secret' })).json()) as Vault).id;
    await call(ann.cookie, 'POST', `/api/vaults/${room}/members`, { email: 'ben@x.y', role: 'editor' });
    const roomCard = await a.repo.createNote({ title: 'Private', content: doc('before'), vaultId: room });
    await a.engine.sync();
    await b.engine.sync();

    // Ben edits both offline; Ann revokes the card share AND encrypts `room`.
    await b.repo.update(sharedCard.id, { content: doc('ben offline edit') });
    await b.repo.update(roomCard.id, { content: doc('should not leak to default') });
    await call(ann.cookie, 'DELETE', `/api/cards/${sharedCard.id}/shares/user/${ben.info.user.id}`);
    const pin = { salt: 'c2FsdA==', hash: 'aGFzaA==', iterations: 300_000 };
    const encryption = { version: 1, kdf: { name: 'argon2id', salt: 'c2FsdA==', memory: 19456, iterations: 2, parallelism: 1 }, wrapped: 'd3JhcHBlZA==', recovery: 'cmVjb3Zlcnk=' };
    await call(ann.cookie, 'PATCH', `/api/vaults/${room}`, { pin, encryption });

    await b.engine.sync();
    const titles = (await b.cards()).filter((c) => !c.deleted).map((c) => c.title);
    expect(titles).toEqual(['Collab (conflict copy)']);
  });
  it('removes a card that someone moved to a vault this account is not in', async () => {
    const { ann, a, b, call } = await annAndBen();
    const shared = ann.info.vaults[0].id;
    await call(ann.cookie, 'POST', `/api/vaults/${shared}/members`, { email: 'ben@x.y', role: 'editor' });
    const own = ((await (await call(ann.cookie, 'POST', '/api/vaults', { name: 'Own' })).json()) as Vault).id;
    const card = await a.repo.createNote({ title: 'Moves away' });
    const back = await a.repo.createNote({ title: 'Moves and returns' });
    await a.repo.createNote({ title: 'Stays' });
    await a.engine.sync();
    await b.engine.sync();
    expect(await b.titles()).toEqual(['Moves and returns', 'Moves away', 'Stays']);

    await a.repo.moveToVault(card.id, own);
    await a.repo.moveToVault(back.id, own);
    await a.engine.sync();
    await a.repo.moveToVault(back.id, shared);
    await a.engine.sync();
    await b.repo.update(card.id, { title: 'Edited after it left' });
    await b.engine.sync();
    // The edit was refused, which this sync reports once; the card is gone, so the next has nothing left to fail.
    expect(await b.titles()).toEqual(['Moves and returns', 'Stays']);
    expect(b.engine.getStatus()).toMatchObject({ state: 'error', pending: 0 });
    await b.engine.sync();
    expect(b.engine.getStatus()).toMatchObject({ state: 'idle', pending: 0 });
    expect(await a.titles()).toEqual(['Moves and returns', 'Moves away', 'Stays']);

    // Nothing more to hear about once the cursor has passed the move.
    const cursor = await b.repo.getCursor();
    await b.engine.sync();
    expect(await b.repo.getCursor()).toBe(cursor);
  });
  it("syncs a single shared card and keeps new cards in the account's own vault", async () => {
    const { ann, ben, a, b, call } = await annAndBen();
    const card = await a.repo.createNote({ title: 'Recipe' });
    await a.repo.createNote({ title: 'Diary-ish' });
    await a.engine.sync();
    await call(ann.cookie, 'POST', `/api/cards/${card.id}/shares`, { email: 'ben@x.y', role: 'edit' });
    await b.engine.sync();
    expect(await b.titles()).toEqual(['Recipe']);
    expect(await b.store.getMeta('shared')).toEqual([{ card_id: card.id, role: 'edit', shared_by: 'ann' }]);

    await b.repo.update(card.id, { title: 'Recipe, improved' });
    await b.engine.sync();
    await a.engine.sync();
    expect(await a.titles()).toEqual(['Diary-ish', 'Recipe, improved']);
    const fresh = await b.repo.createNote({ title: 'Mine' });
    expect(fresh.vaultId).toBe(ben.info.vaults[0].id);
  });
  it('tells everyone in a vault which cards are shared into it, the sharer too', async () => {
    const { ann, a, b, call } = await annAndBen();
    const family = ((await (await call(ann.cookie, 'POST', '/api/vaults', { name: 'Family' })).json()) as Vault).id;
    await call(ann.cookie, 'POST', `/api/vaults/${family}/members`, { email: 'ben@x.y', role: 'viewer' });
    const card = await a.repo.createNote({ title: 'Trip plan' });
    await a.engine.sync();
    await call(ann.cookie, 'POST', `/api/cards/${card.id}/shares`, { vault_id: family, role: 'view' });
    await a.engine.sync();
    await b.engine.sync();
    const into = [{ card_id: card.id, vault_id: family }];
    expect(await a.store.getMeta('vaultShares')).toEqual(into);
    expect(await b.store.getMeta('vaultShares')).toEqual(into);
    expect(await b.titles()).toEqual(['Trip plan']);

    await call(ann.cookie, 'DELETE', `/api/cards/${card.id}/shares/vault/${family}`);
    await a.engine.sync();
    await b.engine.sync();
    expect(await a.store.getMeta('vaultShares')).toEqual([]);
    expect(await b.titles()).toEqual([]);
  });
});

describe('describeSync', () => {
  it('words each state', () => {
    const s = { lastSyncedAt: null };
    expect(describeSync({ ...s, state: 'idle', pending: 0 })).toBe('Synced');
    expect(describeSync({ ...s, state: 'idle', pending: 2 })).toBe('2 changes waiting');
    expect(describeSync({ ...s, state: 'offline', pending: 1 })).toBe('Offline, 1 change waiting');
    expect(describeSync({ ...s, state: 'expired', pending: 0 })).toBe('Sign in again to sync');
  });
});

describe('syncSummary', () => {
  const s = { pending: 0, lastSyncedAt: null };
  it('says Synced while only checking for news, and Syncing while changes go up', () => {
    expect(syncSummary({ ...s, state: 'syncing' }, 0).label).toBe('Synced');
    expect(syncSummary({ ...s, state: 'idle' }, 0).look).toBe('synced');
    expect(syncSummary({ ...s, state: 'syncing' }, 2)).toMatchObject({ look: 'sending', label: 'Syncing…', detail: 'Sending 2 changes to the server.' });
  });
  it('says what is waiting when sync is held up', () => {
    expect(syncSummary({ ...s, state: 'offline' }, 1).detail).toBe("1 change saved on this device will sync when you're back online.");
    expect(syncSummary({ ...s, state: 'error' }, 3)).toMatchObject({ look: 'trouble', label: 'Not synced' });
    expect(syncSummary({ ...s, state: 'expired' }, 0)).toMatchObject({ look: 'trouble', label: 'Sign in to sync' });
  });
});

describe('SyncEngine lifecycle & account isolation hardening', () => {
  it('aborts in-flight sync writes after start() cleanup and resumes cleanly on StrictMode remount', async () => {
    const origWindow = globalThis.window;
    const origDocument = globalThis.document;
    vi.stubGlobal('window', { addEventListener: () => {}, removeEventListener: () => {} });
    vi.stubGlobal('document', { visibilityState: 'visible', addEventListener: () => {}, removeEventListener: () => {} });
    try {
      const store = new MemoryStore();
      const repo = new CardRepository(store, jsonCodec);
      await repo.init();
      let resolveVaults!: (v: Vault[]) => void;
      let markVaultsCalled!: () => void;
      const vaultsCalled = new Promise<void>((r) => { markVaultsCalled = r; });
      let pullCalls = 0;
      const transport: SyncTransport = {
        push: async () => [],
        pull: async () => {
          pullCalls++;
          return { records: [], next: 1, more: false };
        },
        vaults: () => {
          markVaultsCalled();
          return new Promise<Vault[]>((r) => { resolveVaults = r; });
        },
        shared: async () => ({ cards: [] }),
      };
      const engine = new SyncEngine(repo, transport);
      const stop1 = engine.start();
      await vaultsCalled;
      // Unmount / account switch while vaults() is still in flight.
      stop1();
      resolveVaults([]);
      await engine.settled();
      // Stale run must NOT proceed to pull() or mutate the closed store.
      expect(pullCalls).toBe(0);

      // StrictMode remount on the same instance must run cleanly again.
      (transport as { vaults: () => Promise<Vault[]> }).vaults = async () => [];
      const stop2 = engine.start();
      await engine.settled();
      expect(pullCalls).toBe(1);
      stop2();
    } finally {
      vi.stubGlobal('window', origWindow);
      vi.stubGlobal('document', origDocument);
    }
  });

  it('catches IndexedDB failures during runOnce finalization without wedging state or throwing unhandled rejections', async () => {
    const store = new MemoryStore();
    const repo = new CardRepository(store, jsonCodec);
    await repo.init();
    const transport: SyncTransport = {
      push: async () => [],
      pull: async () => ({ records: [], next: 0, more: false }),
      vaults: async () => [],
      shared: async () => ({ cards: [] }),
    };
    const engine = new SyncEngine(repo, transport);
    const origPushable = repo.pushable.bind(repo);
    let calls = 0;
    repo.pushable = async (...args) => {
      calls++;
      if (calls === 2) throw new Error('DatabaseClosedError');
      return origPushable(...args);
    };
    await expect(engine.sync()).resolves.toBeUndefined();
    expect(engine.getStatus().state).toBe('error');
  });

  it('binds X-Account per transport so switching global requestAccount never mixes accounts in-flight', async () => {
    const origFetch = globalThis.fetch;
    const seenAccounts: Array<string | null> = [];
    vi.stubGlobal('fetch', async (_url: string, init?: RequestInit) => {
      const h = new Headers(init?.headers);
      seenAccounts.push(h.get('X-Account'));
      return new Response(JSON.stringify({ vaults: [], records: [], next: 0, more: false }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    });
    try {
      setRequestAccount('acct-A');
      const transportA = httpTransport(async () => 'dev-1', 'acct-A');
      // User switches to acct-B before transportA fires its next request.
      setRequestAccount('acct-B');
      await transportA.vaults();
      await transportA.pull(0);
      expect(seenAccounts).toEqual(['acct-A', 'acct-A']);
    } finally {
      setRequestAccount(null);
      vi.stubGlobal('fetch', origFetch);
    }
  });
});
