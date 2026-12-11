import { describe, expect, it } from 'vitest';
import { createApp } from '../../server/app';
import { createTestDb } from '../../server/testDb';
import { Keyring } from '../crypto/keyring';
import type { JSONNode, Vault } from '../domain/types';
import { MemoryStore } from '../storage/memoryStore';
import { CardRepository, isSealed } from '../storage/repository';
import { SyncAuthExpired, SyncEngine, SyncHttpError, SyncOffline, type SyncTransport } from './engine';
import type { PullResponse, PushResult, SessionInfo, SharedResponse } from './protocol';

const doc = (text: string): JSONNode => ({ type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text }] }] });
const PIN = { salt: 'c2FsdA==', hash: 'aGFzaA==', iterations: 300_000 };
const ENCRYPTION = { version: 1 as const, kdf: { name: 'argon2id' as const, salt: 'c2FsdA==', memory: 19456, iterations: 2, parallelism: 1 }, wrapped: 'd3JhcHBlZA==', recovery: 'cmVjb3Zlcnk=' };

/** Deterministic PRNG (Mulberry32) so any failing seed reproduces identically. */
function rng(seed: number) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const pick = <T>(rand: () => number, items: readonly T[]): T => items[Math.floor(rand() * items.length)];

interface SimDevice {
  name: string;
  userId: string;
  cookie: string;
  defaultVault: string;
  store: MemoryStore;
  keyring: Keyring;
  repo: CardRepository;
  engine: SyncEngine;
  transport: SyncTransport & { online: boolean };
}

async function createWorld(seed: number) {
  let clock = 10_000;
  let idSeq = 0;
  const db = createTestDb();
  const app = createApp({ verifyGoogle: async (c) => ({ sub: c, email: `${c}@x.y`, name: c }), now: () => clock });
  const env = { DB: db, GOOGLE_CLIENT_ID: 'client' };
  const call = (cookie: string, method: string, path: string, body?: unknown) =>
    app.request(path, { method, headers: { cookie }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) }, env);

  const signIn = async (who: string) => {
    const res = await app.request('/api/auth/google', { method: 'POST', body: JSON.stringify({ credential: who }) }, env);
    return { info: (await res.json()) as SessionInfo, cookie: res.headers.get('set-cookie')!.split(';')[0] };
  };

  const makeTransport = (cookie: string): SyncTransport & { online: boolean } => {
    const t = {
      online: true,
      async push(records: never[]) {
        if (!t.online) throw new SyncOffline();
        const res = await call(cookie, 'POST', '/api/sync/push', { records });
        if (res.status === 401) throw new SyncAuthExpired();
        return ((await res.json()) as { results: PushResult[] }).results;
      },
      async pull(since: number) {
        if (!t.online) throw new SyncOffline();
        const res = await call(cookie, 'GET', `/api/sync/pull?since=${since}`);
        if (res.status === 401) throw new SyncAuthExpired();
        return (await res.json()) as PullResponse;
      },
      async vaults() {
        if (!t.online) throw new SyncOffline();
        const res = await call(cookie, 'GET', '/api/me');
        if (res.status === 401) throw new SyncAuthExpired();
        return ((await res.json()) as SessionInfo).vaults;
      },
      async shared() {
        if (!t.online) throw new SyncOffline();
        const res = await call(cookie, 'GET', '/api/shared');
        if (res.status === 401) throw new SyncAuthExpired();
        return (await res.json()) as SharedResponse;
      },
      async createVault(input: Record<string, unknown>) {
        if (!t.online) throw new SyncOffline();
        const res = await call(cookie, 'POST', '/api/vaults', input);
        if (res.status === 401) throw new SyncAuthExpired();
        if (!res.ok) throw new SyncHttpError(res.status, await res.text());
        return (await res.json()) as Vault;
      },
      async updateVault(id: string, changes: Record<string, unknown>) {
        if (!t.online) throw new SyncOffline();
        const res = await call(cookie, 'PATCH', `/api/vaults/${encodeURIComponent(id)}`, changes);
        if (res.status === 401) throw new SyncAuthExpired();
        if (!res.ok) throw new SyncHttpError(res.status, await res.text());
        return (await res.json()) as Vault;
      },
    };
    return t;
  };

  const makeDevice = async (name: string, who: { info: SessionInfo; cookie: string }): Promise<SimDevice> => {
    const store = new MemoryStore();
    await store.putVaults(who.info.vaults);
    const keyring = new Keyring();
    keyring.setVaults(who.info.vaults);
    store.subscribeVaults((vs) => keyring.setVaults(vs));
    const defaultVault = who.info.vaults[0].id;
    const repo = new CardRepository(store, keyring, () => ++clock, () => `s${seed}-c${++idSeq}`, undefined, defaultVault);
    await repo.init();
    const transport = makeTransport(who.cookie);
    const engine = new SyncEngine(repo, transport, 0, () => clock);
    return { name, userId: who.info.user.id, cookie: who.cookie, defaultVault, store, keyring, repo, engine, transport };
  };

  const ann = await signIn('ann');
  const ben = await signIn('ben');
  const team = (await (await call(ann.cookie, 'POST', '/api/vaults', { name: 'Team' })).json()) as Vault;
  const secret = (await (await call(ann.cookie, 'POST', '/api/vaults', { name: 'Secret' })).json()) as Vault;
  const secretKey = await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, true, ['encrypt', 'decrypt']);

  const ann1 = await makeDevice('ann1', ann);
  const ann2 = await makeDevice('ann2', ann);
  const ben1 = await makeDevice('ben1', ben);
  await Promise.all([ann1.engine.sync(), ann2.engine.sync(), ben1.engine.sync()]);

  return {
    db,
    call,
    ann,
    ben,
    ann1,
    ann2,
    ben1,
    teamId: team.id,
    secretId: secret.id,
    secretKey,
    tick: () => ++clock,
  };
}

describe('state-machine feature interactions (sync × moves × encryption × permissions × shares)', () => {
  for (const seed of [1, 7, 13, 42, 99, 256, 1337, 2026]) {
    it(`preserves secrecy, access isolation, and convergence under randomized actions (seed ${seed})`, async () => {
      const rand = rng(seed);
      const w = await createWorld(seed);
      const { db, call, ann, ben, ann1, ann2, ben1, teamId, secretId, secretKey } = w;
      const devices = [ann1, ann2, ben1];
      let secretEncrypted = false;
      let secretMarkers = new Set<string>();
      const trace: string[] = [];

      const syncWithKeySync = async (d: SimDevice) => {
        // Keep keyring vault metadata synchronized with stored vaults before/after sync.
        d.keyring.setVaults(await d.store.listVaults());
        await d.engine.sync();
        d.keyring.setVaults(await d.store.listVaults());
      };

      const checkStepInvariants = async (step: number) => {
        const ctx = `seed=${seed} step=${step} last=${trace.slice(-5).join(' -> ')}`;
        // 1. Encrypted vaults never hold active card shares or public links on the server.
        const leakedShares = await db
          .prepare(
            `SELECT COUNT(*) AS n FROM card_shares s JOIN cards c ON c.id = s.card_id JOIN vaults v ON v.id = c.vault_id WHERE v.encryption IS NOT NULL`,
          )
          .first<{ n: number }>();
        expect(leakedShares?.n, `card_shares in encrypted vault (${ctx})`).toBe(0);
        const leakedLinks = await db
          .prepare(
            `SELECT COUNT(*) AS n FROM public_links l JOIN cards c ON c.id = l.card_id JOIN vaults v ON v.id = c.vault_id WHERE v.encryption IS NOT NULL`,
          )
          .first<{ n: number }>();
        expect(leakedLinks?.n, `public_links in encrypted vault (${ctx})`).toBe(0);

        // 2. Ben's default space never receives plaintext markers created while `secret` was encrypted.
        if (secretMarkers.size) {
          const benOwn = (await ben1.store.listCards()).filter((r) => r.vault_id === ben1.defaultVault);
          for (const rec of benOwn) {
            for (const marker of secretMarkers) {
              expect(rec.payload, `secret marker leaked into Ben's default vault (${ctx})`).not.toContain(marker);
            }
          }
        }
      };

      for (let step = 0; step < 60; step++) {
        w.tick();
        const op = Math.floor(rand() * 12);

        if (op === 0) {
          // Create a note or todo on a random device in an accessible writable vault.
          const d = pick(rand, devices);
          const vaults = (await d.store.listVaults()).filter(
            (v) => !v.withheld && (v.role ?? 'owner') !== 'viewer' && (!v.encryption || !!d.keyring.key(v.id)),
          );
          if (!vaults.length) continue;
          const v = pick(rand, vaults);
          const marker = v.id === secretId && secretEncrypted ? `TOPSECRET_${seed}_${step}` : `Note_${step}`;
          if (v.id === secretId && secretEncrypted) secretMarkers.add(marker);
          if (rand() < 0.3) {
            await d.repo.createTodo({ title: marker, content: doc(`body ${marker}`), vaultId: v.id });
          } else {
            await d.repo.createNote({ title: marker, content: doc(`body ${marker}`), vaultId: v.id });
          }
          trace.push(`${d.name}:create(${v.name})`);
        } else if (op === 1) {
          // Edit an existing readable non-deleted card.
          const d = pick(rand, devices);
          const all = await Promise.all((await d.store.listCards()).map((r) => d.repo.decode(r)));
          const editable = all.filter((c) => !c.deleted && !isSealed(c) && (!d.keyring.isEncrypted(c.vaultId) || !!d.keyring.key(c.vaultId)));
          if (!editable.length) continue;
          const c = pick(rand, editable);
          await d.repo.update(c.id, { content: doc(`edited by ${d.name} at ${step}`) });
          trace.push(`${d.name}:edit(${c.id})`);
        } else if (op === 2) {
          // Delete or restore a card.
          const d = pick(rand, devices);
          const all = await Promise.all((await d.store.listCards()).map((r) => d.repo.decode(r)));
          const candidates = all.filter((c) => !isSealed(c) && (!d.keyring.isEncrypted(c.vaultId) || !!d.keyring.key(c.vaultId)));
          if (!candidates.length) continue;
          const c = pick(rand, candidates);
          await d.repo.setDeleted(c.id, !c.deleted);
          trace.push(`${d.name}:${c.deleted ? 'restore' : 'delete'}(${c.id})`);
        } else if (op === 3) {
          // Move one of Ann's cards between Personal, Team, and Secret (when Secret is unlocked or plaintext).
          const d = pick(rand, [ann1, ann2]);
          const all = await Promise.all((await d.store.listCards()).map((r) => d.repo.decode(r)));
          const dests = [ann1.defaultVault, teamId, ...(secretEncrypted && !d.keyring.key(secretId) ? [] : [secretId])];
          const movable = all.filter((c) => !c.deleted && !isSealed(c) && dests.includes(c.vaultId));
          if (!movable.length) continue;
          const c = pick(rand, movable);
          const to = pick(rand, dests.filter((id) => id !== c.vaultId));
          if (!to) continue;
          // Moving a secret-marked card out of `secret` intentionally declassifies it.
          if (c.vaultId === secretId && to !== secretId) secretMarkers.delete(c.title);
          await d.repo.moveToVault(c.id, to);
          trace.push(`${d.name}:move(${c.id}->${to === teamId ? 'team' : to === secretId ? 'secret' : 'own'})`);
        } else if (op === 4) {
          // Change Ben's membership/role on Team or Secret.
          const targetVault = rand() < 0.65 ? teamId : secretId;
          const mode = pick(rand, ['editor', 'viewer', 'remove'] as const);
          if (mode === 'remove') {
            await call(ann.cookie, 'DELETE', `/api/vaults/${targetVault}/members/${ben.info.user.id}`);
          } else {
            await call(ann.cookie, 'POST', `/api/vaults/${targetVault}/members`, { email: 'ben@x.y', role: mode });
          }
          trace.push(`ann:member(${targetVault === teamId ? 'team' : 'secret'}:${mode})`);
        } else if (op === 5) {
          // Share or unshare one of Ann's plaintext cards directly with Ben, or create a public link.
          const rows = await db
            .prepare(`SELECT c.id FROM cards c JOIN vaults v ON v.id = c.vault_id WHERE c.deleted = 0 AND v.owner_id = ? AND v.encryption IS NULL`)
            .bind(ann.info.user.id)
            .all<{ id: string }>();
          if (!rows.results.length) continue;
          const cardId = pick(rand, rows.results).id;
          const action = pick(rand, ['edit', 'view', 'unshare', 'link'] as const);
          if (action === 'unshare') {
            await call(ann.cookie, 'DELETE', `/api/cards/${cardId}/shares/user/${ben.info.user.id}`);
          } else if (action === 'link') {
            await call(ann.cookie, 'POST', `/api/cards/${cardId}/links`, {});
          } else {
            await call(ann.cookie, 'POST', `/api/cards/${cardId}/shares`, { email: 'ben@x.y', role: action });
          }
          trace.push(`ann:share(${cardId}:${action})`);
        } else if (op === 6) {
          // Toggle E2E encryption on `secret` (following the real client flow: sync -> updateVault -> recodeVault -> sync).
          const wasOnline = ann1.transport.online;
          ann1.transport.online = true;
          await syncWithKeySync(ann1);
          if (!secretEncrypted) {
            await ann1.repo.updateVaultLocal(secretId, { pin: PIN, encryption: ENCRYPTION });
            ann1.keyring.setVaults(await ann1.store.listVaults());
            ann1.keyring.set(secretId, secretKey);
            ann2.keyring.set(secretId, secretKey);
            await ann1.repo.recodeVault(secretId);
            await syncWithKeySync(ann1);
            secretEncrypted = true;
            // All cards now in `secret` are encrypted on the server.
            const secretRows = await db.prepare(`SELECT payload FROM cards WHERE vault_id = ?`).bind(secretId).all<{ payload: string }>();
            expect(secretRows.results.every((r) => r.payload.startsWith('e1:'))).toBe(true);
            trace.push('ann1:encrypt(secret)');
          } else {
            await ann1.repo.updateVaultLocal(secretId, { pin: null, encryption: null });
            ann1.keyring.setVaults(await ann1.store.listVaults());
            await ann1.repo.recodeVault(secretId);
            await syncWithKeySync(ann1);
            secretEncrypted = false;
            secretMarkers = new Set();
            trace.push('ann1:decrypt(secret)');
          }
          ann1.transport.online = wasOnline;
        } else if (op === 7) {
          // Toggle moderation settings on Team (`onlyAdminsPost` / `onlyAdminsPin`).
          const chat = pick(rand, [
            { onlyAdminsPost: true },
            { onlyAdminsPin: true },
            { onlyAdminsPost: false, onlyAdminsPin: false },
          ]);
          await call(ann.cookie, 'PATCH', `/api/vaults/${teamId}`, { chat });
          trace.push(`ann:chat(${JSON.stringify(chat)})`);
        } else if (op === 8) {
          // Attempt a plaintext comment on one of Ann's server cards: encrypted spaces must reject plaintext comments with 400.
          const row = await db
            .prepare(`SELECT c.id, v.encryption FROM cards c JOIN vaults v ON v.id = c.vault_id WHERE c.deleted = 0 AND v.owner_id = ? ORDER BY c.seq DESC LIMIT 1`)
            .bind(ann.info.user.id)
            .first<{ id: string; encryption: string | null }>();
          if (!row) continue;
          const res = await call(ann.cookie, 'POST', `/api/cards/${row.id}/comments`, { body: `Comment ${step}` });
          if (row.encryption) expect(res.status).toBe(400);
          else expect(res.status).toBe(201);
          trace.push(`ann:comment(${row.id}:${res.status})`);
        } else if (op === 9) {
          // Flip a device offline or online.
          const d = pick(rand, devices);
          d.transport.online = !d.transport.online;
          trace.push(`${d.name}:${d.transport.online ? 'online' : 'offline'}`);
        } else {
          // Sync a random device.
          const d = pick(rand, devices);
          await syncWithKeySync(d);
          trace.push(`${d.name}:sync`);
        }

        await checkStepInvariants(step);
      }

      // Convergence phase: bring all devices online, unlock Ann's key if encrypted, and run 2 sync passes.
      for (const d of devices) d.transport.online = true;
      if (secretEncrypted) {
        ann1.keyring.set(secretId, secretKey);
        ann2.keyring.set(secretId, secretKey);
      }
      for (let round = 0; round < 3; round++) {
        for (const d of devices) await syncWithKeySync(d);
      }

      const traceSummary = trace.slice(-15).join(' -> ');

      // Invariant A: No device is wedged; all pending queues drained cleanly.
      for (const d of devices) {
        expect(d.engine.getStatus(), `${d.name} stuck (${traceSummary})`).toMatchObject({ state: 'idle', pending: 0 });
      }

      // Invariant B: Ann's two devices converge to the exact same live cards & vaults.
      const snapshot = async (d: SimDevice) =>
        (await Promise.all((await d.store.listCards()).map((r) => d.repo.decode(r))))
          .map((c) => ({ id: c.id, vaultId: c.vaultId, deleted: c.deleted, title: c.title, sealed: isSealed(c) }))
          .sort((a, b) => a.id.localeCompare(b.id));
      expect(await snapshot(ann1), `ann1 vs ann2 diverged (${traceSummary})`).toEqual(await snapshot(ann2));

      // Invariant C: If `secret` is encrypted, every server card in `secret` is ciphertext (`e1:`).
      if (secretEncrypted) {
        const rows = await db.prepare(`SELECT id, payload FROM cards WHERE vault_id = ?`).bind(secretId).all<{ id: string; payload: string }>();
        expect(rows.results.every((r) => r.payload.startsWith('e1:')), `plaintext in encrypted vault (${traceSummary})`).toBe(true);
      }

      // Invariant D: Ben only holds cards from vaults he currently has non-withheld access to, or active card shares.
      const benVaults = new Set((await ben1.store.listVaults()).filter((v) => !v.withheld).map((v) => v.id));
      const benShared = new Set(((await ben1.store.getMeta('shared')) as { card_id: string }[] | undefined ?? []).map((s) => s.card_id));
      for (const rec of await ben1.store.listCards()) {
        expect(benVaults.has(rec.vault_id) || benShared.has(rec.id), `ben holds out-of-reach card ${rec.id} (${traceSummary})`).toBe(true);
      }
    });
  }
});
