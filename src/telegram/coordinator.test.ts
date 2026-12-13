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
});
