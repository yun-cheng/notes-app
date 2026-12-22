import { describe, expect, it, vi } from 'vitest';
import { b64url, encryptPayload, MAX_PUSH_PLAINTEXT_BYTES } from '../crypto/webPush';
import type { Card, Vault } from '../domain/types';
import { PENDING_VAULT_OPS_KEY } from '../storage/vaultOps';
import { planDigest, planReminders, sealPlan, sealReminders, type ReminderBrowser } from './sealed';

const todo = (id: string, over: Record<string, unknown> = {}) =>
  ({ id, vaultId: 'diary', updatedAt: 1, deleted: false, seq: 1, type: 'todo', title: 'Pay rent', content: { type: 'doc' }, tags: [], status: 'open', due: '2026-11-20', dueTime: '15:00', completedAt: null, createdAt: 1, ...over }) as unknown as Card;

const browser = (id: string, over: Partial<ReminderBrowser> = {}): ReminderBrowser => ({
  id,
  p256dh: 'BKey',
  auth: 'auth',
  time_zone: 'UTC',
  locale: 'en-US',
  remind_at: '09:00',
  lead_minutes: 0,
  ...over,
});

describe('reminders sealed on the device', () => {
  it('plans each open todo for each browser, at its own time, nearest first', () => {
    const now = Date.parse('2026-11-20T00:00:00Z');
    const plan = planReminders(
      [todo('t1'), todo('t2', { dueTime: null, due: '2026-11-21' }), todo('done', { status: 'done' }), todo('gone', { deleted: true })],
      [browser('a'), browser('b', { time_zone: 'Asia/Taipei', lead_minutes: 10 })],
      now,
    );
    expect(plan.map((p) => [p.card_id, p.subscription_id, new Date(p.fire_at).toISOString()])).toEqual([
      ['t1', 'b', '2026-11-20T06:50:00.000Z'],
      ['t1', 'a', '2026-11-20T15:00:00.000Z'],
      ['t2', 'b', '2026-11-21T01:00:00.000Z'],
      ['t2', 'a', '2026-11-21T09:00:00.000Z'],
    ]);
    expect(plan[1].message).toEqual({ title: 'Pay rent', body: 'Due at 3:00 PM', url: '/journal/t1', tag: 'due:t1' });
    // Hours late, it's let go.
    expect(planReminders([todo('t1')], [browser('a')], Date.parse('2026-11-20T22:00:00Z'))).toEqual([]);
  });

  it('tells a changed plan from the same one, and a browser subscribed again', async () => {
    const now = Date.parse('2026-11-20T00:00:00Z');
    const plan = planReminders([todo('t1')], [browser('a')], now);
    const same = await planDigest('diary', planReminders([todo('t1')], [browser('a')], now), [browser('a')]);
    expect(await planDigest('diary', plan, [browser('a')])).toBe(same);
    expect(await planDigest('diary', planReminders([todo('t1', { title: 'Pay the rent' })], [browser('a')], now), [browser('a')])).not.toBe(same);
    expect(await planDigest('diary', plan, [browser('a', { auth: 'new' })])).not.toBe(same);
    expect(same).not.toContain('Pay');
  });

  it('seals each for its browser alone, which can open it', async () => {
    const pair = (await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits'])) as CryptoKeyPair;
    const auth = crypto.getRandomValues(new Uint8Array(16));
    const phone = browser('phone', { p256dh: b64url.encode(new Uint8Array(await crypto.subtle.exportKey('raw', pair.publicKey))), auth: b64url.encode(auth) });
    const plan = planReminders([todo('t1')], [phone], Date.parse('2026-11-20T00:00:00Z'));
    const [sealed] = await sealPlan(plan, [phone]);
    expect(sealed).toMatchObject({ card_id: 't1', subscription_id: 'phone', fire_at: plan[0].fire_at });
    const opened = await openPush(b64url.decode(sealed.body), pair, auth);
    expect(JSON.parse(opened)).toEqual(plan[0].message);
  });

  it('skips vaults whose local create op has not synced to the server yet', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    try {
      const store = new Map<string, unknown>([[PENDING_VAULT_OPS_KEY, [{ op: 'create', id: 'v-pending', changes: { name: 'New' } }]]]);
      const meta = {
        getMeta: async (key: string) => store.get(key),
        setMeta: async (key: string, value: unknown) => void store.set(key, value),
      };
      const pendingVault = { id: 'v-pending', owner_id: 'u1', name: 'New', created_at: 1, lock: 'pin', hidden: false, ai_access: 'off' } as Vault;
      await sealReminders(meta, [pendingVault], []);
      expect(fetchSpy).not.toHaveBeenCalled();
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it('redacts encrypted, hidden, and disguised vault titles/URLs, excludes disappearing/view-once todos, and skips corrupt browsers', async () => {
    const key = (await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits'])) as CryptoKeyPair;
    const rawPub = new Uint8Array((await crypto.subtle.exportKey('raw', key.publicKey)) as ArrayBuffer);
    const auth = crypto.getRandomValues(new Uint8Array(16));
    const goodBrowser = browser('b-good', { p256dh: b64url.encode(rawPub), auth: b64url.encode(auth) });
    const badBrowser = browser('b-bad', { p256dh: 'bm90LWEta2V5', auth: 'YmFk' });
    const now = Date.UTC(2026, 10, 20, 14, 0, 0);

    const encVault = { id: 'diary', encryption: { version: 1 }, hidden: false } as unknown as Vault;
    const hiddenVault = { id: 'diary', encryption: { version: 1 }, hidden: true } as unknown as Vault;
    const disguisedVault = {
      id: 'diary',
      encryption: { version: 1 },
      hidden: false,
      locked_display: { style: 'disguise', name: 'Groceries', preview: 'List updated' },
    } as unknown as Vault;

    const todos = [
      todo('t-ok', { title: 'Secret Medical Appointment' }),
      todo('t-vo', { title: 'Secret ViewOnce', viewOnce: true }),
      todo('t-exp', { title: 'Burn before fire', expiresAt: Date.UTC(2026, 10, 20, 14, 30, 0) }),
    ];

    const encPlan = planReminders(todos, [goodBrowser, badBrowser], now, encVault);
    expect(encPlan.map((p) => p.card_id)).toEqual(['t-ok', 't-ok']);
    expect(encPlan[0].message).toEqual({ title: 'Private reminder', body: 'Open Notes to view.', url: '/journal', tag: 'due:private' });

    const hiddenPlan = planReminders([todos[0]], [goodBrowser], now, hiddenVault);
    expect(hiddenPlan[0].message).toEqual({ title: 'Notes', body: 'Reminder', url: '/vaults/hidden', tag: 'due:private' });

    const disguisedPlan = planReminders([todos[0]], [goodBrowser], now, disguisedVault);
    expect(disguisedPlan[0].message).toEqual({ title: 'Groceries', body: 'List updated', url: '/journal', tag: 'due:private' });

    const sealed = await sealPlan(encPlan, [goodBrowser, badBrowser]);
    expect(sealed).toHaveLength(1);
    expect(sealed[0].subscription_id).toBe('b-good');
    const decrypted = JSON.parse(await openPush(b64url.decode(sealed[0].body), key, auth));
    expect(decrypted.title).toBe('Private reminder');
    expect(decrypted.url).toBe('/journal');

    await expect(
      encryptPayload(new Uint8Array(MAX_PUSH_PLAINTEXT_BYTES + 1), goodBrowser.p256dh, goodBrowser.auth),
    ).rejects.toThrow(/exceeds/i);
  });
});

/** What a browser does with a push (RFC 8291): the reverse of `encryptPayload`, with its own private key. */
async function openPush(body: Uint8Array<ArrayBuffer>, browser: CryptoKeyPair, auth: Uint8Array<ArrayBuffer>): Promise<string> {
  const salt = body.slice(0, 16);
  const idLength = body[20];
  const sender = body.slice(21, 21 + idLength);
  const sealed = body.slice(21 + idLength);
  const theirs = await crypto.subtle.importKey('raw', sender, { name: 'ECDH', namedCurve: 'P-256' }, false, []);
  const shared = new Uint8Array(await crypto.subtle.deriveBits({ name: 'ECDH', public: theirs }, browser.privateKey, 256));
  const mine = new Uint8Array(await crypto.subtle.exportKey('raw', browser.publicKey));
  const hkdf = async (s: Uint8Array<ArrayBuffer>, ikm: Uint8Array<ArrayBuffer>, info: Uint8Array<ArrayBuffer>, length: number) =>
    new Uint8Array(await crypto.subtle.deriveBits({ name: 'HKDF', hash: 'SHA-256', salt: s, info }, await crypto.subtle.importKey('raw', ikm, 'HKDF', false, ['deriveBits']), length * 8));
  const text = new TextEncoder();
  const info = new Uint8Array([...text.encode('WebPush: info\u0000'), ...mine, ...sender]);
  const ikm = await hkdf(auth, shared, info, 32);
  const cek = await hkdf(salt, ikm, text.encode('Content-Encoding: aes128gcm\u0000'), 16);
  const nonce = await hkdf(salt, ikm, text.encode('Content-Encoding: nonce\u0000'), 12);
  const key = await crypto.subtle.importKey('raw', cek, 'AES-GCM', false, ['decrypt']);
  const plain = new Uint8Array(await crypto.subtle.decrypt({ name: 'AES-GCM', iv: nonce }, key, sealed));
  // The last byte marks the last record.
  return new TextDecoder().decode(plain.slice(0, -1));
}
