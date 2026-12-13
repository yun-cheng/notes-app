import { describe, expect, it } from 'vitest';
import { notionAttachmentId } from '../domain/notionBlocks';
import { reconcileNotionLinks, type LinkedNotionSource } from './notionSync';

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
});
