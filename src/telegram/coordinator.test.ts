import { describe, expect, it, vi } from 'vitest';
import { telegramAttachmentId } from '../domain/telegramImport';
import type { Card, Vault } from '../domain/types';
import { reconcileSyncedLinks, startTelegramCoordinator } from './coordinator';

describe('Telegram multi-device coordinator', () => {
  it('generates deterministic, server-valid attachment IDs for Telegram media', async () => {
    const id1 = await telegramAttachmentId('v-1', '12345', 99);
    const id2 = await telegramAttachmentId('v-1', '12345', 99);
    const id3 = await telegramAttachmentId('v-1', '12345', 100);
    expect(id1).toBe(id2);
    expect(id1).not.toBe(id3);
    expect(id1).toMatch(/^tgatt-[0-9a-f]{20}$/);
  });

  it('defers media uploads on mobile when desktop holds lease and fails over when desktop stops', async () => {
    let leader = false;
    const onChange = vi.fn();
    const claim = vi.fn(async () => ({
      isLeader: leader,
      leaderDeviceId: leader ? 'mob-1' : 'mac-1',
      leaderPlatform: (leader ? 'web_mobile' : 'mac_desktop') as 'web_mobile' | 'mac_desktop',
      leaderPriority: leader ? 5 : 30,
      expiresAt: Date.now() + 60_000,
      ttlMs: 60_000,
    }));
    const release = vi.fn(async () => undefined);

    const coord = startTelegramCoordinator(onChange, {
      deviceId: 'mob-1',
      platform: 'web_mobile',
      claim,
      release,
      heartbeatMs: 60_000,
    });
    expect(coord.canUploadMedia()).toBe(false);

    // Desktop goes offline -> mobile claims lease on next refresh and notifies listener.
    leader = true;
    await coord.refresh();
    expect(coord.canUploadMedia()).toBe(true);
    expect(onChange).toHaveBeenCalledWith(true);

    coord.stop();
    expect(release).toHaveBeenCalledWith('mob-1');
  });

  it('reconciles synced links: auto-adopts remote links with max synced message ID, mirrors unlinks, and seeds local links', () => {
    const vaults: Vault[] = [
      {
        id: 'v-alice',
        name: 'Alice',
        owner_id: 'u1',
        lock: 'none',
        pin: null,
        hidden: false,
        ai_access: 'off',
        created_at: 1000,
        chat: { telegram: { chat: '111', me: 'user1', personal: true } },
      },
      {
        id: 'v-bob',
        name: 'Bob',
        owner_id: 'u1',
        lock: 'none',
        pin: null,
        hidden: false,
        ai_access: 'off',
        created_at: 1000,
        chat: { telegram: { chat: '222', me: 'user1', personal: true } },
      },
    ];
    const cards = new Map<string, Card>([
      [
        'c1',
        {
          id: 'c1',
          type: 'note',
          vaultId: 'v-alice',
          title: '',
          content: { type: 'doc', content: [{ type: 'paragraph' }] },
          tags: [],
          createdAt: 1000,
          updatedAt: 1000,
          deleted: false,
          seq: 1,
          telegram: { chat: '111', id: 420 },
        },
      ],
    ]);

    const res = reconcileSyncedLinks(
      {
        '222': { peer: 222, name: 'Bob', vault: 'v-bob', last: 50, since: 1000, mode: 'all' },
        '333': { peer: 333, name: 'LocalOnly', vault: 'v-local', last: 10, since: 1000, mode: 'all' },
      },
      [
        // Remote active link not yet local -> should auto-adopt with last = 420.
        { chatId: '111', peerId: 111, vaultId: 'v-alice', name: 'Alice', mode: 'all', since: 2000, deleted: false, updatedAt: 2000 },
        // Remote unlink tombstone newer than local since -> should unlink locally.
        { chatId: '222', peerId: 222, vaultId: 'v-bob', name: 'Bob', mode: 'all', since: 1000, deleted: true, updatedAt: 3000 },
      ],
      vaults,
      cards,
    );

    expect(res.changed).toBe(true);
    expect(res.next['111']).toMatchObject({ peer: 111, vault: 'v-alice', last: 420, mode: 'all', complete: true });
    expect(res.next['222']).toBeUndefined();
    expect(res.pushToServer.map((p) => p.chatId)).toEqual(['333']);
  });

  it('skips adopting sealed encrypted vaults, preserves scroll oldest/complete=false, and respects local updatedAt', () => {
    const vaults: Vault[] = [
      {
        id: 'v-enc',
        name: 'Secret',
        owner_id: 'u1',
        lock: 'pin',
        pin: null,
        encryption: { version: 1 } as Vault['encryption'],
        hidden: false,
        ai_access: 'off',
        created_at: 1000,
        chat: { telegram: { chat: '555', me: 'user1', personal: true } },
      },
      {
        id: 'v-scroll',
        name: 'BigGroup',
        owner_id: 'u1',
        lock: 'none',
        pin: null,
        hidden: false,
        ai_access: 'off',
        created_at: 1000,
        chat: { telegram: { chat: '666', me: 'user1', personal: false } },
      },
      {
        id: 'v-relinked',
        name: 'Relinked',
        owner_id: 'u1',
        lock: 'none',
        pin: null,
        hidden: false,
        ai_access: 'off',
        created_at: 1000,
        chat: { telegram: { chat: '777', me: 'user1', personal: true } },
      },
    ];
    const cards = new Map<string, Card>([
      [
        'c-old',
        {
          id: 'c-old',
          type: 'note',
          vaultId: 'v-scroll',
          title: '',
          content: { type: 'doc', content: [{ type: 'paragraph' }] },
          tags: [],
          createdAt: 1000,
          updatedAt: 1000,
          deleted: false,
          seq: 1,
          telegram: { chat: '666', id: 200 },
        },
      ],
      [
        'c-new',
        {
          id: 'c-new',
          type: 'note',
          vaultId: 'v-scroll',
          title: '',
          content: { type: 'doc', content: [{ type: 'paragraph' }] },
          tags: [],
          createdAt: 2000,
          updatedAt: 2000,
          deleted: false,
          seq: 2,
          telegram: { chat: '666', id: 250 },
        },
      ],
    ]);

    const res = reconcileSyncedLinks(
      {
        '777': { peer: 777, name: 'Relinked', vault: 'v-relinked', last: 10, since: 1000, mode: 'scroll', updatedAt: 5000 },
      },
      [
        { chatId: '555', peerId: 555, vaultId: 'v-enc', name: 'Secret', mode: 'all', since: 2000, deleted: false, updatedAt: 2000 },
        { chatId: '666', peerId: 666, vaultId: 'v-scroll', name: 'BigGroup', mode: 'scroll', since: 2000, deleted: false, updatedAt: 2000 },
        // Stale remote tombstone older than local updatedAt must NOT unlink locally.
        { chatId: '777', peerId: 777, vaultId: 'v-relinked', name: 'Relinked', mode: 'all', since: 1000, deleted: true, updatedAt: 4000 },
      ],
      vaults,
      cards,
      { isVaultSealed: (vid) => vid === 'v-enc' },
    );

    expect(res.next['555']).toBeUndefined();
    expect(res.next['666']).toMatchObject({ last: 250, oldest: 200, complete: false, mode: 'scroll' });
    expect(res.next['777']).toBeDefined();
  });

  it('scopes lease deviceId & claim/release requests per accountId and includes deleted tombstones in maxMsgByVault', async () => {
    const store = new Map<string, string>();
    vi.stubGlobal('localStorage', {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => store.set(k, v),
      removeItem: (k: string) => store.delete(k),
    });

    const claim = vi.fn(async () => ({
      isLeader: true,
      leaderDeviceId: 'd1',
      leaderPlatform: 'web_desktop' as const,
      leaderPriority: 20,
      expiresAt: Date.now() + 60_000,
      ttlMs: 60_000,
    }));
    const release = vi.fn(async () => undefined);

    const coordA = startTelegramCoordinator(vi.fn(), { accountId: 'acct-a', platform: 'web_desktop', claim, release, heartbeatMs: 60_000 });
    await coordA.refresh();
    expect(claim).toHaveBeenCalledWith(expect.stringMatching(/^web-/), 'web_desktop', 'acct-a');
    expect(store.has('notes:tg:deviceId:acct-a')).toBe(true);
    coordA.stop();
    expect(release).toHaveBeenCalledWith(store.get('notes:tg:deviceId:acct-a'), 'acct-a');

    // Deleted Telegram tombstone ("Keep in Telegram") must still advance `last` so adopted chats don't re-fetch it.
    const vaults: Vault[] = [
      {
        id: 'v-1',
        name: 'Chat',
        owner_id: 'acct-a',
        lock: 'none',
        pin: null,
        hidden: false,
        ai_access: 'off',
        created_at: 1000,
        chat: { telegram: { chat: '900', me: 'user1', personal: true } },
      },
    ];
    const cards = new Map<string, Card>([
      [
        'c-trashed',
        {
          id: 'c-trashed',
          type: 'note',
          vaultId: 'v-1',
          title: '',
          content: { type: 'doc', content: [{ type: 'paragraph' }] },
          tags: [],
          createdAt: 1000,
          updatedAt: 1000,
          deleted: true,
          seq: 2,
          telegram: { chat: '900', id: 777 },
        },
      ],
    ]);
    const res = reconcileSyncedLinks(
      {},
      [{ chatId: '900', peerId: 900, vaultId: 'v-1', name: 'Chat', mode: 'all', since: 1000, deleted: false, updatedAt: 2000 }],
      vaults,
      cards,
    );
    expect(res.next['900']?.last).toBe(777);
    vi.unstubAllGlobals();
  });
});
