import { describe, expect, it } from 'vitest';
import { uploadFile, type DriveConfig } from './drive';
import { runDriveDeletions } from './driveDeletions';
import { createTestDb } from './testDb';

describe('server Google Drive auth retry, folder self-heal, and deletion queue', () => {
  it('retries 401 with forced token refresh and recreates deleted cached folder on 404 during upload', async () => {
    const db = createTestDb();
    const now = 1_700_000_000_000;
    const userId = 'u-drive-1';
    await db
      .prepare('INSERT INTO users (id, google_sub, email, name, created_at) VALUES (?, ?, ?, ?, ?)')
      .bind(userId, 'sub-drive-1', 'ann@example.com', 'Ann', now)
      .run();
    await db
      .prepare(
        'INSERT INTO drive_accounts (user_id, email, refresh_token, access_token, access_expires_at, folder_id, connected_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
      )
      .bind(userId, 'ann@example.com', 'rt-1', 'stale-token', now + 3_600_000, 'deleted-folder-id', now)
      .run();

    let refreshCount = 0;
    let folderCreated = false;
    let uploadCalls = 0;

    const config: DriveConfig = {
      clientId: 'cid',
      clientSecret: 'csec',
      redirectUri: 'https://app.example/cb',
      fetch: async (input, init) => {
        const url = String(input);
        const headers = (init?.headers ?? {}) as Record<string, string>;
        const auth = headers.authorization ?? headers.Authorization;
        if (url === 'https://oauth2.googleapis.com/token') {
          refreshCount++;
          return new Response(JSON.stringify({ access_token: `fresh-token-${refreshCount}`, expires_in: 3600 }), { status: 200 });
        }
        if (url === 'https://www.googleapis.com/drive/v3/files?fields=id' && init?.method === 'POST') {
          folderCreated = true;
          return new Response(JSON.stringify({ id: 'recreated-folder-id' }), { status: 200 });
        }
        if (url.startsWith('https://www.googleapis.com/upload/drive/v3/files')) {
          uploadCalls++;
          if (auth === 'Bearer stale-token') return new Response('unauthorized', { status: 401 });
          const bodyStr = init?.body ? new TextDecoder().decode(init.body as ArrayBuffer) : '';
          if (bodyStr.includes('deleted-folder-id')) return new Response('folder gone', { status: 404 });
          return new Response(JSON.stringify({ id: 'drive-file-1' }), { status: 200 });
        }
        return new Response('not found', { status: 404 });
      },
    };

    const uploadedId = await uploadFile(
      db,
      config,
      userId,
      { name: 'pic.jpg', mime: 'image/jpeg', bytes: new Uint8Array([1, 2, 3]).buffer },
      now,
    );
    expect(uploadedId).toBe('drive-file-1');
    expect(refreshCount).toBe(1);
    expect(folderCreated).toBe(true);
    expect(uploadCalls).toBe(3);

    const row = await db.prepare('SELECT folder_id FROM drive_accounts WHERE user_id = ?').bind(userId).first<{ folder_id: string }>();
    expect(row?.folder_id).toBe('recreated-folder-id');
  });

  it('throttles per-owner 429s without burning tries and keeps queued rows when owner still has a Drive account', async () => {
    const db = createTestDb();
    const now = 1_700_000_000_000;
    const userId = 'u-del-1';
    await db
      .prepare('INSERT INTO users (id, google_sub, email, name, created_at) VALUES (?, ?, ?, ?, ?)')
      .bind(userId, 'sub-del-1', 'ann@example.com', 'Ann', now)
      .run();
    await db
      .prepare(
        'INSERT INTO drive_accounts (user_id, email, refresh_token, access_token, access_expires_at, folder_id, connected_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
      )
      .bind(userId, 'ann@example.com', 'rt-1', 'tok-1', now + 3_600_000, 'fld-1', now)
      .run();
    await db
      .prepare('INSERT INTO drive_deletions (owner_id, drive_file_id, queued_at, tries) VALUES (?, ?, ?, 0), (?, ?, ?, 0)')
      .bind(userId, 'file-a', now, userId, 'file-b', now + 1)
      .run();

    const calls: string[] = [];
    const config429: DriveConfig = {
      clientId: 'cid',
      clientSecret: 'csec',
      redirectUri: '',
      fetch: async (input) => {
        const fileId = new URL(String(input)).pathname.split('/').pop()!;
        calls.push(fileId);
        return new Response('rate limit', { status: 429 });
      },
    };

    // First 429 throttles this owner for the rest of the batch and does NOT increment `tries`.
    const rem1 = await runDriveDeletions(db, config429, now);
    expect(rem1).toBe(2);
    expect(calls).toEqual(['file-a']);
    const rowsAfter429 = (
      await db.prepare('SELECT drive_file_id, tries FROM drive_deletions ORDER BY drive_file_id').all<{ drive_file_id: string; tries: number }>()
    ).results;
    expect(rowsAfter429).toEqual([
      { drive_file_id: 'file-a', tries: 0 },
      { drive_file_id: 'file-b', tries: 0 },
    ]);

    // When the owner has disconnected Drive (no drive_accounts row), queued deletions for that owner are pruned.
    await db.prepare('DELETE FROM drive_accounts WHERE user_id = ?').bind(userId).run();
    const rem2 = await runDriveDeletions(db, config429, now);
    expect(rem2).toBe(0);
  });
});
