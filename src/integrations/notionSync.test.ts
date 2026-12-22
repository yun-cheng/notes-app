import { describe, expect, it, vi } from 'vitest';
import { notionAttachmentId } from '../domain/notionBlocks';
import { reconcileNotionLinks, syncNotionSource, type LinkedNotionSource } from './notionSync';
import * as http from '../sync/http';

describe('Notion multi-device sync reconciliation & deterministic media IDs', () => {
  it('generates stable server-valid attachment IDs independent of expiring Notion S3 URLs', async () => {
    const id1 = await notionAttachmentId('v-1', '11111111-2222-3333-4444-555555555555', 0, 'Diagram.png');
    const id2 = await notionAttachmentId('v-1', '11111111222233334444555555555555', 0, 'diagram.png');
    const id3 = await notionAttachmentId('v-1', '11111111-2222-3333-4444-555555555555', 1, 'Diagram.png');
    expect(id1).toBe(id2);
    expect(id1).not.toBe(id3);
    expect(id1).toMatch(/^ntnatt-[0-9a-f]{20}$/);
  });

  it('adopts remote Notion links, keeps monotonic lastSyncedAt, mirrors unlinks, and seeds local links', () => {
    const local: LinkedNotionSource[] = [
      { id: 'keep-page', type: 'page', title: 'Old Title', vaultId: 'v-1', lastSyncedAt: 5000, updatedAt: 5000 },
      { id: 'unlinked-page', type: 'page', title: 'Removed', vaultId: 'v-2', lastSyncedAt: 2000, updatedAt: 2000 },
      { id: 'local-only', type: 'database', title: 'Tasks', vaultId: 'v-3', lastSyncedAt: 3000, updatedAt: 3000 },
    ];

    const res = reconcileNotionLinks(local, [
      {
        provider: 'notion',
        sourceId: 'keep-page',
        sourceType: 'page',
        title: 'New Title',
        vaultId: 'v-1',
        lastSyncedAt: 4000, // older watermark should NOT regress local 5000
        meta: null,
        deleted: false,
        updatedAt: 6000,
      },
      {
        provider: 'notion',
        sourceId: 'unlinked-page',
        sourceType: 'page',
        title: '',
        vaultId: '',
        lastSyncedAt: 0,
        meta: null,
        deleted: true,
        updatedAt: 7000,
      },
      {
        provider: 'notion',
        sourceId: 'remote-db',
        sourceType: 'database',
        title: 'Wiki',
        vaultId: 'v-wiki',
        lastSyncedAt: 8000,
        meta: null,
        deleted: false,
        updatedAt: 8000,
      },
    ]);

    expect(res.changed).toBe(true);
    expect(res.next.map((l) => l.id)).toEqual(['remote-db', 'keep-page', 'local-only']);
    expect(res.next.find((l) => l.id === 'keep-page')).toMatchObject({ title: 'New Title', lastSyncedAt: 5000 });
    expect(res.next.find((l) => l.id === 'remote-db')).toMatchObject({ type: 'database', title: 'Wiki', vaultId: 'v-wiki', lastSyncedAt: 8000 });
    expect(res.pushToServer.map((l) => l.id)).toEqual(['local-only']);
  });

  it('re-pushes a locally re-linked Notion source over an older remote unlink tombstone and drops stale nextCursor on remote advance', () => {
    const local: LinkedNotionSource[] = [
      { id: 'relinked', type: 'database', title: 'Specs', vaultId: 'v-1', lastSyncedAt: 0, updatedAt: 200 },
      { id: 'paged', type: 'database', title: 'Big DB', vaultId: 'v-1', lastSyncedAt: 100, updatedAt: 100, nextCursor: 'cur-2', pendingLastSyncedAt: 500 },
    ];
    const res = reconcileNotionLinks(local, [
      {
        provider: 'notion',
        sourceId: 'relinked',
        sourceType: 'database',
        title: '',
        vaultId: '',
        lastSyncedAt: 0,
        meta: null,
        deleted: true,
        updatedAt: 100,
      },
      {
        provider: 'notion',
        sourceId: 'paged',
        sourceType: 'database',
        title: 'Big DB',
        vaultId: 'v-1',
        lastSyncedAt: 900,
        meta: null,
        deleted: false,
        updatedAt: 900,
      },
    ]);
    expect(res.next.find((l) => l.id === 'relinked')).toBeTruthy();
    expect(res.pushToServer.map((l) => l.id)).toEqual(['relinked']);
    const paged = res.next.find((l) => l.id === 'paged')!;
    expect(paged.lastSyncedAt).toBe(900);
    expect(paged.nextCursor).toBeUndefined();
    expect(paged.pendingLastSyncedAt).toBeUndefined();
  });

  it('completes a truncated >15-batch database via pendingLastSyncedAt, clears empty-tail cursor, and skips permanent 400 media without dropping the page', async () => {
    const meta = new Map<string, unknown>();
    const created: { id: string; title: string }[] = [];
    const repo = {
      getMeta: async (k: string) => meta.get(k),
      setMeta: async (k: string, v: unknown) => void meta.set(k, v),
      action: () => 'act-1',
      createNote: async (note: { id: string; title: string }) => {
        created.push({ id: note.id, title: note.title });
      },
      update: async () => undefined,
      createTag: async () => ({ id: 't1' }),
    };
    const deps = {
      index: { byId: new Map(), lockedCards: new Set<string>(), tags: [], tagGroups: { groups: [] } },
      repo,
      photos: { upload: () => Promise.resolve() },
      sync: () => undefined,
      accountId: 'acc-1',
      author: undefined,
      sharedInto: new Map(),
    } as unknown as Parameters<typeof syncNotionSource>[0];
    const vault = { id: 'v-1', name: 'Work' } as unknown as NonNullable<Parameters<typeof syncNotionSource>[2]>;

    const upsertSpy = vi.spyOn(http, 'upsertIntegrationSyncedLink').mockResolvedValue(undefined);
    const mediaSpy = vi.spyOn(http, 'fetchNotionMedia').mockResolvedValue({ permanent: true });
    let batchNum = 0;
    const pullSpy = vi.spyOn(http, 'pullNotionTarget').mockImplementation(async (_id, _type, _since, startCursor) => {
      batchNum++;
      if (startCursor !== 'cur-16' && batchNum <= 15) {
        return {
          pages: [
            {
              id: `page-${batchNum}`,
              title: `Page ${batchNum}`,
              url: 'https://notion.so/p',
              createdAt: 1000,
              editedAt: batchNum === 1 ? 9999 : 2000 + batchNum,
              tags: [],
              blocks:
                batchNum === 1
                  ? [{ id: 'blk-1', type: 'image', image: { type: 'external', external: { url: 'https://external.example/pic.png' } } }]
                  : [],
            },
          ],
          hasMore: true,
          nextCursor: `cur-${batchNum + 1}`,
        };
      }
      if (startCursor === 'cur-16') {
        // Simulate empty final tail page after cursor 16.
        return { pages: [], hasMore: false, nextCursor: null };
      }
      return { pages: [], hasMore: false, nextCursor: null };
    });

    try {
      // First sync hits MAX_PULL_BATCHES (15) with permanent 400 media on page-1: page-1 is STILL created and pendingLastSyncedAt = 9999.
      const out1 = await syncNotionSource(deps, { id: 'db-1', type: 'database', title: 'Big DB' }, vault);
      expect(out1).not.toBeNull();
      expect(out1!.truncated).toBe(true);
      expect(out1!.failedCount).toBe(0);
      expect(out1!.addedCount).toBe(15);
      expect(out1!.nextLink.lastSyncedAt).toBe(0);
      expect(out1!.nextLink.nextCursor).toBe('cur-16');
      expect(out1!.nextLink.pendingLastSyncedAt).toBe(9999);
      expect(mediaSpy).toHaveBeenCalledTimes(1);
      expect(created.some((c) => c.title === 'Page 1')).toBe(true);

      // Second sync resumes from `cur-16`, gets empty tail, clears `nextCursor`, and commits `lastSyncedAt = 9999`.
      const out2 = await syncNotionSource(deps, { id: 'db-1', type: 'database', title: 'Big DB' }, vault, out1!.nextLink);
      expect(out2).toBeNull();
      const savedLinks = meta.get('notion:links') as LinkedNotionSource[];
      expect(savedLinks[0].lastSyncedAt).toBe(9999);
      expect(savedLinks[0].nextCursor).toBeUndefined();
      expect(savedLinks[0].pendingLastSyncedAt).toBeUndefined();
    } finally {
      pullSpy.mockRestore();
      mediaSpy.mockRestore();
      upsertSpy.mockRestore();
    }
  });

  it('imports pages into a freshly created local space even when isVaultOpen does not know the new vault ID yet', async () => {
    const meta = new Map<string, unknown>();
    const created: { id: string; title: string }[] = [];
    const repo = {
      getMeta: async (k: string) => meta.get(k),
      setMeta: async (k: string, v: unknown) => void meta.set(k, v),
      action: () => 'act-new',
      createVaultLocal: async () => ({ id: 'v-brand-new', name: 'New Space' }),
      createNote: async (note: { id: string; title: string }) => {
        created.push({ id: note.id, title: note.title });
      },
      update: async () => undefined,
      createTag: async () => ({ id: 't1' }),
    };
    const deps = {
      index: { byId: new Map(), lockedCards: new Set<string>(), tags: [], tagGroups: { groups: [] } },
      repo,
      photos: { upload: () => Promise.resolve() },
      sync: () => undefined,
      accountId: 'acc-1',
      author: undefined,
      sharedInto: new Map(),
      // Simulates React state not having re-rendered `v-brand-new` yet on the same microtask.
      isVaultOpen: (vid: string) => vid === 'v-existing',
    } as unknown as Parameters<typeof syncNotionSource>[0];

    const upsertSpy = vi.spyOn(http, 'upsertIntegrationSyncedLink').mockResolvedValue(undefined);
    const pullSpy = vi.spyOn(http, 'pullNotionTarget').mockResolvedValue({
      pages: [{ id: 'p-1', title: 'Hello Notion', url: 'https://notion.so/p-1', createdAt: 1000, editedAt: 2000, tags: [], blocks: [] }],
      hasMore: false,
      nextCursor: null,
    });
    try {
      const out = await syncNotionSource(deps, { id: 'p-1', type: 'page', title: 'Hello Notion' }, undefined);
      expect(out).not.toBeNull();
      expect(out!.vault.id).toBe('v-brand-new');
      expect(out!.addedCount).toBe(1);
      expect(created).toHaveLength(1);
    } finally {
      pullSpy.mockRestore();
      upsertSpy.mockRestore();
    }
  });
});
