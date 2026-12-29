import { describe, expect, it } from 'vitest';
import { DRIVE_SCOPE } from './drive';
import { setup } from './testHarness';

/** Enough of Google's token endpoint and the Drive API to run the photo routes against. */
function fakeGoogle() {
  const files = new Map<string, { bytes: Uint8Array; parent: string }>();
  const names = new Map<string, string>();
  const calls: string[] = [];
  let refreshes = 0;
  let revoked = false;
  let email = 'ann@gmail.com';
  let folders = 0;
  const deleted: string[] = [];
  /** Moved to Drive's own trash, where they can be had back. */
  const trashed: string[] = [];
  // Files anyone may open by their link, and whether the account's Workspace forbids that.
  const shared = new Set<string>();
  let refuseSharing = false;
  let quota: { usage?: string; limit?: string; usageInDrive?: string; usageInDriveTrash?: string } | 'fail' = {
    usage: '5000000000',
    limit: '16106127360',
    usageInDrive: '3200000000',
    usageInDriveTrash: '100000000',
  };
  // Resumable uploads: what each session has so far, and whether Drive has dropped it.
  const sessions = new Map<string, { name: string; parent: string; size: number; bytes: number[]; dropped?: boolean }>();
  const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
  const fetcher = async (url: string, init: RequestInit = {}) => {
    calls.push(`${init.method ?? 'GET'} ${url.split('?')[0]}`);
    if (url.startsWith('https://oauth2.googleapis.com/token')) {
      const form = new URLSearchParams(String(init.body));
      if (form.get('client_secret') !== 'shh') return json({ error: 'invalid_client' }, 401);
      if (form.get('grant_type') === 'authorization_code') {
        return form.get('code') === 'good'
          ? json({ access_token: 'a1', refresh_token: 'r1', expires_in: 3600, scope: `openid email ${DRIVE_SCOPE}`, id_token: `x.${btoa(JSON.stringify({ email }))}.y` })
          : json({ error: 'invalid_grant' }, 400);
      }
      if (revoked) return json({ error: 'invalid_grant' }, 400);
      refreshes++;
      return json({ access_token: `a${refreshes + 1}`, expires_in: 3600 });
    }
    if (url.startsWith('https://oauth2.googleapis.com/revoke')) return new Response(null, { status: 200 });
    const auth = new Headers(init.headers).get('authorization');
    if (!auth?.startsWith('Bearer a')) return json({ error: 'unauthorized' }, 401);
    if (url.startsWith('https://www.googleapis.com/drive/v3/about?fields=storageQuota')) {
      return quota === 'fail' ? json({ error: 'backendError' }, 500) : json({ storageQuota: quota });
    }
    if (url.startsWith('https://www.googleapis.com/drive/v3/files?')) {
      const id = `folder-${++folders}`;
      // Slow enough that two uploads at once both make one.
      await new Promise((done) => setTimeout(done, 5));
      return json({ id });
    }
    const trash = init.method === 'PATCH' && url.match(/drive\/v3\/files\/([^/?]+)\?fields=id$/);
    if (trash) {
      expect(JSON.parse(String(init.body))).toEqual({ trashed: true });
      if (!files.has(trash[1])) return json({ error: 'not found' }, 404);
      trashed.push(trash[1]);
      return json({ id: trash[1] });
    }
    const gone = init.method === 'DELETE' && url.match(/drive\/v3\/files\/([^/?]+)$/);
    if (gone) {
      if (gone[1].startsWith('file-') && !files.delete(gone[1])) return json({ error: 'not found' }, 404);
      deleted.push(gone[1]);
      return new Response(null, { status: 204 });
    }
    if (url.includes('uploadType=resumable&fields=id')) {
      const meta = JSON.parse(String(init.body)) as { name: string; parents: string[] };
      const id = `s${sessions.size + 1}`;
      sessions.set(id, { name: meta.name, parent: meta.parents[0], size: Number(new Headers(init.headers).get('x-upload-content-length')), bytes: [] });
      return new Response(null, { status: 200, headers: { location: `https://www.googleapis.com/upload/drive/v3/files?uploadType=resumable&upload_id=${id}` } });
    }
    const upload = /upload_id=(\w+)/.exec(url)?.[1];
    if (upload) {
      const session = sessions.get(upload);
      if (!session || session.dropped) return json({ error: 'gone' }, 404);
      const range = new Headers(init.headers).get('content-range')!;
      const piece = /^bytes (\d+)-(\d+)\/(\d+)$/.exec(range);
      if (piece) {
        if (Number(piece[1]) !== session.bytes.length) return json({ error: 'out of order' }, 400);
        session.bytes.push(...new Uint8Array(init.body as ArrayBuffer));
      }
      if (session.bytes.length < session.size) return new Response(null, { status: 308, headers: session.bytes.length ? { range: `bytes=0-${session.bytes.length - 1}` } : {} });
      const id = `file-${files.size + 1}`;
      files.set(id, { bytes: new Uint8Array(session.bytes), parent: session.parent });
      names.set(id, session.name);
      return json({ id }, 200);
    }
    if (url.startsWith('https://www.googleapis.com/upload/drive/v3/files')) {
      const raw = new Uint8Array(init.body as ArrayBuffer);
      const text = new TextDecoder('latin1').decode(raw);
      const meta = JSON.parse(text.match(/\{"name"[^\r\n]*?\]\}/)![0]) as { name: string; parents: string[] };
      const parent = meta.parents[0];
      // The second part's body: after the metadata part's blank line, then its own.
      const start = text.indexOf('\r\n\r\n', text.indexOf('\r\n\r\n') + 4) + 4;
      const end = text.lastIndexOf('\r\n--');
      const id = `file-${files.size + 1}`;
      files.set(id, { bytes: raw.slice(start, end), parent });
      names.set(id, meta.name);
      return json({ id });
    }
    const perm = url.match(/drive\/v3\/files\/([^/?]+)\/permissions(?:\/(\w+))?/);
    if (perm) {
      if (!files.has(perm[1])) return json({ error: 'not found' }, 404);
      if (init.method === 'POST') {
        if (refuseSharing) return json({ error: { reason: 'publishOutNotPermitted' } }, 403);
        expect(JSON.parse(String(init.body))).toEqual({ role: 'reader', type: 'anyone' });
        shared.add(perm[1]);
        return json({ id: 'anyoneWithLink' });
      }
      if (init.method === 'DELETE' && perm[2] === 'anyoneWithLink') return shared.delete(perm[1]) ? new Response(null, { status: 204 }) : json({ error: 'not found' }, 404);
    }
    const viewLink = url.match(/drive\/v3\/files\/([^/?]+)\?fields=webViewLink$/);
    if (viewLink && files.has(viewLink[1])) return json({ webViewLink: `https://drive.google.com/file/d/${viewLink[1]}/view?usp=drivesdk` });
    const m = url.match(/drive\/v3\/files\/([^?]+)\?alt=media/);
    if (m && files.has(m[1])) {
      const bytes = files.get(m[1])!.bytes;
      const range = /^bytes=(\d+)-(\d*)$/.exec(new Headers(init.headers).get('range') ?? '');
      if (!range) return new Response(bytes.slice().buffer, { headers: { 'content-length': String(bytes.length) } });
      const end = range[2] ? Math.min(Number(range[2]), bytes.length - 1) : bytes.length - 1;
      const part = bytes.slice(Number(range[1]), end + 1);
      return new Response(part.buffer, { status: 206, headers: { 'content-length': String(part.length), 'content-range': `bytes ${range[1]}-${end}/${bytes.length}` } });
    }
    return json({ error: 'not found' }, 404);
  };
  return {
    fetcher,
    files,
    names,
    calls,
    deleted,
    trashed,
    sessions,
    shared,
    refuseSharing: () => (refuseSharing = true),
    setQuota: (q: typeof quota) => (quota = q),
    revoke: () => (revoked = true),
    refreshes: () => refreshes,
    signInAs: (address: string) => (email = address),
  };
}

function driveBindCookie(res: Response): string {
  const raw = res.headers.getSetCookie?.() ?? [res.headers.get('set-cookie') ?? ''];
  const hit = raw.find((h) => h.startsWith('notes_oauth_drive='));
  return hit ? hit.split(';')[0] : '';
}

async function connected(secret = 'shh') {
  const google = fakeGoogle();
  const t = setup({ googleFetch: google.fetcher, clientSecret: secret });
  const ann = await t.signIn('ann');
  const startRes = await t.call('/api/drive/connect', { method: 'POST' }, ann.cookie);
  const start = (await startRes.json()) as { url: string };
  const bindCookie = driveBindCookie(startRes);
  const state = new URL(start.url).searchParams.get('state')!;
  const back = await t.call(`/api/drive/callback?code=good&state=${state}`, {}, bindCookie);
  return { ...t, ...google, ann, start, back, state, bindCookie };
}

const jpeg = new Uint8Array([0xff, 0xd8, 0xff, 1, 2, 3, 0xff, 0xd9]);
const upload = (t: Awaited<ReturnType<typeof connected>>, id: string, cookie: string, vault: string, body: Uint8Array = jpeg) =>
  t.call(`/api/attachments/${id}?vault=${vault}&w=640&h=480`, { method: 'PUT', body: body.slice().buffer, headers: { 'content-type': 'image/jpeg' } }, cookie);

describe('photos in Google Drive', () => {
  it('connects Drive through Google and reports it', async () => {
    const t = await connected();
    const url = new URL(t.start.url);
    expect(url.origin).toBe('https://accounts.google.com');
    expect(url.searchParams.get('scope')).toContain(DRIVE_SCOPE);
    expect(url.searchParams.get('access_type')).toBe('offline');
    expect(url.searchParams.get('redirect_uri')).toBe('http://localhost/api/drive/callback');
    expect(t.back.status).toBe(302);
    expect(t.back.headers.get('location')).toBe('/settings?drive=connected');
    expect(await (await t.call('/api/drive', {}, t.ann.cookie)).json()).toEqual({ configured: true, connected: true, email: 'ann@gmail.com' });
    expect((await t.call(`/api/drive/callback?code=good&state=${t.state}`, {}, t.bindCookie)).headers.get('location')).toBe('/settings?drive=expired');
  });
  it('blocks cross-account Drive OAuth CSRF on web and native flows', async () => {
    const t = setup({ googleFetch: fakeGoogle().fetcher, clientSecret: 'shh' });
    const ann = await t.signIn('ann');
    const ben = await t.signIn('ben');
    // Web flow requires the HttpOnly binding cookie set by /drive/connect.
    const webStart = await t.call('/api/drive/connect', { method: 'POST' }, ann.cookie);
    const webState = new URL(((await webStart.json()) as { url: string }).url).searchParams.get('state')!;
    expect((await t.call(`/api/drive/callback?code=good&state=${webState}`)).headers.get('location')).toBe('/settings?drive=expired');
    expect((await t.call(`/api/drive/callback?code=good&state=${webState}`, {}, 'notes_oauth_drive=wrong')).headers.get('location')).toBe('/settings?drive=expired');
    // Even if a web session tries to pass app:true, it is still cookie-bound.
    const webAppStart = await t.call('/api/drive/connect', { method: 'POST', body: '{"app":true}' }, ann.cookie);
    const webAppState = new URL(((await webAppStart.json()) as { url: string }).url).searchParams.get('state')!;
    expect((await t.call(`/api/drive/callback?code=good&state=${webAppState}`)).headers.get('location')).toBe('notesapp://drive?result=expired');
    // Native Bearer flow rejects a callback carrying another user's web session cookie (phishing) without burning state.
    const annBearer = ann.cookie.replace(/^session=/, '');
    const nativeStart = await t.call('/api/drive/connect', { method: 'POST', body: '{"app":true}', headers: { Authorization: `Bearer ${annBearer}` } });
    const nativeState = new URL(((await nativeStart.json()) as { url: string }).url).searchParams.get('state')!;
    expect((await t.call(`/api/drive/callback?code=good&state=${nativeState}`, {}, ben.cookie)).headers.get('location')).toBe('notesapp://drive?result=expired');
    // The real native callback (ASWebAuthenticationSession with no cookie, or same-user cookie) still succeeds.
    expect((await t.call(`/api/drive/callback?code=good&state=${nativeState}`)).headers.get('location')).toBe('notesapp://drive?result=connected');
  });
  it('sends a native app back to itself once Drive is connected', async () => {
    const t = setup({ googleFetch: fakeGoogle().fetcher, clientSecret: 'shh' });
    const ann = await t.signIn('ann');
    const annBearer = ann.cookie.replace(/^session=/, '');
    const start = (await (await t.call('/api/drive/connect', { method: 'POST', body: '{"app":true}', headers: { Authorization: `Bearer ${annBearer}` } })).json()) as { url: string };
    const state = new URL(start.url).searchParams.get('state')!;
    expect((await t.call(`/api/drive/callback?code=good&state=${state}`)).headers.get('location')).toBe('notesapp://drive?result=connected');
    expect((await t.call(`/api/drive/callback?error=access_denied&state=${state}`)).headers.get('location')).toBe('notesapp://drive?result=denied');
  });
  it('sends a dev build back to its own scheme, beside the released app', async () => {
    const t = setup({ googleFetch: fakeGoogle().fetcher, clientSecret: 'shh' });
    const ann = await t.signIn('ann');
    const annBearer = ann.cookie.replace(/^session=/, '');
    const start = (await (await t.call('/api/drive/connect', { method: 'POST', body: '{"app":"dev"}', headers: { Authorization: `Bearer ${annBearer}` } })).json()) as { url: string };
    const state = new URL(start.url).searchParams.get('state')!;
    expect((await t.call(`/api/drive/callback?code=good&state=${state}`)).headers.get('location')).toBe('notesapp-dev://drive?result=connected');
    // Anything else asked for goes back to the web app.
    const other = (await (await t.call('/api/drive/connect', { method: 'POST', body: '{"app":"evil"}' }, ann.cookie)).json()) as { url: string };
    const otherState = new URL(other.url).searchParams.get('state')!;
    expect((await t.call(`/api/drive/callback?error=access_denied&state=${otherState}`)).headers.get('location')).toBe('/settings?drive=denied');
  });
  it('says when photos are not set up on the server', async () => {
    const t = setup();
    const ann = await t.signIn('ann');
    expect(await (await t.call('/api/drive', {}, ann.cookie)).json()).toEqual({ configured: false, connected: false, email: null });
    expect((await t.call('/api/drive/connect', { method: 'POST' }, ann.cookie)).status).toBe(503);
  });
  it('uploads into a photos folder and streams the photo back', async () => {
    const t = await connected();
    const res = await upload(t, 'photo-0001', t.ann.cookie, t.ann.vault);
    expect(res.status).toBe(201);
    expect(t.files.get('file-1')).toEqual({ bytes: jpeg, parent: 'folder-1' });
    expect((await upload(t, 'photo-0001', t.ann.cookie, t.ann.vault)).status).toBe(200);
    expect(t.files.size).toBe(1);
    const got = await t.call('/api/attachments/photo-0001', {}, t.ann.cookie);
    expect(got.headers.get('content-type')).toBe('image/jpeg');
    expect(got.headers.get('cache-control')).toContain('immutable');
    expect(new Uint8Array(await got.arrayBuffer())).toEqual(jpeg);
  });
  it('keeps one folder when two first uploads race', async () => {
    const t = await connected();
    const [a, b] = await Promise.all([upload(t, 'photo-0001', t.ann.cookie, t.ann.vault), upload(t, 'photo-0002', t.ann.cookie, t.ann.vault)]);
    expect([a.status, b.status]).toEqual([201, 201]);
    expect(new Set([...t.files.values()].map((f) => f.parent)).size).toBe(1);
    expect(t.deleted).toEqual(['folder-2']);
  });
  it('makes a new folder after reconnecting with another Google account, and keeps it for the same one', async () => {
    const t = await connected();
    await upload(t, 'photo-0001', t.ann.cookie, t.ann.vault);
    const reconnect = async () => {
      const startRes = await t.call('/api/drive/connect', { method: 'POST' }, t.ann.cookie);
      const start = (await startRes.json()) as { url: string };
      await t.call(`/api/drive/callback?code=good&state=${new URL(start.url).searchParams.get('state')}`, {}, driveBindCookie(startRes));
    };
    await reconnect();
    await upload(t, 'photo-0002', t.ann.cookie, t.ann.vault);
    t.signInAs('ann.other@gmail.com');
    await reconnect();
    await upload(t, 'photo-0003', t.ann.cookie, t.ann.vault);
    expect([...t.files.values()].map((f) => f.parent)).toEqual(['folder-1', 'folder-1', 'folder-2']);
  });
  it('only lets vault members upload or see a photo', async () => {
    const t = await connected();
    const ben = await t.signIn('ben');
    expect((await upload(t, 'photo-0001', ben.cookie, t.ann.vault)).status).toBe(404);
    await upload(t, 'photo-0001', t.ann.cookie, t.ann.vault);
    expect((await t.call('/api/attachments/photo-0001', {}, ben.cookie)).status).toBe(404);
    t.db.raw.exec(`INSERT INTO vault_members (vault_id, user_id, role) VALUES ('${t.ann.vault}', '${ben.user.id}', 'viewer')`);
    expect((await t.call('/api/attachments/photo-0001', {}, ben.cookie)).status).toBe(200);
  });
  it('sends a photo’s original as it is to whoever added it, and without where it was taken to the others unless the space shares that', async () => {
    const t = await connected();
    const ben = await t.signIn('ben');
    t.db.raw.exec(`INSERT INTO vault_members (vault_id, user_id, role) VALUES ('${t.ann.vault}', '${ben.user.id}', 'viewer')`);
    // A JPEG whose EXIF has a GPS directory with one entry: GPSLatitudeRef "N".
    const tiff = [0x4d, 0x4d, 0, 0x2a, 0, 0, 0, 8, 0, 1, 0x88, 0x25, 0, 4, 0, 0, 0, 1, 0, 0, 0, 26, 0, 0, 0, 0, 0, 1, 0, 1, 0, 2, 0, 0, 0, 2, 0x4e, 0, 0, 0, 0, 0, 0, 0];
    const app1 = [...Array.from('Exif\0\0', (ch) => ch.charCodeAt(0)), ...tiff];
    const photo = new Uint8Array([0xff, 0xd8, 0xff, 0xe1, 0, app1.length + 2, ...app1, 0xff, 0xd9]);
    await upload(t, 'photo-0009-original', t.ann.cookie, t.ann.vault, photo);
    const get = async (cookie: string) => new Uint8Array(await (await t.call('/api/attachments/photo-0009-original', {}, cookie)).arrayBuffer());
    expect(await get(t.ann.cookie)).toEqual(photo);
    const toBen = await get(ben.cookie);
    expect(toBen.length).toBe(photo.length);
    expect(toBen).not.toEqual(photo);
    const { saysPlace } = await import('../src/domain/exifPlace');
    expect(saysPlace(photo)).toBe(true);
    expect(saysPlace(toBen)).toBe(false);
    // Once the space shares where photos were taken, Ben gets it as it is.
    t.db.raw.exec(`UPDATE vaults SET chat_settings = '{"sharePlaces":true}' WHERE id = '${t.ann.vault}'`);
    expect(await get(ben.cookie)).toEqual(photo);
  });

  it('blanks the bytes that say where a video was shot in what it sends to the others, a piece at a time too', async () => {
    const t = await connected();
    const ben = await t.signIn('ben');
    t.db.raw.exec(`INSERT INTO vault_members (vault_id, user_id, role) VALUES ('${t.ann.vault}', '${ben.user.id}', 'viewer')`);
    // Nothing but the file says where: the server finds it, as for a Live Photo's clip or a native app's video.
    const where = '+34.9671+135.7727/';
    const box = (type: string, body: string): string => `\0\0\0${String.fromCharCode(8 + body.length)}${type}${body}`;
    const before = box('ftyp', 'qt  ') + box('mdat', '.'.repeat(40));
    const moov = box('moov', box('udta', box('\u00a9xyz', `\0${String.fromCharCode(where.length)}\0\0${where}`)));
    const clip = Uint8Array.from(before + moov, (ch) => ch.charCodeAt(0));
    const at = (before + moov).indexOf(where);
    for (const id of ['video-0009', 'photo-0009-motion'])
      expect((await t.call(`/api/attachments/${id}?vault=${t.ann.vault}&kind=file&name=Clip.mov`, { method: 'PUT', body: clip.slice().buffer, headers: { 'content-type': 'video/quicktime' } }, t.ann.cookie)).status).toBe(201);
    const get = async (cookie: string, range?: string, id = 'video-0009') => new TextDecoder('latin1').decode(await (await t.call(`/api/attachments/${id}`, range ? { headers: { range } } : {}, cookie)).arrayBuffer());
    expect(await get(t.ann.cookie)).toContain(where);
    expect(await get(ben.cookie)).toBe((before + moov).replace(where, ' '.repeat(where.length)));
    expect(await get(ben.cookie, undefined, 'photo-0009-motion')).not.toContain(where);
    // A piece starting inside them.
    expect(await get(ben.cookie, `bytes=${at + 3}-${at + 8}`)).toBe(' '.repeat(6));
    t.db.raw.exec(`UPDATE vaults SET chat_settings = '{"sharePlaces":true}' WHERE id = '${t.ann.vault}'`);
    expect(await get(ben.cookie)).toContain(where);
  });

  it('keeps where a photo was taken for whoever added it, and shows it to the others only where the space shares that', async () => {
    const t = await connected();
    const ben = await t.signIn('ben');
    t.db.raw.exec(`INSERT INTO vault_members (vault_id, user_id, role) VALUES ('${t.ann.vault}', '${ben.user.id}', 'editor')`);
    const put = (cookie: string, id: string, data: string) => t.call(`/api/photo-places/${id}`, { method: 'PUT', body: JSON.stringify({ vault: t.ann.vault, data }) }, cookie);
    const seen = async (cookie: string) => ((await (await t.call('/api/photo-places', {}, cookie)).json()) as { places: { photo_id: string; mine: boolean }[] }).places;
    expect((await put(t.ann.cookie, 'photo-0001', '{"lat":35,"lng":135}')).status).toBe(200);
    // Ann's is Ann's.
    expect((await put(ben.cookie, 'photo-0001', '{"lat":0,"lng":1}')).status).toBe(403);
    expect((await seen(t.ann.cookie)).map((p) => [p.photo_id, p.mine])).toEqual([['photo-0001', true]]);
    expect(await seen(ben.cookie)).toEqual([]);
    t.db.raw.exec(`UPDATE vaults SET chat_settings = '{"sharePlaces":true}' WHERE id = '${t.ann.vault}'`);
    expect((await seen(ben.cookie)).map((p) => [p.photo_id, p.mine])).toEqual([['photo-0001', false]]);
    // Even before Ann sets a place on a photo she uploaded, another editor cannot claim its place slot.
    await upload(t, 'photo-0002', t.ann.cookie, t.ann.vault);
    expect((await put(ben.cookie, 'photo-0002', '{"lat":0,"lng":1}')).status).toBe(403);
    expect((await put(t.ann.cookie, 'photo-0002', '{"lat":35,"lng":135}')).status).toBe(200);
  });

  it('keeps a file of any kind under its name, and sends it back only as a download', async () => {
    const t = await connected();
    const page = new TextEncoder().encode('<script>alert(1)</script>');
    const put = (id: string, mime: string, body: Uint8Array, name = 'a/b\u0001.html') =>
      t.call(`/api/attachments/${id}?vault=${t.ann.vault}&kind=file&name=${encodeURIComponent(name)}`, { method: 'PUT', body: body.slice().buffer, headers: { 'content-type': mime } }, t.ann.cookie);
    expect((await put('file-0001', 'text/html', page)).status).toBe(201);
    expect(t.names.get('file-1')).toBe('file-0001 a b.html');
    const got = await t.call('/api/attachments/file-0001', {}, t.ann.cookie);
    expect(got.headers.get('content-type')).toBe('text/html');
    expect(got.headers.get('content-disposition')).toBe('attachment');
    expect(got.headers.get('content-security-policy')).toBe('sandbox');
    expect(got.headers.get('x-content-type-options')).toBe('nosniff');
    expect(new Uint8Array(await got.arrayBuffer())).toEqual(page);
    // A photo still shows as itself.
    await upload(t, 'photo-0001', t.ann.cookie, t.ann.vault);
    expect((await t.call('/api/attachments/photo-0001', {}, t.ann.cookie)).headers.get('content-disposition')).toBeNull();
    // A file can be bigger than a photo, to a point; without the flag, the photo rules hold.
    expect((await put('file-0002', 'application/pdf', new Uint8Array(11 * 1024 * 1024))).status).toBe(201);
    expect((await put('file-0003', 'application/pdf', new Uint8Array(26 * 1024 * 1024))).status).toBe(413);
    expect((await put('file-0004', 'not a type', page)).status).toBe(400);
  });
  it('takes a big file in pieces, picks it up after a lost connection, and plays a video a range at a time', async () => {
    const t = await connected();
    const video = Uint8Array.from({ length: 10 }, (_, i) => i);
    const start = (query = '') =>
      t.call(`/api/attachments/video-0001/upload?vault=${t.ann.vault}&kind=file&name=Clip.mp4&size=10&w=1920&h=1080&d=90.5${query}`, { method: 'POST', headers: { 'content-type': 'video/mp4' } }, t.ann.cookie);
    const piece = (from: number, to: number) =>
      t.call('/api/attachments/video-0001/upload', { method: 'PUT', body: video.slice(from, to + 1).buffer, headers: { 'content-range': `bytes ${from}-${to}/10` } }, t.ann.cookie);
    expect(await (await start()).json()).toEqual({ next: 0 });
    expect(await (await piece(0, 3)).json()).toEqual({ next: 4 });
    // Asked again, as after a lost connection: Drive says how far it got, and no new session starts.
    expect(await (await start()).json()).toEqual({ next: 4 });
    expect(t.sessions.size).toBe(1);
    expect((await piece(2, 5)).status).toBe(502);
    expect((await piece(4, 12)).status).toBe(400);
    const done = await piece(4, 9);
    expect(done.status).toBe(201);
    expect(await done.json()).toEqual({ id: 'video-0001' });
    expect(t.files.get('file-1')!.bytes).toEqual(video);
    expect(t.names.get('file-1')).toBe('video-0001 Clip.mp4');
    expect(await (await start()).json()).toEqual({ id: 'video-0001' });

    const part = await t.call('/api/attachments/video-0001', { headers: { range: 'bytes=2-5' } }, t.ann.cookie);
    expect(part.status).toBe(206);
    expect(part.headers.get('content-range')).toBe('bytes 2-5/10');
    expect(part.headers.get('accept-ranges')).toBe('bytes');
    expect(part.headers.get('content-type')).toBe('video/mp4');
    expect([...new Uint8Array(await part.arrayBuffer())]).toEqual([2, 3, 4, 5]);
    const whole = await t.call('/api/attachments/video-0001', {}, t.ann.cookie);
    expect(whole.status).toBe(200);
    expect(whole.headers.get('content-length')).toBe('10');
    const listed = (await (await t.call('/api/attachments', {}, t.ann.cookie)).json()) as { attachments: { id: string; size: number; name: string }[] };
    // With its shape and length, for the Trash and for its block when it's put back.
    expect(listed.attachments).toEqual([expect.objectContaining({ id: 'video-0001', size: 10, name: 'Clip.mp4', mime: 'video/mp4', width: 1920, height: 1080, duration: 90.5 })]);
  });
  it('keeps a sealed one as bytes with no name, type or shape, in pieces too, and never shares it by link', async () => {
    const t = await connected();
    const sealed = Uint8Array.from({ length: 12 }, (_, i) => 200 - i);
    const put = await t.call(`/api/attachments/sealed-0001?vault=${t.ann.vault}&sealed=1&kind=file&name=Secret.pdf&w=10&h=10`, { method: 'PUT', body: sealed.slice().buffer, headers: { 'content-type': 'application/pdf' } }, t.ann.cookie);
    expect(put.status).toBe(201);
    expect(t.names.get('file-1')).toBe('sealed-0001');
    const got = await t.call('/api/attachments/sealed-0001', {}, t.ann.cookie);
    expect(got.headers.get('content-type')).toBe('application/octet-stream');
    expect(new Uint8Array(await got.arrayBuffer())).toEqual(sealed);
    // A sealed video, as big as a video may be, in pieces.
    const start = await t.call(`/api/attachments/sealed-0002/upload?vault=${t.ann.vault}&sealed=1&size=4&name=Clip.mp4`, { method: 'POST', headers: { 'content-type': 'video/mp4' } }, t.ann.cookie);
    expect(await start.json()).toEqual({ next: 0 });
    const done = await t.call('/api/attachments/sealed-0002/upload', { method: 'PUT', body: new Uint8Array([1, 2, 3, 4]).buffer, headers: { 'content-range': 'bytes 0-3/4' } }, t.ann.cookie);
    expect(done.status).toBe(201);
    expect(t.names.get('file-2')).toBe('sealed-0002');
    expect((await t.call(`/api/attachments/sealed-0003/upload?vault=${t.ann.vault}&sealed=1&size=${100 * 1024 ** 2}`, { method: 'POST' }, t.ann.cookie)).status).toBe(200);
    const listed = (await (await t.call('/api/attachments', {}, t.ann.cookie)).json()) as { attachments: unknown[] };
    expect(listed.attachments).toEqual([
      expect.objectContaining({ id: 'sealed-0001', mime: 'application/octet-stream', name: null, width: null, height: null, sealed: 1 }),
      expect.objectContaining({ id: 'sealed-0002', mime: 'application/octet-stream', name: null, duration: null, sealed: 1 }),
    ]);
    // Trashed, it keeps no name a device sends; and it's never shared by link.
    await t.call('/api/attachments/state', { method: 'POST', body: JSON.stringify({ trash: [{ id: 'sealed-0001', from: 'card-1', name: 'Secret.pdf' }], keep: [] }), headers: { 'content-type': 'application/json' } }, t.ann.cookie);
    const trashed = (await (await t.call('/api/attachments', {}, t.ann.cookie)).json()) as { attachments: { id: string; name: string | null; trashed_from: string | null }[] };
    expect(trashed.attachments[0]).toMatchObject({ id: 'sealed-0001', name: null, trashed_from: 'card-1' });
    expect(await (await t.call('/api/attachments/sealed-0002/link', {}, t.ann.cookie)).json()).toEqual({ url: null, can: false });
    expect((await t.call('/api/attachments/sealed-0002/link', { method: 'POST' }, t.ann.cookie)).status).toBe(404);
  });
  it('starts a piece-by-piece upload again once Drive has dropped it, and keeps to its sizes and vaults', async () => {
    const t = await connected();
    const start = (size: number, mime = 'video/mp4', vault = t.ann.vault, cookie = t.ann.cookie) =>
      t.call(`/api/attachments/video-0002/upload?vault=${vault}&kind=file&name=a.mp4&size=${size}`, { method: 'POST', headers: { 'content-type': mime } }, cookie);
    expect((await start(4)).status).toBe(200);
    t.sessions.get('s1')!.dropped = true;
    const lost = await t.call('/api/attachments/video-0002/upload', { method: 'PUT', body: new Uint8Array([1, 2]).buffer, headers: { 'content-range': 'bytes 0-1/4' } }, t.ann.cookie);
    expect(lost.status).toBe(409);
    expect(await lost.json()).toEqual({ error: 'upload_expired' });
    expect(await (await start(4)).json()).toEqual({ next: 0 });
    expect(t.sessions.size).toBe(2);
    // Another size for the same ID, too big a file, one that isn't a video over 25 MB, and someone else's vault.
    expect((await start(5)).status).toBe(409);
    expect((await start(2 * 1024 ** 3)).status).toBe(413);
    expect((await t.call(`/api/attachments/file-00003/upload?vault=${t.ann.vault}&kind=file&size=${30 * 1024 ** 2}`, { method: 'POST', headers: { 'content-type': 'application/pdf' } }, t.ann.cookie)).status).toBe(413);
    // A photo's original, as it came from the camera, may be far bigger than another file.
    const original = (size: number) => t.call(`/api/attachments/photo-0009-original/upload?vault=${t.ann.vault}&kind=file&name=IMG.DNG&size=${size}`, { method: 'POST', headers: { 'content-type': 'image/x-adobe-dng' } }, t.ann.cookie);
    expect((await original(90 * 1024 ** 2)).status).toBe(200);
    expect((await original(300 * 1024 ** 2)).status).toBe(413);
    const ben = await t.signIn('ben');
    expect((await start(4, 'video/mp4', t.ann.vault, ben.cookie)).status).toBe(404);
    // Nor can he take Ann's upload over by starting it again in his own vault, with his own Drive connected.
    const linkRes = await t.call('/api/drive/connect', { method: 'POST' }, ben.cookie);
    const link = (await linkRes.json()) as { url: string };
    await t.call(`/api/drive/callback?code=good&state=${new URL(link.url).searchParams.get('state')}`, {}, driveBindCookie(linkRes));
    const sessions = t.sessions.size;
    expect((await start(4, 'video/mp4', `vault-${ben.user.id}`, ben.cookie)).status).toBe(409);
    expect(t.sessions.size).toBe(sessions);
    expect((await t.call('/api/attachments/video-0002/upload', { method: 'PUT', body: new Uint8Array([1]).buffer, headers: { 'content-range': 'bytes 0-0/4' } }, ben.cookie)).status).toBe(409);
  });
  it('rejects bad uploads', async () => {
    const t = await connected();
    expect((await t.call(`/api/attachments/photo-0001?vault=${t.ann.vault}`, { method: 'PUT', body: 'x', headers: { 'content-type': 'text/html' } }, t.ann.cookie)).status).toBe(400);
    expect((await upload(t, 'bad id!', t.ann.cookie, t.ann.vault)).status).toBe(400);
    expect((await upload(t, 'photo-0002', t.ann.cookie, t.ann.vault, new Uint8Array(0))).status).toBe(413);
    // Oversized Content-Length is rejected with 413 before buffering the stream.
    expect((await t.call(`/api/attachments/photo-0003?vault=${t.ann.vault}`, { method: 'PUT', body: jpeg.slice().buffer, headers: { 'content-type': 'image/jpeg', 'content-length': String(20 * 1024 * 1024) } }, t.ann.cookie)).status).toBe(413);
  });

  it('rejects plaintext resumable upload after vault encryption and bad piece content-range headers', async () => {
    const t = await connected();
    // Start a plaintext resumable upload in an open vault.
    expect((await t.call(`/api/attachments/video-enc-1/upload?vault=${t.ann.vault}&kind=file&name=a.mp4&size=10`, { method: 'POST', headers: { 'content-type': 'video/mp4' } }, t.ann.cookie)).status).toBe(200);
    // Inverted content-range (start > end) and oversized piece range are rejected with 400.
    expect((await t.call('/api/attachments/video-enc-1/upload', { method: 'PUT', body: new Uint8Array([1]).buffer, headers: { 'content-range': 'bytes 5-2/10' } }, t.ann.cookie)).status).toBe(400);
    // Mismatched sealed flag on resume returns 409.
    expect((await t.call(`/api/attachments/video-enc-1/upload?vault=${t.ann.vault}&sealed=1&size=10`, { method: 'POST', headers: { 'content-type': 'video/mp4' } }, t.ann.cookie)).status).toBe(409);
    // Now encrypt the vault: resuming plaintext upload must return 403 and clear the stale plaintext session so a sealed upload can start.
    t.db.raw.exec(`UPDATE vaults SET encryption = '{"version":1}' WHERE id = '${t.ann.vault}'`);
    expect((await t.call(`/api/attachments/video-enc-1/upload?vault=${t.ann.vault}&kind=file&name=a.mp4&size=10`, { method: 'POST', headers: { 'content-type': 'video/mp4' } }, t.ann.cookie)).status).toBe(403);
    expect((await t.call(`/api/attachments/video-enc-1/upload?vault=${t.ann.vault}&sealed=1&size=10`, { method: 'POST', headers: { 'content-type': 'video/mp4' } }, t.ann.cookie)).status).toBe(200);
    // Oversized Content-Length on piece PUT returns 413 (> MAX_PIECE_BYTES = 16 MB).
    expect((await t.call('/api/attachments/video-enc-1/upload', { method: 'PUT', body: new Uint8Array([1, 2]).buffer, headers: { 'content-range': 'bytes 0-1/10', 'content-length': String(17 * 1024 * 1024) } }, t.ann.cookie)).status).toBe(413);
  });

  it('fails closed with 409 place_kept if stripping video location fails for a non-owner viewer', async () => {
    const t = await connected();
    const ben = await t.signIn('ben');
    t.db.raw.exec(`INSERT INTO vault_members (vault_id, user_id, role) VALUES ('${t.ann.vault}', '${ben.user.id}', 'viewer')`);
    // Upload a video whose cached place_bytes is corrupted JSON (triggers a parser error inside videoPlaceBytes).
    const clip = new Uint8Array([0, 0, 0, 12, 0x66, 0x74, 0x79, 0x70, 0x71, 0x74, 0x20, 0x20]);
    expect((await t.call(`/api/attachments/video-bad-1?vault=${t.ann.vault}&kind=file&name=Bad.mp4`, { method: 'PUT', body: clip.slice().buffer, headers: { 'content-type': 'video/mp4' } }, t.ann.cookie)).status).toBe(201);
    t.db.raw.exec(`UPDATE attachments SET place_bytes = '{corrupt' WHERE id = 'video-bad-1'`);
    // Owner still gets their own video.
    expect((await t.call('/api/attachments/video-bad-1', {}, t.ann.cookie)).status).toBe(200);
    // Another member in a non-sharePlaces space gets 409 place_kept (not 500 or leaked raw bytes).
    const res = await t.call('/api/attachments/video-bad-1', {}, ben.cookie);
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: 'place_kept' });
  });
  it('refreshes the access token, and treats a revoked grant as disconnected', async () => {
    const t = await connected();
    t.advance(2 * 3600_000);
    expect((await upload(t, 'photo-0001', t.ann.cookie, t.ann.vault)).status).toBe(201);
    expect(t.refreshes()).toBe(1);
    t.advance(2 * 3600_000);
    t.revoke();
    expect(await (await upload(t, 'photo-0002', t.ann.cookie, t.ann.vault)).json()).toEqual({ error: 'drive_not_connected' });
    expect(((await (await t.call('/api/drive', {}, t.ann.cookie)).json()) as { connected: boolean }).connected).toBe(false);
  });
  it('needs Drive connected before uploading, and can disconnect', async () => {
    const t = await connected();
    expect((await t.call('/api/drive', { method: 'DELETE' }, t.ann.cookie)).status).toBe(200);
    expect(t.calls).toContain('POST https://oauth2.googleapis.com/revoke');
    expect((await upload(t, 'photo-0001', t.ann.cookie, t.ann.vault)).status).toBe(409);
  });
  it('sends a declined or broken connection back to settings', async () => {
    const t = await connected();
    expect((await t.call('/api/drive/callback?error=access_denied&state=x')).headers.get('location')).toBe('/settings?drive=denied');
    const againRes = await t.call('/api/drive/connect', { method: 'POST' }, t.ann.cookie);
    const again = (await againRes.json()) as { url: string };
    const state = new URL(again.url).searchParams.get('state')!;
    expect((await t.call(`/api/drive/callback?code=bad&state=${state}`, {}, driveBindCookie(againRes))).headers.get('location')).toBe('/settings?drive=failed');
  });
});

describe('photos and files in the Trash', () => {
  const state = (t: Awaited<ReturnType<typeof connected>>, cookie: string, body: unknown) =>
    t.call('/api/attachments/state', { method: 'POST', body: JSON.stringify(body) }, cookie);
  const list = async (t: Awaited<ReturnType<typeof connected>>, cookie: string) =>
    ((await (await t.call('/api/attachments', {}, cookie)).json()) as { attachments: { id: string; name: string | null; trashed_at: number | null; trashed_from: string | null }[] }).attachments;
  const card = (id: string, vault: string, payload: unknown) => ({ id, vault_id: vault, updated_at: 1, deleted: false, seq: 0, payload: JSON.stringify(payload) });

  it('lists them, trashes one no entry holds, and puts it back', async () => {
    const t = await connected();
    await upload(t, 'photo-0001', t.ann.cookie, t.ann.vault);
    await t.call(`/api/attachments/file-0001?vault=${t.ann.vault}&kind=file&name=${encodeURIComponent('Lease.pdf')}`, { method: 'PUT', body: new Uint8Array([1, 2]).buffer, headers: { 'content-type': 'application/pdf' } }, t.ann.cookie);
    expect((await list(t, t.ann.cookie)).map((a) => [a.id, a.name, a.trashed_at])).toEqual([
      ['photo-0001', null, null],
      ['file-0001', 'Lease.pdf', null],
    ]);
    expect((await state(t, t.ann.cookie, { trash: [{ id: 'photo-0001', from: 'card-1' }] })).status).toBe(200);
    const [photo] = await list(t, t.ann.cookie);
    expect(photo.trashed_at).toBeGreaterThan(0);
    expect(photo.trashed_from).toBe('card-1');
    // Trashed again, it keeps when and where from.
    t.advance(5000);
    await state(t, t.ann.cookie, { trash: [{ id: 'photo-0001', from: 'card-2' }] });
    expect((await list(t, t.ann.cookie))[0]).toMatchObject({ trashed_at: photo.trashed_at, trashed_from: 'card-1' });
    await state(t, t.ann.cookie, { keep: ['photo-0001'] });
    expect((await list(t, t.ann.cookie))[0]).toMatchObject({ trashed_at: null, trashed_from: null });
  });

  it("won't trash or delete one an entry it can read holds, in the journal or the Trash", async () => {
    const t = await connected();
    await upload(t, 'photo-0001', t.ann.cookie, t.ann.vault);
    await t.push(t.ann.cookie, [{ ...card('card-1', t.ann.vault, { type: 'note', title: '', tags: [], createdAt: 1, content: { type: 'doc', content: [{ type: 'photo', attrs: { id: 'photo-0001' } }] } }), deleted: true }]);
    await state(t, t.ann.cookie, { trash: [{ id: 'photo-0001' }] });
    expect((await list(t, t.ann.cookie))[0].trashed_at).toBeNull();
    // Sent there before the entry came back, it can't be deleted while the entry holds it.
    t.db.raw.exec(`UPDATE attachments SET trashed_at = 1 WHERE id = 'photo-0001'`);
    const res = await t.call('/api/attachments/photo-0001', { method: 'DELETE' }, t.ann.cookie);
    expect(res.status).toBe(409);
    expect(t.files.size).toBe(1);
  });

  it('protects attachments while an encrypted scheduled card is pending or referenced in sticker drafts', async () => {
    const t = await connected();
    await upload(t, 'photo-sched-1', t.ann.cookie, t.ann.vault);
    await upload(t, 'sticker-draft-1', t.ann.cookie, t.ann.vault);
    // An encrypted scheduled_cards row in the same vault cannot be inspected by the server, so it protects vault attachments until delivered.
    t.db.raw.exec(
      `INSERT INTO scheduled_cards (id, vault_id, user_id, send_at, payload, remind, remind_scope, sent_at, created_at, updated_at) VALUES ('sc-1', '${t.ann.vault}', '${t.ann.user.id}', 9999999999999, 'e1:ciphertext', 0, 'me', NULL, 1, 1)`,
    );
    await state(t, t.ann.cookie, { trash: [{ id: 'photo-sched-1' }] });
    expect((await list(t, t.ann.cookie)).find((a) => a.id === 'photo-sched-1')?.trashed_at).toBeNull();
    t.db.raw.exec(`UPDATE attachments SET trashed_at = 1 WHERE id = 'photo-sched-1'`);
    expect((await t.call('/api/attachments/photo-sched-1', { method: 'DELETE' }, t.ann.cookie)).status).toBe(409);

    // Once the scheduled card is delivered, photo-sched-1 can be trashed, while sticker-draft-1 held in drafts(kind='stickers') stays protected.
    t.db.raw.exec(`UPDATE scheduled_cards SET sent_at = 2 WHERE id = 'sc-1'`);
    t.db.raw.exec(`UPDATE attachments SET trashed_at = NULL WHERE id = 'photo-sched-1'`);
    t.db.raw.exec(
      `INSERT INTO drafts (user_id, kind, key, body, updated_at) VALUES ('${t.ann.user.id}', 'stickers', 'all', '{"items":[{"attachmentId":"sticker-draft-1"}]}', 1)`,
    );
    await state(t, t.ann.cookie, { trash: [{ id: 'photo-sched-1' }, { id: 'sticker-draft-1' }] });
    const after = await list(t, t.ann.cookie);
    expect(after.find((a) => a.id === 'photo-sched-1')?.trashed_at).not.toBeNull();
    expect(after.find((a) => a.id === 'sticker-draft-1')?.trashed_at).toBeNull();
  });

  it('counts an entry moved to another of its people\'s vaults, but not a stranger\'s', async () => {
    const t = await connected();
    await upload(t, 'photo-0001', t.ann.cookie, t.ann.vault);
    await upload(t, 'photo-0002', t.ann.cookie, t.ann.vault);
    const other = (await (await t.call('/api/vaults', { method: 'POST', body: JSON.stringify({ name: 'Work' }) }, t.ann.cookie)).json()) as { id: string };
    const body = (id: string) => ({ type: 'note', title: '', tags: [], createdAt: 1, content: { type: 'doc', content: [{ type: 'photo', attrs: { id } }] } });
    await t.push(t.ann.cookie, [card('card-1', other.id, body('photo-0001'))]);
    // Someone else's card naming it can't hold it: they can't see it.
    const ben = await t.signIn('ben');
    await t.push(ben.cookie, [card('card-2', ben.vault, body('photo-0002'))]);
    await state(t, t.ann.cookie, { trash: [{ id: 'photo-0001' }, { id: 'photo-0002' }] });
    expect((await list(t, t.ann.cookie)).map((a) => [a.id, !!a.trashed_at])).toEqual([
      ['photo-0001', false],
      ['photo-0002', true],
    ]);
  });

  it('deletes one in the Trash from Drive and the server, and nothing else', async () => {
    const t = await connected();
    await upload(t, 'photo-0001', t.ann.cookie, t.ann.vault);
    await upload(t, 'photo-0002', t.ann.cookie, t.ann.vault);
    // Not in the Trash, as when put back on another device: kept, not taken for gone.
    expect(await (await t.call('/api/attachments/photo-0001', { method: 'DELETE' }, t.ann.cookie)).json()).toEqual({ error: 'in_use' });
    expect((await t.call('/api/attachments/photo-9999', { method: 'DELETE' }, t.ann.cookie)).status).toBe(404);
    await state(t, t.ann.cookie, { trash: [{ id: 'photo-0001' }] });
    expect((await t.call('/api/attachments/photo-0001', { method: 'DELETE' }, t.ann.cookie)).status).toBe(200);
    // In Drive's own trash, where it can still be had back.
    expect([t.trashed, t.deleted]).toEqual([['file-1'], []]);
    expect((await list(t, t.ann.cookie)).map((a) => a.id)).toEqual(['photo-0002']);
    expect((await t.call('/api/attachments/photo-0001', {}, t.ann.cookie)).status).toBe(404);
  });

  it('erases one that was ever in a view-once or disappearing entry, whichever came first, the photo or its entry', async () => {
    const t = await connected();
    const video = { type: 'file', attrs: { id: 'video-0001', name: 'v.mp4', mime: 'video/mp4', size: 1, poster: 'poster-0001' } };
    const holding = (more: object, ...content: object[]) => ({ type: 'note', title: '', tags: [], createdAt: 1, content: { type: 'doc', content }, ...more });
    const photo = (id: string) => ({ type: 'photo', attrs: { id } });
    const entries = [
      card('once', t.ann.vault, holding({ viewOnce: true }, photo('photo-0001'), video)),
      card('brief', t.ann.vault, holding({ expiresAt: 9_000_000_000_000 }, photo('photo-0002'))),
      card('plain', t.ann.vault, holding({}, photo('photo-0003'))),
    ];
    const ids = ['photo-0001', 'poster-0001', 'photo-0002', 'photo-0003'];
    const erased = async () => (await t.db.prepare(`SELECT id FROM attachments WHERE erase = 1 ORDER BY id`).all<{ id: string }>()).results.map((r) => r.id);
    await upload(t, 'photo-0001', t.ann.cookie, t.ann.vault);
    await upload(t, 'poster-0001', t.ann.cookie, t.ann.vault);
    await t.push(t.ann.cookie, entries);
    expect(await erased()).toEqual(['photo-0001', 'poster-0001']);
    await upload(t, 'photo-0002', t.ann.cookie, t.ann.vault);
    await upload(t, 'photo-0003', t.ann.cookie, t.ann.vault);
    expect(await erased()).toEqual(['photo-0001', 'photo-0002', 'poster-0001']);

    // Their entries are long gone by the time they're deleted.
    t.db.raw.exec(`UPDATE cards SET deleted = 1, payload = '{}', expires_at = NULL`);
    await state(t, t.ann.cookie, { trash: ids.map((id) => ({ id })) });
    for (const id of ids) expect((await t.call(`/api/attachments/${id}`, { method: 'DELETE' }, t.ann.cookie)).status).toBe(200);
    expect(t.deleted.sort()).toEqual(['file-1', 'file-2', 'file-3']);
    expect(t.trashed).toEqual(['file-4']);
  });

  it('forgets one with no Drive file, and leaves those in vaults it may not change alone', async () => {
    const t = await connected();
    const ben = await t.signIn('ben');
    t.db.raw.exec(
      `INSERT INTO attachments (id, owner_id, vault_id, drive_file_id, mime, size, created_at, trashed_at) VALUES ('demo-photo-x', '${t.ann.user.id}', '${t.ann.vault}', '', 'image/jpeg', 10, 1, 1)`,
    );
    t.db.raw.exec(`INSERT INTO vault_members (vault_id, user_id, role) VALUES ('${t.ann.vault}', '${ben.user.id}', 'viewer')`);
    await upload(t, 'photo-0001', t.ann.cookie, t.ann.vault);
    await state(t, ben.cookie, { trash: [{ id: 'photo-0001' }], keep: ['demo-photo-x'] });
    expect((await list(t, ben.cookie)).map((a) => [a.id, !!a.trashed_at])).toEqual([
      ['demo-photo-x', true],
      ['photo-0001', false],
    ]);
    expect((await t.call('/api/attachments/demo-photo-x', { method: 'DELETE' }, ben.cookie)).status).toBe(404);
    expect((await t.call('/api/attachments/demo-photo-x', { method: 'DELETE' }, t.ann.cookie)).status).toBe(200);
    expect(t.calls.some((c) => c.startsWith('DELETE'))).toBe(false);
    expect((await list(t, t.ann.cookie)).map((a) => a.id)).toEqual(['photo-0001']);
  });
});

describe('photos, videos and files shared by their Google Drive link', () => {
  type LinkState = { url: string | null; can: boolean };
  const state = async (t: Awaited<ReturnType<typeof connected>>, cookie: string) => (await (await t.call('/api/attachments/photo-0001/link', {}, cookie)).json()) as LinkState;
  const share = (t: Awaited<ReturnType<typeof connected>>, cookie: string, id = 'photo-0001') => t.call(`/api/attachments/${id}/link`, { method: 'POST' }, cookie);
  const stop = (t: Awaited<ReturnType<typeof connected>>, cookie: string) => t.call('/api/attachments/photo-0001/link', { method: 'DELETE' }, cookie);

  it('shares one by link, says so to its vault, and stops', async () => {
    const t = await connected();
    await upload(t, 'photo-0001', t.ann.cookie, t.ann.vault);
    expect(await state(t, t.ann.cookie)).toEqual({ url: null, can: true });
    const res = await share(t, t.ann.cookie);
    const link = 'https://drive.google.com/file/d/file-1/view?usp=drivesdk';
    expect(await res.json()).toEqual({ url: link });
    expect(t.shared.has('file-1')).toBe(true);
    // Again is fine, with the same link.
    expect(await (await share(t, t.ann.cookie)).json()).toEqual({ url: link });
    expect(await state(t, t.ann.cookie)).toEqual({ url: link, can: true });
    expect((await stop(t, t.ann.cookie)).status).toBe(200);
    expect(t.shared.size).toBe(0);
    expect(await state(t, t.ann.cookie)).toEqual({ url: null, can: true });
    // Stopped already, or by hand in Drive: still fine.
    expect((await stop(t, t.ann.cookie)).status).toBe(200);
  });

  it("lets only those who can change its vault share it, and never from a private vault", async () => {
    const t = await connected();
    const ben = await t.signIn('ben');
    await upload(t, 'photo-0001', t.ann.cookie, t.ann.vault);
    expect((await t.call('/api/attachments/photo-0001/link', {}, ben.cookie)).status).toBe(404);
    expect((await share(t, ben.cookie)).status).toBe(404);
    t.db.raw.exec(`INSERT INTO vault_members (vault_id, user_id, role) VALUES ('${t.ann.vault}', '${ben.user.id}', 'viewer')`);
    await share(t, t.ann.cookie);
    // A viewer sees the link, as anyone with it may, but can't share or stop it.
    expect(await state(t, ben.cookie)).toEqual({ url: expect.stringContaining('file-1'), can: false });
    expect((await share(t, ben.cookie)).status).toBe(404);
    expect((await stop(t, ben.cookie)).status).toBe(404);
    expect(t.shared.size).toBe(1);
    t.db.raw.exec(`UPDATE vaults SET encryption = '{}' WHERE id = '${t.ann.vault}'`);
    expect((await state(t, t.ann.cookie)).can).toBe(false);
    expect((await share(t, t.ann.cookie)).status).toBe(404);
  });

  it("says when Drive won't share it, and that the demo's have no Drive link", async () => {
    const t = await connected();
    await upload(t, 'photo-0001', t.ann.cookie, t.ann.vault);
    t.refuseSharing();
    const refused = await share(t, t.ann.cookie);
    expect([refused.status, await refused.json()]).toEqual([403, { error: 'drive_refused' }]);
    expect((await state(t, t.ann.cookie)).url).toBeNull();
    t.db.raw.exec(
      `INSERT INTO attachments (id, owner_id, vault_id, drive_file_id, mime, size, created_at) VALUES ('demo-photo-x', '${t.ann.user.id}', '${t.ann.vault}', '', 'image/jpeg', 10, 1)`,
    );
    const demo = await share(t, t.ann.cookie, 'demo-photo-x');
    expect([demo.status, await demo.json()]).toEqual([409, { error: 'not_in_drive' }]);
  });

  it('blocks Drive link sharing for trashed, view-once, expired, and GPS-protected originals/videos, enforces view-once/expired download gates & no-store, and masks anonymous photo-places user_id', async () => {
    const t = await connected();
    const ben = await t.signIn('ben');
    const shared = (await (
      await t.call('/api/vaults', { method: 'POST', body: JSON.stringify({ name: 'Team' }) }, t.ann.cookie)
    ).json()) as { id: string };
    await t.call(`/api/vaults/${shared.id}/members`, { method: 'POST', body: JSON.stringify({ email: ben.user.email, role: 'editor' }) }, t.ann.cookie);

    // Upload view-once photo, expired photo, trashed photo, and Ann's original photo (GPS-protected in non-sharePlaces space).
    await upload(t, 'photo-vo-01', t.ann.cookie, shared.id);
    await upload(t, 'photo-exp-01', t.ann.cookie, shared.id);
    await upload(t, 'photo-trash-01', t.ann.cookie, shared.id);
    await upload(t, 'photo-gps-01-original', t.ann.cookie, shared.id);
    await t.db.prepare(`UPDATE attachments SET trashed_at = 100 WHERE id = 'photo-trash-01'`).run();

    await t.push(t.ann.cookie, [
      {
        id: 'card-vo-att',
        vault_id: shared.id,
        updated_at: 1_000,
        deleted: false,
        seq: 0,
        payload: JSON.stringify({
          type: 'note',
          title: '',
          viewOnce: true,
          tags: [],
          createdAt: 1_000,
          content: { type: 'doc', content: [{ type: 'photo', attrs: { id: 'photo-vo-01' } }] },
        }),
      },
      {
        id: 'card-exp-att',
        vault_id: shared.id,
        updated_at: 1_000,
        deleted: false,
        seq: 0,
        expires_at: 500,
        payload: JSON.stringify({
          type: 'note',
          title: '',
          expiresAt: 500,
          tags: [],
          createdAt: 100,
          content: { type: 'doc', content: [{ type: 'photo', attrs: { id: 'photo-exp-01' } }] },
        }),
      },
    ]);

    // Link sharing is blocked for trashed, view-once, expired, and another member's GPS-protected original.
    expect((await share(t, t.ann.cookie, 'photo-trash-01')).status).toBe(404);
    expect((await share(t, t.ann.cookie, 'photo-vo-01')).status).toBe(404);
    expect((await share(t, t.ann.cookie, 'photo-exp-01')).status).toBe(404);
    expect((await share(t, ben.cookie, 'photo-gps-01-original')).status).toBe(404);
    expect(((await (await t.call('/api/attachments/photo-gps-01-original/link', {}, ben.cookie)).json()) as LinkState).can).toBe(false);

    // Download: unviewed view-once photo succeeds with Cache-Control: private, no-store.
    const firstGet = await t.call('/api/attachments/photo-vo-01', {}, ben.cookie);
    expect(firstGet.status).toBe(200);
    expect(firstGet.headers.get('cache-control')).toBe('private, no-store');

    // Once Ben consumes card-vo-att, re-downloading photo-vo-01 returns 404 — even if Ben creates a normal note mentioning the ID.
    expect((await t.call('/api/cards/card-vo-att/view-once', { method: 'POST' }, ben.cookie)).status).toBe(200);
    await t.push(ben.cookie, [
      {
        id: 'card-spoof-vo',
        vault_id: shared.id,
        updated_at: 2_000,
        deleted: false,
        seq: 0,
        payload: JSON.stringify({
          type: 'note',
          title: 'photo-vo-01',
          tags: [],
          createdAt: 2_000,
          content: { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'photo-vo-01' }] }] },
        }),
      },
    ]);
    expect((await t.call('/api/attachments/photo-vo-01', {}, ben.cookie)).status).toBe(404);
    expect((await share(t, ben.cookie, 'photo-vo-01')).status).toBe(404);
    expect((await t.call('/api/attachments/photo-vo-01/link', {}, ben.cookie)).status).toBe(404);

    // Even if Ann previously shared her own original's Drive link, GET /link masks url=null for Ben while sharePlaces is off.
    expect((await share(t, t.ann.cookie, 'photo-gps-01-original')).status).toBe(200);
    expect(await (await t.call('/api/attachments/photo-gps-01-original/link', {}, ben.cookie)).json()).toEqual({ url: null, can: false });

    // Expired disappearing attachment returns 404 even before cron runs.
    expect((await t.call('/api/attachments/photo-exp-01', {}, ben.cookie)).status).toBe(404);

    // Anonymous member's user_id in GET /photo-places is masked to alias_id for other members.
    await t.call(`/api/vaults/${shared.id}`, { method: 'PATCH', body: JSON.stringify({ chat: { sharePlaces: true } }) }, t.ann.cookie);
    await t.db
      .prepare(`UPDATE vault_members SET alias = 'Fox', alias_id = 'anon-ann-1' WHERE vault_id = ? AND user_id = ?`)
      .bind(shared.id, t.ann.user.id)
      .run();
    await t.call(
      '/api/photo-places/photo-gps-01-original',
      { method: 'PUT', body: JSON.stringify({ vault: shared.id, data: JSON.stringify({ lat: 37.4, lng: -122.1 }) }) },
      t.ann.cookie,
    );
    const benPlaces = (await (await t.call('/api/photo-places', {}, ben.cookie)).json()) as { places: { photo_id: string; user_id: string; mine: boolean }[] };
    const found = benPlaces.places.find((p) => p.photo_id === 'photo-gps-01-original');
    expect(found).toMatchObject({ user_id: 'anon-ann-1', mine: false });
    expect(found?.user_id).not.toBe(t.ann.user.id);
  });
});

describe('Google Drive storage meter', () => {
  it('returns storageQuota from Drive about.get plus bytes uploaded by this app', async () => {
    const t = await connected();
    await upload(t, 'photo-0001', t.ann.cookie, t.ann.vault, new Uint8Array([1, 2, 3, 4, 5]));
    const res = await t.call('/api/drive/storage', {}, t.ann.cookie);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      configured: true,
      connected: true,
      email: 'ann@gmail.com',
      storage: { used: 5000000000, limit: 16106127360, drive: 3300000000 },
      appBytes: 5,
    });
  });

  it('handles unlimited Workspace quotas, Drive errors, and disconnected accounts', async () => {
    const t = await connected();
    t.setQuota({ usage: '123456', usageInDrive: '100000' });
    const unlimited = await (await t.call('/api/drive/storage', {}, t.ann.cookie)).json();
    expect(unlimited).toMatchObject({ connected: true, storage: { used: 123456, limit: null, drive: 100000 } });

    t.setQuota('fail');
    const failed = await (await t.call('/api/drive/storage', {}, t.ann.cookie)).json();
    expect(failed).toMatchObject({ connected: true, storage: null, failed: true });

    const ben = await t.signIn('ben');
    const disconnected = await (await t.call('/api/drive/storage', {}, ben.cookie)).json();
    expect(disconnected).toEqual({ configured: true, connected: false, email: null, storage: null, appBytes: 0 });
  });
});
