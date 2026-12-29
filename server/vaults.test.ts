import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import type { Vault } from '../src/domain/types';
import { rec, setup } from './testHarness';

const pin = { salt: 'c2FsdA==', hash: 'aGFzaA==', iterations: 300_000 };

function vaultApi() {
  const t = setup();
  const send = async (cookie: string, method: string, path: string, body: unknown) => {
    const res = await t.call(path, { method, body: JSON.stringify(body) }, cookie);
    return { status: res.status, vault: (await res.json()) as Vault };
  };
  return { ...t, create: (cookie: string, body: unknown) => send(cookie, 'POST', '/api/vaults', body), patch: (cookie: string, id: string, body: unknown) => send(cookie, 'PATCH', `/api/vaults/${id}`, body) };
}

/** Google Drive, noting each file taken out of it: to its trash, or erased. */
function driveGone() {
  const gone: string[] = [];
  const googleFetch = async (url: string, init?: RequestInit) => {
    const file = new URL(url).pathname.split('/files/')[1];
    if (init?.method === 'DELETE') gone.push(file.endsWith('/permissions/anyoneWithLink') ? `unlink ${file.split('/')[0]}` : `erase ${file}`);
    if (init?.method === 'PATCH' && init.body === '{"trashed":true}') gone.push(`trash ${file}`);
    return new Response(null, { status: 204 });
  };
  return { gone, googleFetch };
}

describe('vaults', () => {
  it('starts with an open default vault', async () => {
    const { signIn } = vaultApi();
    const { vaults } = await signIn('ann');
    expect(vaults[0]).toMatchObject({ lock: 'none', pin: null, hidden: false });
  });
  it('creates a private vault, with its owner as a member', async () => {
    const { signIn, create, call, advance } = vaultApi();
    const { cookie } = await signIn('ann');
    advance(1000);
    const { status, vault } = await create(cookie, { name: ' Secrets ', pin, hidden: true });
    expect(status).toBe(201);
    expect(vault).toMatchObject({ name: 'Secrets', lock: 'pin', pin, hidden: true, ai_access: 'off' });
    const me = (await (await call('/api/me', {}, cookie)).json()) as { vaults: Vault[] };
    expect(me.vaults.map((v) => v.name)).toEqual(['Personal', 'Diary', 'Quick notes', 'Secrets']);
  });
  it('accepts writes to a new vault', async () => {
    const { signIn, create, push } = vaultApi();
    const { cookie } = await signIn('ann');
    const { vault } = await create(cookie, { name: 'Work' });
    const [result] = await push(cookie, [{ id: 'a', vault_id: vault.id, updated_at: 1, deleted: false, seq: 0, payload: 'x' }]);
    expect(result.status).toBe('ok');
  });
  it('is deleted by its owner, for everyone in it, but never one the account comes with', async () => {
    const { signIn, create, push, pull, call } = vaultApi();
    const ann = await signIn('ann');
    const ben = await signIn('ben');
    const { vault } = await create(ann.cookie, { name: 'Bake club' });
    await push(ann.cookie, [{ id: 'cake', vault_id: vault.id, updated_at: 1, deleted: false, seq: 0, payload: 'x' }]);
    await call(`/api/vaults/${vault.id}/members`, { method: 'POST', body: JSON.stringify({ email: 'ben@example.com', role: 'editor' }) }, ann.cookie);
    const del = (cookie: string, id: string) => call(`/api/vaults/${id}`, { method: 'DELETE' }, cookie);
    expect((await del(ben.cookie, vault.id)).status).toBe(400);
    for (const own of ann.vaults) expect((await del(ann.cookie, own.id)).status).toBe(400);
    expect((await del(ann.cookie, vault.id)).status).toBe(200);
    expect((await del(ann.cookie, vault.id)).status).toBe(404);
    for (const who of [ann, ben]) {
      const me = (await (await call('/api/me', {}, who.cookie)).json()) as { vaults: Vault[] };
      expect(me.vaults.some((v) => v.id === vault.id)).toBe(false);
      expect((await pull(who.cookie)).records.some((r) => r.id === 'cake')).toBe(false);
    }
    const history = (await (await call('/api/settings-history', {}, ann.cookie)).json()) as { changes: { field: string; before: unknown }[] };
    expect(history.changes.find((c) => c.field === 'space_deleted')?.before).toBe('Bake club');
  });
  it('takes its own photos and files with it, from Drive when asked, and leaves those of entries moved out of it', async () => {
    const { gone, googleFetch } = driveGone();
    const t = setup({ googleFetch, clientSecret: 'shh' });
    const ann = await t.signIn('ann');
    const vault = ((await (await t.call('/api/vaults', { method: 'POST', body: JSON.stringify({ name: 'Trip' }) }, ann.cookie)).json()) as Vault).id;
    await t.db.prepare(`INSERT INTO drive_accounts (user_id, refresh_token, access_token, access_expires_at, connected_at) VALUES (?, 'r', 'tok', ?, 0)`).bind(ann.user.id, 10 ** 13).run();
    for (const [photo, file] of [['photo-stays-1', 'drive-a'], ['photo-goes-1', 'drive-b'], ['photo-once-1', 'drive-c'], ['demo-photo-1', '']])
      await t.db
        .prepare(`INSERT INTO attachments (id, owner_id, vault_id, drive_file_id, mime, size, created_at) VALUES (?, ?, ?, ?, 'image/jpeg', 1, 0)`)
        .bind(photo, ann.user.id, vault, file)
        .run();
    await t.push(ann.cookie, [rec(vault, 'beach', { payload: 'photo-stays-1' }), rec(vault, 'sunset', { payload: 'photo-goes-1' })]);
    // The beach entry moves to Personal; its photo's record stays with the space it was added in.
    await t.push(ann.cookie, [rec(ann.vault, 'beach', { payload: 'photo-stays-1', updated_at: 200 })]);
    await t.db.prepare(`UPDATE attachments SET erase = 1 WHERE id = 'photo-once-1'`).run();
    await t.db.prepare(`UPDATE attachments SET drive_link = 'https://drive.google.com/b' WHERE id = 'photo-goes-1'`).run();
    const res = await t.call(`/api/vaults/${vault}?files=1`, { method: 'DELETE' }, ann.cookie);
    expect(await res.json()).toEqual({ deleted: true, files: 2 });
    const left = await t.db.prepare(`SELECT id, vault_id FROM attachments ORDER BY id`).all<{ id: string; vault_id: string }>();
    expect(left.results).toEqual([{ id: 'photo-stays-1', vault_id: ann.vault }]);
    // To Drive's own trash, its link closed as it would still open it there; but what was ever in a view-once or disappearing entry goes for good.
    expect(gone).toEqual(['unlink drive-b', 'trash drive-b', 'erase drive-c']);
    expect((await t.db.prepare(`SELECT COUNT(*) AS n FROM drive_deletions`).first<{ n: number }>())?.n).toBe(0);
  });
  it('keeps what was read in photos that follow moved entries into a space with photo OCR on, Screen-Locked or not, and drops it where it is off', async () => {
    const t = setup();
    const ann = await t.signIn('ann');
    const space = async (body: object) => ((await (await t.call('/api/vaults', { method: 'POST', body: JSON.stringify(body) }, ann.cookie)).json()) as Vault).id;
    const trip = await space({ name: 'Trip' });
    const locked = await space({ name: 'Papers', pin });
    const quiet = await space({ name: 'Quiet', photo_ocr: false });
    for (const photo of ['photo-locked-1', 'photo-quiet-1']) {
      await t.db.prepare(`INSERT INTO attachments (id, owner_id, vault_id, drive_file_id, mime, size, created_at) VALUES (?, ?, ?, '', 'image/jpeg', 1, 0)`).bind(photo, ann.user.id, trip).run();
    }
    await t.push(ann.cookie, [rec(trip, 'a', { payload: 'photo-locked-1' }), rec(trip, 'b', { payload: 'photo-quiet-1' })]);
    await t.push(ann.cookie, [rec(locked, 'a', { payload: 'photo-locked-1', updated_at: 200 }), rec(quiet, 'b', { payload: 'photo-quiet-1', updated_at: 200 })]);
    for (const photo of ['photo-locked-1', 'photo-quiet-1']) {
      await t.db.prepare(`INSERT OR REPLACE INTO photo_vision (photo_id, vault_id, summary, labels, ocr, updated_at) VALUES (?, ?, 's', '[]', 'text', 1)`).bind(photo, trip).run();
    }
    expect((await t.call(`/api/vaults/${trip}`, { method: 'DELETE' }, ann.cookie)).status).toBe(200);
    const left = await t.db.prepare(`SELECT photo_id, vault_id FROM photo_vision ORDER BY photo_id`).all<{ photo_id: string; vault_id: string }>();
    expect(left.results).toEqual([{ photo_id: 'photo-locked-1', vault_id: locked }]);
  });
  it('never deletes another user’s Drive files when deleting a space with ?files=1', async () => {
    const { gone, googleFetch } = driveGone();
    const t = setup({ googleFetch, clientSecret: 'shh' });
    const ann = await t.signIn('ann');
    const ben = await t.signIn('ben');
    const annSpace = ((await (await t.call('/api/vaults', { method: 'POST', body: JSON.stringify({ name: 'Ann Trip' }) }, ann.cookie)).json()) as Vault).id;
    const benSpace = ((await (await t.call('/api/vaults', { method: 'POST', body: JSON.stringify({ name: 'Ben Trip' }) }, ben.cookie)).json()) as Vault).id;
    await t.call(`/api/vaults/${benSpace}/members`, { method: 'POST', body: JSON.stringify({ email: 'ann@example.com', role: 'editor' }) }, ben.cookie);
    for (const u of [ann, ben]) {
      await t.db.prepare(`INSERT INTO drive_accounts (user_id, refresh_token, access_token, access_expires_at, connected_at) VALUES (?, 'r', 'tok', ?, 0)`).bind(u.user.id, 10 ** 13).run();
    }
    await t.db.prepare(`INSERT INTO attachments (id, owner_id, vault_id, drive_file_id, mime, size, created_at) VALUES ('ann-photo-1', ?, ?, 'drive-ann', 'image/jpeg', 1, 0)`).bind(ann.user.id, annSpace).run();
    await t.db.prepare(`INSERT INTO attachments (id, owner_id, vault_id, drive_file_id, mime, size, created_at) VALUES ('ben-photo-1', ?, ?, 'drive-ben', 'image/jpeg', 1, 0)`).bind(ben.user.id, benSpace).run();
    await t.push(ann.cookie, [rec(annSpace, 'trip', { payload: 'ann-photo-1' })]);
    // Ann moves the entry into Ben's space, then deletes Ann's space: the attachment moves to Ben's space with owner_id = Ann.
    await t.push(ann.cookie, [rec(benSpace, 'trip', { payload: 'ann-photo-1', updated_at: 200 })]);
    expect((await t.call(`/api/vaults/${annSpace}`, { method: 'DELETE' }, ann.cookie)).status).toBe(200);
    // Ben deletes his space with ?files=1: only Ben's Drive file is deleted, never Ann's.
    const res = await t.call(`/api/vaults/${benSpace}?files=1`, { method: 'DELETE' }, ben.cookie);
    expect(await res.json()).toEqual({ deleted: true, files: 1 });
    expect(gone).toEqual(['trash drive-ben']);
    expect((await t.db.prepare(`SELECT COUNT(*) AS n FROM drive_deletions`).first<{ n: number }>())?.n).toBe(0);
  });
  it('rejects invalid input', async () => {
    const { signIn, create, patch } = vaultApi();
    const { cookie, vault } = await signIn('ann');
    expect((await create(cookie, {})).status).toBe(400);
    expect((await create(cookie, { name: '   ' })).status).toBe(400);
    expect((await create(cookie, { name: 'x'.repeat(81) })).status).toBe(400);
    expect((await create(cookie, { name: 'A', pin: { salt: 'x' } })).status).toBe(400);
    expect((await create(cookie, { name: 'A', pin: { ...pin, iterations: 5 } })).status).toBe(400);
    expect((await patch(cookie, vault, { hidden: 'yes' })).status).toBe(400);
  });
  it('cannot be hidden without a PIN', async () => {
    const { signIn, create, patch } = vaultApi();
    const { cookie } = await signIn('ann');
    const { vault } = await create(cookie, { name: 'A', hidden: true });
    expect(vault.hidden).toBe(false);
    expect((await patch(cookie, vault.id, { hidden: true })).vault.hidden).toBe(false);
  });
  it('sets, changes and removes a PIN', async () => {
    const { signIn, create, patch } = vaultApi();
    const { cookie } = await signIn('ann');
    const { vault } = await create(cookie, { name: 'A' });
    expect((await patch(cookie, vault.id, { pin, hidden: true })).vault).toMatchObject({ lock: 'pin', pin, hidden: true });
    expect((await patch(cookie, vault.id, { name: 'B' })).vault).toMatchObject({ name: 'B', lock: 'pin', pin, hidden: true });
    expect((await patch(cookie, vault.id, { pin: null })).vault).toMatchObject({ lock: 'none', pin: null, hidden: false });
  });
  it('turns off AI access when a vault becomes private', async () => {
    const { signIn, create, patch } = vaultApi();
    const { cookie } = await signIn('ann');
    const { vault } = await create(cookie, { name: 'A' });
    expect((await patch(cookie, vault.id, { ai_access: 'write' })).vault.ai_access).toBe('write');
    expect((await patch(cookie, vault.id, { pin })).vault).toMatchObject({ ai_access: 'off', ai_access_override: null });
  });
  it('sets AI access on open and non-encrypted private vaults, never encrypted ones', async () => {
    const { signIn, create, patch } = vaultApi();
    const { cookie, vault: personal } = await signIn('ann');
    expect((await patch(cookie, personal, { ai_access: 'read' })).vault).toMatchObject({ ai_access: 'read', ai_access_override: 'read' });
    expect((await patch(cookie, personal, { ai_access: 'everything' })).status).toBe(400);

    // A PIN-locked non-encrypted vault starts off and can be opted in explicitly.
    const { vault: diary } = await create(cookie, { name: 'Diary', pin });
    expect(diary).toMatchObject({ lock: 'pin', ai_access: 'off', ai_access_override: null });
    expect((await patch(cookie, diary.id, { ai_access: 'write' })).vault).toMatchObject({ lock: 'pin', ai_access: 'write', ai_access_override: 'write' });
    expect((await patch(cookie, diary.id, { ai_access: 'default' })).vault).toMatchObject({ lock: 'pin', ai_access: 'off', ai_access_override: null });

    // An end-to-end encrypted vault refuses AI access.
    const encryption = { version: 1, kdf: { name: 'argon2id', salt: 'c2FsdA==', memory: 19456, iterations: 2, parallelism: 1 }, wrapped: 'w', recovery: 'r' };
    const { vault: sealed } = await create(cookie, { name: 'Sealed', pin, encryption });
    expect(sealed).toMatchObject({ lock: 'pin', ai_access: 'off', ai_access_override: null });
    expect((await patch(cookie, sealed.id, { ai_access: 'read' })).status).toBe(400);
    expect((await patch(cookie, sealed.id, { ai_access: 'write' })).status).toBe(400);
  });
  it('applies the account default AI access to open vaults unless overridden', async () => {
    const { signIn, create, patch, call } = vaultApi();
    const { cookie, vault: personal } = await signIn('ann');
    const { vault: locked } = await create(cookie, { name: 'Secret', pin });
    expect((await create(cookie, { name: 'Initial Open' })).vault).toMatchObject({ ai_access: 'write', ai_access_override: null });
    await patch(cookie, personal, { ai_access: 'off' });

    const res = await call('/api/ai/settings', { method: 'PATCH', body: JSON.stringify({ default_access: 'read' }) }, cookie);
    expect(res.status).toBe(200);
    const updated = (await res.json()) as { default_access: string; vaults: Vault[] };
    expect(updated.default_access).toBe('read');
    expect(updated.vaults.find((v) => v.id === personal)).toMatchObject({ ai_access: 'off', ai_access_override: 'off' });
    expect(updated.vaults.find((v) => v.name === 'Diary')).toMatchObject({ ai_access: 'read', ai_access_override: null });
    expect(updated.vaults.find((v) => v.id === locked.id)).toMatchObject({ ai_access: 'off', ai_access_override: null });

    // A new open vault inherits the default; a new private one stays off.
    const { vault: work } = await create(cookie, { name: 'Work' });
    expect(work).toMatchObject({ ai_access: 'read', ai_access_override: null });
    const { vault: secret2 } = await create(cookie, { name: 'Secret 2', pin });
    expect(secret2).toMatchObject({ ai_access: 'off', ai_access_override: null });

    // Resetting an override falls back to the current account default.
    expect((await patch(cookie, personal, { ai_access: 'default' })).vault).toMatchObject({ ai_access: 'read', ai_access_override: null });
    expect((await call('/api/ai/settings', { method: 'PATCH', body: JSON.stringify({ default_access: 'bad' }) }, cookie)).status).toBe(400);
  });
  it('refuses to lock the default vault, but allows renaming it', async () => {
    const { signIn, patch } = vaultApi();
    const { cookie, vault } = await signIn('ann');
    expect((await patch(cookie, vault, { pin })).status).toBe(400);
    expect((await patch(cookie, vault, { name: 'Everyday' })).vault.name).toBe('Everyday');
  });
  it('lets only the owner change a vault', async () => {
    const { db, signIn, create, patch, call } = vaultApi();
    const ann = await signIn('ann');
    const bob = await signIn('bob');
    const { vault } = await create(ann.cookie, { name: 'A' });
    expect((await patch(bob.cookie, vault.id, { name: 'stolen' })).status).toBe(404);
    db.raw.prepare(`INSERT INTO vault_members (vault_id, user_id, role) VALUES (?, ?, 'editor')`).run(vault.id, bob.user.id);
    // A member changes only their own lock.
    expect((await patch(bob.cookie, vault.id, { name: 'stolen' })).status).toBe(400);
    expect((await patch(bob.cookie, vault.id, { pin, ai_access: 'off' })).status).toBe(400);
    expect((await patch(bob.cookie, vault.id, { pin, hidden: true })).vault).toMatchObject({ name: 'A', lock: 'pin', pin, hidden: true });
    const of = async (cookie: string) => ((await (await call('/api/me', {}, cookie)).json()) as { vaults: Vault[] }).vaults.find((v) => v.id === vault.id);
    expect(await of(ann.cookie)).toMatchObject({ name: 'A', lock: 'none', pin: null, hidden: false });
    expect((await patch(bob.cookie, vault.id, { pin: null })).vault).toMatchObject({ lock: 'none', pin: null, hidden: false });
  });
  it('requires a session', async () => {
    const { call } = vaultApi();
    expect((await call('/api/vaults', { method: 'POST', body: '{"name":"A"}' })).status).toBe(401);
  });
  it('accepts a client-generated vault id idempotently and rejects collisions or reserved prefixes', async () => {
    const { signIn, create } = vaultApi();
    const ann = await signIn('ann');
    const bob = await signIn('bob');
    const id = 'offline-vault-1234';
    const first = await create(ann.cookie, { id, name: 'Travel' });
    expect(first.status).toBe(201);
    expect(first.vault.id).toBe(id);
    // Retrying the same create for the same owner is idempotent.
    const retry = await create(ann.cookie, { id, name: 'Travel' });
    expect(retry.status).toBe(201);
    expect(retry.vault.id).toBe(id);
    // Another user cannot take an existing ID, and reserved prefixes are rejected (except own quick notes vault).
    expect((await create(bob.cookie, { id, name: 'Stolen' })).status).toBe(409);
    expect((await create(ann.cookie, { id: 'vault-spoof', name: 'Bad' })).status).toBe(400);
    expect((await create(ann.cookie, { id: 'diary-spoof', name: 'Bad' })).status).toBe(400);
    expect((await create(ann.cookie, { id: 'notes-spoof', name: 'Bad' })).status).toBe(400);
    expect((await create(ann.cookie, { id: `notes-${bob.user.id}`, name: 'Bad' })).status).toBe(400);
    expect((await create(ann.cookie, { id: 'reports-spoof', name: 'Bad' })).status).toBe(400);
    // Legacy sessions without a quick-notes vault can create their own notes-<userId> vault idempotently.
    const ownQuick = await create(ann.cookie, { id: `notes-${ann.user.id}`, name: 'Quick notes' });
    expect(ownQuick.status).toBe(201);
    expect(ownQuick.vault.id).toBe(`notes-${ann.user.id}`);
  });
  it('decrypt-cards ignores absent local-only rows without seq while still rejecting stale synced seqs with 409', async () => {
    const { signIn, create, call, push } = vaultApi();
    const ann = await signIn('ann');
    const enc = { version: 1, kdf: { name: 'argon2id', salt: 'c2FsdHNhbHQ=', iterations: 1, memory: 8192, parallelism: 1 }, wrapped: 'w', recovery: 'r' };
    const { vault } = await create(ann.cookie, { name: 'Secret', encryption: enc });
    const [pushed] = await push(ann.cookie, [{ id: 'c1', vault_id: vault.id, updated_at: 1000, deleted: false, seq: 0, payload: 'e1:cipher' }]);
    expect(pushed.status).toBe('ok');
    const seq = pushed.status === 'ok' ? pushed.seq : 0;

    // A stale seq still returns 409.
    const stale = await call(
      `/api/vaults/${vault.id}/decrypt-cards`,
      { method: 'POST', body: JSON.stringify({ records: [{ id: 'c1', payload: '{"title":"plain"}', updated_at: 2000, seq: seq + 99 }] }) },
      ann.cookie,
    );
    expect(stale.status).toBe(409);

    // Extra unsynced local-only rows (seq: 0 from mobile or omitted seq) do not fail a valid decrypt batch.
    const ok = await call(
      `/api/vaults/${vault.id}/decrypt-cards`,
      {
        method: 'POST',
        body: JSON.stringify({
          records: [
            { id: 'c1', payload: '{"title":"plain"}', updated_at: 2000, seq },
            { id: 'local-blank-mobile', payload: '{"title":""}', updated_at: 2000, seq: 0 },
            { id: 'local-blank', payload: '{"title":""}', updated_at: 2000 },
          ],
        }),
      },
      ann.cookie,
    );
    expect(ok.status).toBe(200);
    expect(await ok.json()).toMatchObject({ ok: true, count: 1 });
  });
  it('migration 0063 upgrades off default for open spaces while respecting overrides and locked spaces', async () => {
    const { db, signIn, create, patch, call } = vaultApi();
    const { cookie, user, vault: personal } = await signIn('ann');
    const { vault: openDefault } = await create(cookie, { name: 'Open' });
    const { vault: openOverride } = await create(cookie, { name: 'Explicit Off', ai_access: 'off' });
    const { vault: locked } = await create(cookie, { name: 'Secret', pin });
    // Simulate a legacy account still on default_access = 'off'.
    await call('/api/ai/settings', { method: 'PATCH', body: JSON.stringify({ default_access: 'off' }) }, cookie);
    await patch(cookie, openOverride.id, { ai_access: 'off' });

    const migrationSql = readFileSync(new URL('../migrations/0063_ai_default_write.sql', import.meta.url), 'utf8');
    db.raw.exec(migrationSql);

    const me = (await (await call('/api/me', {}, cookie)).json()) as { vaults: Vault[] };
    expect(me.vaults.find((v) => v.id === personal)).toMatchObject({ ai_access: 'write', ai_access_override: null });
    expect(me.vaults.find((v) => v.id === openDefault.id)).toMatchObject({ ai_access: 'write', ai_access_override: null });
    expect(me.vaults.find((v) => v.id === openOverride.id)).toMatchObject({ ai_access: 'off', ai_access_override: 'off' });
    expect(me.vaults.find((v) => v.id === locked.id)).toMatchObject({ ai_access: 'off', ai_access_override: null });
    const apps = (await (await call('/api/ai/apps', {}, cookie)).json()) as { default_access: string };
    expect(apps.default_access).toBe('write');
    expect(user.id).toBeTruthy();
  });
});
