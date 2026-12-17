import { describe, expect, it } from 'vitest';
import { expiredCardsToDelete } from '../src/domain/autoArchive';
import { computeVaultActivity, splitArchivedVaults } from '../src/domain/chatFolders';
import { mapPoints } from '../src/domain/mapPoints';
import { photoDays } from '../src/domain/photos';
import { buildSearch } from '../src/domain/search';
import { buildIndex } from '../src/domain/cardIndex';
import type { Card, Vault } from '../src/domain/types';
import type { FolderInviteLink, FolderInvitePreview, GifSearchResponse, JoinFolderResult, ViewOnceResponse } from '../src/sync/protocol';
import { pruneExpiredDisappearingCards } from './disappearing';
import { rec, setup } from './testHarness';
import type { PushTarget } from './webpush';

const notePayload = (extra: Record<string, unknown> = {}) =>
  JSON.stringify({
    type: 'note',
    title: 'Hello',
    content: { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Secret text' }] }] },
    tags: [],
    createdAt: 1_700_000_000_000,
    ...extra,
  });

const subscription = (endpoint: string) => ({
  endpoint,
  keys: { p256dh: 'BKey', auth: 'auth' },
  timeZone: 'UTC',
  locale: 'en-US',
  remindAt: '09:00',
  lead: 0,
});

describe('chat wave server APIs & domain logic', () => {
  it('suppresses Web Push for silent messages and redacts view-once push previews', async () => {
    const pushed: { endpoint: string; body: { title?: string; body?: string } }[] = [];
    const sendPush = async (target: PushTarget, body: unknown) => {
      pushed.push({ endpoint: target.endpoint, body: body as { title?: string; body?: string } });
      return 'sent' as const;
    };
    const { signIn, push, call } = setup({ startAt: 1_700_000_000_000, sendPush });
    const ann = await signIn('ann');
    const bob = await signIn('bob');

    const vRes = await call('/api/vaults', { method: 'POST', body: JSON.stringify({ name: 'Team' }) }, ann.cookie);
    const team = (await vRes.json()) as { id: string };
    await call(`/api/vaults/${team.id}/members`, { method: 'POST', body: JSON.stringify({ email: 'bob@example.com', role: 'editor' }) }, ann.cookie);
    await call('/api/push/subscription', { method: 'PUT', body: JSON.stringify(subscription('https://push.example.com/bob')) }, bob.cookie);

    // 1. Silent plaintext message → no push.
    await push(ann.cookie, [rec(team.id, 'c-silent', { payload: notePayload({ silent: true }), updated_at: 1_700_000_000_000 })]);
    expect(pushed).toHaveLength(0);

    // 2. Silent push flag (used for E2EE) → no push.
    await push(ann.cookie, [
      { ...rec(team.id, 'c-silent-flag', { payload: notePayload({ title: 'Quiet' }), updated_at: 1_700_000_001_000 }), silent: true },
    ]);
    expect(pushed).toHaveLength(0);

    // 3. View-once photo → push arrives, but snippet is redacted.
    await push(ann.cookie, [
      rec(team.id, 'c-vo', { payload: notePayload({ title: 'Top secret', media: 'photo', viewOnce: true }), updated_at: 1_700_000_002_000 }),
    ]);
    expect(pushed).toHaveLength(1);
    expect(pushed[0].body.body).toBe('View-once photo');
  });

  it('tracks view-once consumption per member and blocks non-members', async () => {
    const { signIn, push, call } = setup({ startAt: 1_700_000_000_000 });
    const ann = await signIn('ann');
    const bob = await signIn('bob');
    const eve = await signIn('eve');

    const team = (await (await call('/api/vaults', { method: 'POST', body: JSON.stringify({ name: 'Room' }) }, ann.cookie)).json()) as { id: string };
    await call(`/api/vaults/${team.id}/members`, { method: 'POST', body: JSON.stringify({ email: 'bob@example.com', role: 'editor' }) }, ann.cookie);
    await push(ann.cookie, [rec(team.id, 'vo-1', { payload: notePayload({ viewOnce: true }), updated_at: 1_700_000_000_000 })]);

    // Eve has no access.
    const eveRes = await call('/api/cards/vo-1/view-once', { method: 'POST' }, eve.cookie);
    expect(eveRes.status).toBe(404);

    // Bob views the entry.
    const bobView = await call('/api/cards/vo-1/view-once', { method: 'POST' }, bob.cookie);
    expect(bobView.status).toBe(200);

    // Bob sees his own viewedAt; Ann sees viewedByOther = true and viewedAt = null.
    const bobState = (await (await call('/api/view-once', {}, bob.cookie)).json()) as ViewOnceResponse;
    expect(bobState.viewed['vo-1']?.viewedAt).toBe(1_700_000_000_000);
    expect(bobState.viewed['vo-1']?.viewedByOther).toBe(false);

    const annState = (await (await call('/api/view-once', {}, ann.cookie)).json()) as ViewOnceResponse;
    expect(annState.viewed['vo-1']?.viewedAt).toBeNull();
    expect(annState.viewed['vo-1']?.viewedByOther).toBe(true);
  });

  it('prunes expired disappearing entries and space auto-delete entries while sparing pinned cards', async () => {
    const start = 1_700_000_000_000;
    const { db, signIn, push, pull, call, advance } = setup({ startAt: start });
    const ann = await signIn('ann');

    const vRes = await call(
      '/api/vaults',
      { method: 'POST', body: JSON.stringify({ name: 'Ephemeral', chat: { autoDeleteSeconds: 86_400 } }) },
      ann.cookie,
    );
    expect(vRes.status).toBe(201);
    const v = (await vRes.json()) as Vault;
    expect(v.chat?.autoDeleteSeconds).toBe(86_400);

    await push(ann.cookie, [
      rec(v.id, 'c-short', { payload: notePayload({ createdAt: start, expiresAt: start + 60_000 }), updated_at: start }),
      rec(v.id, 'c-auto', { payload: notePayload({ createdAt: start }), updated_at: start }),
      rec(v.id, 'c-pinned', { payload: notePayload({ createdAt: start, pinnedAt: start }), updated_at: start }),
    ]);

    // After 2 minutes, only c-short expires.
    advance(120_000);
    expect(await pruneExpiredDisappearingCards(db, start + 120_000)).toBe(1);

    // After 25 hours, c-auto expires too, while c-pinned remains live.
    advance(25 * 3_600_000);
    expect(await pruneExpiredDisappearingCards(db, start + 25 * 3_600_000 + 120_000)).toBe(1);

    const pulled = await pull(ann.cookie, 0);
    const byId = new Map(pulled.records.map((r) => [r.id, r]));
    expect(byId.get('c-short')?.deleted).toBe(true);
    expect(byId.get('c-short')?.payload).toBe('{}');
    expect(byId.get('c-auto')?.deleted).toBe(true);
    expect(byId.get('c-pinned')?.deleted).toBe(false);
  });

  it('archives and unarchives whole spaces independently per member', async () => {
    const { signIn, call } = setup({ startAt: 1_700_000_000_000 });
    const ann = await signIn('ann');
    const bob = await signIn('bob');

    const team = (await (await call('/api/vaults', { method: 'POST', body: JSON.stringify({ name: 'Projects' }) }, ann.cookie)).json()) as Vault;
    await call(`/api/vaults/${team.id}/members`, { method: 'POST', body: JSON.stringify({ email: 'bob@example.com', role: 'viewer' }) }, ann.cookie);

    // Bob archives the space for himself.
    const bobArchivedRes = await call(`/api/vaults/${team.id}`, { method: 'PATCH', body: JSON.stringify({ archived_at: 1_700_000_123_000 }) }, bob.cookie);
    expect(bobArchivedRes.status).toBe(200);
    expect(((await bobArchivedRes.json()) as Vault).archived_at).toBe(1_700_000_123_000);

    // Ann still sees the space as active.
    const annMe = (await (await call('/api/me', {}, ann.cookie)).json()) as { vaults: Vault[] };
    expect(annMe.vaults.find((x) => x.id === team.id)?.archived_at).toBeUndefined();

    // Ann archives and unarchives for herself.
    const annArch = (await (await call(`/api/vaults/${team.id}`, { method: 'PATCH', body: JSON.stringify({ archived_at: 1_700_000_200_000 }) }, ann.cookie)).json()) as Vault;
    expect(annArch.archived_at).toBe(1_700_000_200_000);
    const annUnarch = (await (await call(`/api/vaults/${team.id}`, { method: 'PATCH', body: JSON.stringify({ archived_at: null }) }, ann.cookie)).json()) as Vault;
    expect(annUnarch.archived_at).toBeUndefined();
  });

  it('creates, previews, joins, and revokes shareable Space folder links', async () => {
    const { signIn, call } = setup({ startAt: 1_700_000_000_000 });
    const ann = await signIn('ann');
    const bob = await signIn('bob');

    const v1 = (await (await call('/api/vaults', { method: 'POST', body: JSON.stringify({ name: 'Design' }) }, ann.cookie)).json()) as Vault;
    const v2 = (await (await call('/api/vaults', { method: 'POST', body: JSON.stringify({ name: 'Eng' }) }, ann.cookie)).json()) as Vault;

    const createRes = await call(
      '/api/folder-invites',
      { method: 'POST', body: JSON.stringify({ name: 'Product', vaultIds: [v1.id, v2.id], role: 'editor', maxUses: 1 }) },
      ann.cookie,
    );
    expect(createRes.status).toBe(201);
    const { link } = (await createRes.json()) as { link: FolderInviteLink };
    expect(link.vaultIds).toEqual([v1.id, v2.id]);

    // Public preview without cookie works.
    const prevRes = await call(`/api/join-folder/${link.token}`);
    expect(prevRes.status).toBe(200);
    const preview = (await prevRes.json()) as FolderInvitePreview;
    expect(preview.name).toBe('Product');
    expect(preview.spaces.map((s) => s.name)).toEqual(['Design', 'Eng']);

    // Bob joins the folder bundle.
    const joinRes = await call(`/api/join-folder/${link.token}`, { method: 'POST' }, bob.cookie);
    expect(joinRes.status).toBe(200);
    const joined = (await joinRes.json()) as JoinFolderResult;
    expect(joined.joinedVaultIds).toEqual([v1.id, v2.id]);
    expect(joined.folder.name).toBe('Product');

    // Link hit maxUses=1, so another user gets 410.
    const carol = await signIn('carol');
    const carolRes = await call(`/api/join-folder/${link.token}`, { method: 'POST' }, carol.cookie);
    expect(carolRes.status).toBe(410);
  });

  it('serves GIF search/trending and enforces SSRF & MIME guards on /api/gifs/fetch', async () => {
    const webFetch = async (url: string) => {
      if (url.includes('tenor.googleapis.com')) {
        return new Response(
          JSON.stringify({
            next: 'p2',
            results: [
              {
                id: 'g1',
                content_description: 'Happy cat',
                media_formats: {
                  tinygif: { url: 'https://media.tenor.com/cat-tiny.gif', dims: [160, 120] },
                  mp4: { url: 'https://media.tenor.com/cat.mp4', dims: [320, 240] },
                },
              },
            ],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      if (url === 'https://media.tenor.com/cat.mp4') {
        // Valid ISO BMFF / MP4 header (`ftyp` at offset 4) so magic-byte check passes.
        return new Response(new Uint8Array([0, 0, 0, 12, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d]), {
          status: 200,
          headers: { 'content-type': 'video/mp4' },
        });
      }
      return new Response('<html>not a gif</html>', { status: 200, headers: { 'content-type': 'text/html' } });
    };

    const { env, signIn, call } = setup({ webFetch });
    (env as Record<string, unknown>).TENOR_API_KEY = 'test-key';
    const ann = await signIn('ann');

    const res = await call('/api/gifs/search?q=cat', {}, ann.cookie);
    expect(res.status).toBe(200);
    const data = (await res.json()) as GifSearchResponse;
    expect(data.configured).toBe(true);
    expect(data.provider).toBe('tenor');
    expect(data.items[0]).toMatchObject({ id: 'g1', mime: 'video/mp4', width: 320, height: 240 });

    // SSRF rejection.
    const badSsrf = await call('/api/gifs/fetch', { method: 'POST', body: JSON.stringify({ url: 'https://127.0.0.1/secret.gif' }) }, ann.cookie);
    expect(badSsrf.status).toBe(400);

    // Unsupported MIME rejection.
    const badMime = await call('/api/gifs/fetch', { method: 'POST', body: JSON.stringify({ url: 'https://example.com/page' }) }, ann.cookie);
    expect(badMime.status).toBe(400);

    // Valid GIF/MP4 download.
    const okGif = await call('/api/gifs/fetch', { method: 'POST', body: JSON.stringify({ url: 'https://media.tenor.com/cat.mp4' }) }, ann.cookie);
    expect(okGif.status).toBe(200);
    expect(okGif.headers.get('content-type')).toBe('video/mp4');
  });

  it('enforces domain privacy rules for view-once, live location, disappearing, and archived spaces', () => {
    const now = 1_700_000_000_000;
    const vault: Vault = {
      id: 'v1',
      name: 'Chat',
      owner_id: 'u1',
      lock: 'none',
      ai_access: 'off',
      created_at: now - 1000,
      pin: null,
      hidden: false,
      members: 2,
    };
    const archivedVault: Vault = { ...vault, id: 'v2', name: 'Old', archived_at: now };

    const viewOncePhoto: Card = {
      id: 'c1',
      vaultId: 'v1',
      updatedAt: now,
      createdAt: now,
      deleted: false,
      seq: 1,
      type: 'note',
      title: 'Private secret password',
      content: { type: 'doc', content: [{ type: 'photo', attrs: { id: 'p1', mime: 'image/jpeg', facts: { place: { lat: 37.7, lng: -122.4 } } } }] },
      tags: [],
      media: 'photo',
      viewOnce: true,
    };
    const liveLocCard: Card = {
      id: 'c2',
      vaultId: 'v1',
      updatedAt: now,
      createdAt: now - 10_000,
      deleted: false,
      seq: 2,
      type: 'note',
      title: 'On my way',
      content: { type: 'doc', content: [{ type: 'paragraph' }] },
      tags: [],
      location: { lat: 37.77, lng: -122.41 },
      liveLocation: { active: true, expiresAt: now + 900_000, updatedAt: now },
    };
    const expiredCard: Card = {
      id: 'c3',
      vaultId: 'v1',
      updatedAt: now - 5000,
      createdAt: now - 5000,
      deleted: false,
      seq: 3,
      type: 'note',
      title: 'Gone soon',
      content: { type: 'doc', content: [{ type: 'paragraph' }] },
      tags: [],
      expiresAt: now - 1000,
    };

    // Photos gallery excludes view-once & expired.
    expect(photoDays([viewOncePhoto])).toHaveLength(0);

    // Search excludes view-once & expired.
    const search = buildSearch(buildIndex([viewOncePhoto, liveLocCard, expiredCard]));
    expect(search.search('password')).toHaveLength(0);
    expect(search.search('Gone')).toHaveLength(0);
    expect(search.search('way')).toHaveLength(1);

    // Map marks active live location and excludes view-once photo place.
    const pts = mapPoints([viewOncePhoto, liveLocCard], undefined, undefined, undefined, now);
    expect(pts).toHaveLength(1);
    expect(pts[0].id).toBe('c2');
    expect(pts[0].live).toBe(true);

    // Sidebar activity masks view-once preview.
    const act = computeVaultActivity([vault], [viewOncePhoto], new Map(), new Set(), 'u2', now);
    expect(act.get('v1')?.preview).toBe('View-once photo');

    // Archived space splitter.
    const split = splitArchivedVaults([vault, archivedVault]);
    expect(split.active.map((v) => v.id)).toEqual(['v1']);
    expect(split.archived.map((v) => v.id)).toEqual(['v2']);

    // Client expiry sweep picks expiredCard.
    const due = expiredCardsToDelete([viewOncePhoto, liveLocCard, expiredCard], [vault], new Set(), now);
    expect(due.map((c) => c.id)).toEqual(['c3']);
  });
});
