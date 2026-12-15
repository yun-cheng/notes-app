/**
 * Fills the local server with a demo account that shows what the app does, so it can be tried without a Google
 * sign-in: folders and tags, tag groups with colors (a Priority to sort by and show as a board, and a many-choice
 * Topics), todos for the board by todo state, notes with headings, lists, checklists, quotes, code, web links and links to each other, todos
 * overdue, due today at a time, upcoming, undated, repeating, waiting, done and archived, entries tinted, set to view
 * only or with their own preview style, photos of every shape, one on a card's back page (served by the dev server from scripts/demoPhotos),
 * files attached (a PDF, a CSV, and a text file on the publicly linked recipe, from scripts/demoFiles), videos with their stills (one in the coast trip, one on the recipe, one in the Trash), voice messages (one transcribed with a quiet one just after it, one not yet, one in the Diary, which isn't sent to be), a private and encrypted Diary vault (its photo and voice message sealed with its key), a Health vault locked by the PIN but not encrypted and shared with Sam, who needs a PIN of their own to see it, Sam's Surprise party vault, which shows nothing until you set your own PIN, encrypted vaults shared both ways (Sam's Just us, which let you in, and your Gift ideas, where Sam waits to be let in), a vault shared with Sam and one Sam
 * shares to view, a card also in another vault, a note Sam shares, a public link, comments open and resolved, and
 * version history from more than one device, and entries going back three years. Two entries carry nearly all of it at once, to see how a full one looks:
 * a launch plan note and a moving todo. Behind it all, years of history: about 10,000 entries over twelve years
 * (`demoHistory.ts`).
 * Run with `npm run demo` while `npm run dev:api` is running. Running it again puts the demo's own cards back as they
 * were, dated around today, and keeps anything else in the accounts.
 */
import { execFileSync } from 'node:child_process';
import { mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { sealAttachment } from '../src/crypto/attachmentSeal';
import { createVaultKey, encryptComment, encryptPayload, grantVaultKey, requestVaultKey, unlockWithPin } from '../src/crypto/vaultKeys';
import { addDays, toDateKey } from '../src/domain/dates';
import { hashPin } from '../src/domain/pin';
import type { CardColor, CardPayload, CardRecord, JSONNode, NoteCard, Repeat, Vault } from '../src/domain/types';
import { PUSH_LIMIT, type SessionInfo } from '../src/sync/protocol';
import { PHOTOS_CHANGED } from '../server/photoVersions';
import { history, type HistoryPlace } from './demoHistory';
import { demoEmbed } from './demoEmbed.mjs';
import { ago, at, bullets, photoNode, checklist, code, doc, h, h3, lines, list, nested, p, quote, rule, steps, text } from './demoDoc';

const API_PORT = process.env.NOTES_API_PORT || '8788';
const API = `http://localhost:${API_PORT}/api`;
export const DEMO_PIN = '1234';
const SESSION_FILE = '.wrangler/demo-session.json';

const DEMO = { id: 'u-demo', sub: 'demo-local-1', email: 'demo@demo.test', name: 'Demo', token: 'demo-local-session' };
const SAM = { id: 'u-demo-sam', sub: 'demo-local-2', email: 'sam@demo.test', name: 'Sam', token: 'demo-local-session-sam' };
type Person = typeof DEMO;

const today = toDateKey(new Date());

// ---- Local database ----

const sha256 = async (s: string) =>
  Buffer.from(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s))).toString('base64url');

const sql = (s: string) => `'${s.replace(/'/g, "''")}'`;

/**
 * Makes the demo accounts if they're missing and takes out the demo's own cards (IDs starting `demo-`), with their
 * history, comments and shares, so they can go in again dated around today. Everything else in the accounts is
 * kept: vaults and notes added by hand while trying the app survive a rerun.
 */
async function prepareAccounts(people: Person[]) {
  const ids = people.map((u) => sql(u.id)).join(', ');
  const vaults = `SELECT id FROM vaults WHERE owner_id IN (${ids})`;
  const seeded = `SELECT id FROM cards WHERE id LIKE 'demo-%' AND vault_id IN (${vaults})`;
  const now = Date.now();
  const statements = [
    `DELETE FROM card_shares WHERE card_id IN (${seeded})`,
    `DELETE FROM card_share_invites WHERE card_id IN (${seeded})`,
    `DELETE FROM public_links WHERE card_id IN (${seeded})`,
    `DELETE FROM comments WHERE card_id IN (${seeded})`,
    `DELETE FROM card_versions WHERE card_id IN (${seeded})`,
    `DELETE FROM cards WHERE id LIKE 'demo-%' AND vault_id IN (${vaults})`,
  ];
  for (const u of people) {
    const vault = `vault-${u.id}`;
    const diary = `diary-${u.id}`;
    const quick = `notes-${u.id}`;
    statements.push(
      `INSERT OR IGNORE INTO users (id, google_sub, email, name, created_at) VALUES (${sql(u.id)}, ${sql(u.sub)}, ${sql(u.email)}, ${sql(u.name)}, ${now})`,
      `INSERT OR REPLACE INTO sessions (token_hash, user_id, expires_at) VALUES (${sql(await sha256(u.token))}, ${sql(u.id)}, ${now + 30 * 86_400_000})`,
      `INSERT OR IGNORE INTO vaults (id, owner_id, name, created_at) VALUES (${sql(vault)}, ${sql(u.id)}, 'Personal', ${now})`,
      `INSERT OR IGNORE INTO vault_members (vault_id, user_id, role) VALUES (${sql(vault)}, ${sql(u.id)}, 'owner')`,
      // Made at sign-in for a real account, like the default vault.
      `INSERT OR IGNORE INTO vaults (id, owner_id, name, created_at) VALUES (${sql(diary)}, ${sql(u.id)}, 'Diary', ${now + 1})`,
      `INSERT OR IGNORE INTO vault_members (vault_id, user_id, role) VALUES (${sql(diary)}, ${sql(u.id)}, 'owner')`,
      `INSERT OR IGNORE INTO vaults (id, owner_id, name, created_at) VALUES (${sql(quick)}, ${sql(u.id)}, 'Quick notes', ${now + 2})`,
      `INSERT OR IGNORE INTO vault_members (vault_id, user_id, role) VALUES (${sql(quick)}, ${sql(u.id)}, 'owner')`,
    );
  }
  runSql(statements);
}

function sleepSync(ms: number) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/** Runs `wrangler d1 execute --local` with retries so transient SQLite locks against live `wrangler dev` don't abort seeding. */
function execWranglerD1(args: string[]): string {
  const maxAttempts = 5;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      return execFileSync('npx', ['wrangler', 'd1', 'execute', 'notes-app', '--local', ...args], {
        encoding: 'utf8',
        maxBuffer: 64 * 1024 * 1024,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch (err) {
      if (attempt >= maxAttempts) {
        const stderr = (err as { stderr?: Buffer | string })?.stderr;
        if (stderr) console.error(String(stderr));
        throw err;
      }
      sleepSync(500 * attempt);
    }
  }
  return '';
}

/** Reads rows from the local database. */
function querySql<T>(statement: string): T[] {
  const out = execWranglerD1(['--json', '--command', statement]);
  return (JSON.parse(out) as { results: T[] }[])[0]?.results ?? [];
}

/**
 * The demo's own cards the demo account can change, as they are before a rerun takes them out: any this run doesn't
 * put back are sent as deleted afterwards (`letGo`), so a browser that synced them lets them go too, rather than
 * keeping them for ever because the server took them out without a word.
 */
function seededBefore(): { id: string; vault_id: string }[] {
  return querySql(
    `SELECT c.id, c.vault_id FROM cards c JOIN vault_members m ON m.vault_id = c.vault_id AND m.user_id = ${sql(DEMO.id)} AND m.role != 'viewer' WHERE c.id LIKE 'demo-%' AND c.deleted = 0`,
  );
}

/** Sends the demo's cards from before this run that it didn't put back as deleted, and blank, so the Trash doesn't list them. */
async function letGo(before: { id: string; vault_id: string }[], keys: Map<string, CryptoKey>) {
  const now = new Set(querySql<{ id: string }>(`SELECT id FROM cards WHERE id LIKE 'demo-%'`).map((r) => r.id));
  const gone = before.filter((c) => !now.has(c.id));
  if (!gone.length) return;
  const at = Date.now();
  await push(DEMO, gone.map((c) => ({ id: c.id, vaultId: c.vault_id, at, deleted: true, payload: { type: 'note', title: '', tags: [], content: doc(p()), createdAt: at } })), keys);
  console.log(`${gone.length} of the demo's cards from before aren't in it any more: sent as deleted.`);
}

/** Runs SQL on the local database. */
function runSql(statements: string[]) {
  mkdirSync('.wrangler', { recursive: true });
  writeFileSync('.wrangler/demo.sql', statements.join(';\n') + ';\n');
  execWranglerD1(['--file', '.wrangler/demo.sql']);
}

/**
 * Reports from Sam, which the demo account, the app's owner on the local server (`npm run dev:api`), has in its Reports space: a new
 * problem with a screenshot and details, one being fixed with an answer and a note, and a suggestion done. And one of
 * the demo's own, sent last: the others are put in the space again with it, dated and answered as they are by then.
 */
async function reports() {
  const ours = `SELECT id FROM reports WHERE client_id LIKE 'demo-%' AND user_id IN (${sql(DEMO.id)}, ${sql(SAM.id)})`;
  const space = `DELETE FROM cards WHERE id LIKE 'demo-report-%' AND vault_id = ${sql(`reports-${DEMO.id}`)}`;
  runSql([`DELETE FROM attachments WHERE id IN (SELECT id FROM report_shots WHERE report_id IN (${ours}))`, `DELETE FROM reports WHERE id IN (${ours})`, space]);
  const details = {
    facts: {
      App: { version: 'demo', installed: true, 'newer version waiting': false },
      Device: { browser: 'Mozilla/5.0 (iPhone; CPU iPhone OS 26_0 like Mac OS X) Safari/604.1', window: '390 × 664', screen: '390 × 844, 3x', touch: true, language: 'en-US', online: true },
      Settings: { theme: 'system', textSize: 'large', mapStyle: 'auto' },
      Sync: { state: 'idle', 'changes not sent': 0, 'photos waiting': 0 },
    },
    trail: [
      { ago: 74, kind: 'page', what: '/settings' },
      { ago: 31, kind: 'press', what: 'a.row.row--link' },
      { ago: 30, kind: 'page', what: '/settings/data' },
      { ago: 12, kind: 'request', what: 'GET /drive/storage answered 502' },
    ],
  };
  const shot = { mime: 'image/jpeg', width: 500, height: 640, data: readFileSync('scripts/demoReports/privacy.jpg').toString('base64') };
  const send = async (who: typeof DEMO, name: string, kind: string, body: string, more: object, when: number) => {
    const { id } = await call<{ id: number }>(who, '/reports', { client_id: `demo-report-${name}`, kind, body, platform: 'Safari on iPhone', version: 'demo', shots: [], ...more });
    return { id, when };
  };
  const sent = [
    await send(SAM, 'privacy', 'bug', 'With larger text, the privacy page is hard to read on my phone: the lines go right up to the edges.\n\nI got there from Settings.', { details, shots: [shot] }, ago(95)),
    await send(SAM, 'reminder', 'bug', 'A reminder came an hour late after I flew home.', { details }, at(2, 18)),
    await send(SAM, 'stickers', 'idea', 'Could reactions have the flag emoji too?', {}, at(9, 12)),
  ];
  const [, reminder, stickers] = sent;
  // As the owner's coding agent would, over MCP.
  runSql([
    `INSERT INTO report_messages (report_id, author, app, body, created_at) VALUES (${reminder.id}, 'note', 'Claude Code', 'The time zone is only sent when the app opens.', ${at(1, 9)})`,
    `INSERT INTO report_messages (report_id, author, app, body, created_at) VALUES (${reminder.id}, 'owner', 'Claude Code', 'Thanks! Did you open the app after landing?', ${at(1, 10)})`,
    `UPDATE reports SET status = 'doing', reporter_unread = 1, owner_unread = 0 WHERE id = ${reminder.id}`,
    `UPDATE reports SET status = 'done', reporter_unread = 1, owner_unread = 0, resolved_at = ${at(8, 12)} WHERE id = ${stickers.id}`,
  ]);
  runSql([...sent.map(({ id, when }) => `UPDATE reports SET created_at = ${when}, updated_at = ${when}, card_id = NULL WHERE id = ${id}`), space]);
  await send(DEMO, 'own', 'idea', 'Let me drag a photo from the map straight into a note.', {}, 0);
}

/**
 * Photos and files taken out of every entry wait in the Trash (`GET /api/attachments`), so the demo has three there,
 * served by the dev server like its others: a second, crooked shot of the lake and a video panning over it (with its
 * still, which goes with it), out of the Summer trip a couple of hours ago, and the Kyoto itinerary's first draft, out of the Kyoto note 27 days ago, so it shows 3 days left. With no
 * Drive file, deleting one only forgets it. The demo's other photos have a record too (`heldAttachments`), but as
 * entries hold them, nothing sends them to the Trash.
 */
function trashedAttachments(owner: string, family: string, personal: string) {
  // A video's width, height and length, as the device that added it would have sent them.
  const row = (id: string, vault: string, mime: string, size: number, added: number, trashed: number, from: string, name: string | null, [w, h, d]: (number | null)[] = [null, null, null]) =>
    `INSERT INTO attachments (id, owner_id, vault_id, drive_file_id, mime, size, width, height, duration, created_at, trashed_at, trashed_from, name) VALUES (${[id, owner, vault, '', mime].map(sql).join(', ')}, ${size}, ${w ?? 'NULL'}, ${h ?? 'NULL'}, ${d ?? 'NULL'}, ${added}, ${trashed}, ${sql(from)}, ${name ? sql(name) : 'NULL'})`;
  runSql([
    `DELETE FROM attachments WHERE id LIKE 'demo-%'`,
    row('demo-photo-lake-retake', family, 'image/jpeg', statSync('scripts/demoPhotos/lake-retake.jpg').size, at(1, 9, 30), ago(150), 'demo-family-trip', null),
    row('demo-file-itinerary-draft', personal, 'application/pdf', statSync('scripts/demoFiles/itinerary-draft.pdf').size, at(40, 21), at(27, 10), 'demo-note-kyoto', 'itinerary-draft.pdf'),
    row('demo-file-lake-pan', family, 'video/mp4', statSync('scripts/demoFiles/lake-pan.mp4').size, at(1, 9, 30), ago(140), 'demo-family-trip', 'lake-pan.mp4', [960, 540, 6]),
    row('demo-file-lake-pan-poster', family, 'image/jpeg', statSync('scripts/demoFiles/lake-pan-poster.jpg').size, at(1, 9, 30), ago(140), 'demo-family-trip', null),
  ]);
}

/**
 * The Diary's photo and voice message are sealed with its key, as a device seals what's added to an encrypted vault
 * (`src/crypto/attachmentSeal.ts`), into .wrangler/demo-sealed, which the dev server serves as the API serves a sealed
 * one: bytes that say nothing of themselves. Sealed afresh each run; their records have no name, type or shape.
 */
const SEALED_DIR = '.wrangler/demo-sealed';
async function sealedDiaryFiles(owner: string, vaultId: string, key: CryptoKey) {
  mkdirSync(SEALED_DIR, { recursive: true });
  const voices = JSON.parse(readFileSync('scripts/demoFiles/voices.json', 'utf8')) as Record<string, { duration: number }>;
  const files = [
    { id: 'demo-sealed-curry', from: 'scripts/demoPhotos/curry.jpg', facts: { mime: 'image/jpeg' } },
    { id: 'demo-sealed-diary-voice', from: 'scripts/demoFiles/diary-voice.m4a', facts: { mime: 'audio/mp4', name: 'diary-voice.m4a', duration: voices['diary-voice'].duration } },
  ];
  const rows: string[] = [];
  for (const { id, from, facts } of files) {
    const sealed = new Uint8Array(await (await sealAttachment(key, new Blob([readFileSync(from)]), id, vaultId, facts)).arrayBuffer());
    writeFileSync(`${SEALED_DIR}/${id}`, sealed);
    rows.push(
      `INSERT OR REPLACE INTO attachments (id, owner_id, vault_id, drive_file_id, mime, size, created_at, sealed) VALUES (${[id, owner, vaultId, '', 'application/octet-stream'].map(sql).join(', ')}, ${sealed.length}, ${at(3, 22, 0)}, 1)`,
    );
  }
  runSql(rows);
}

/** What the demo's files are, by their ending. */
const DEMO_MIME: Record<string, string> = { jpg: 'image/jpeg', heic: 'image/heic', raf: 'image/x-fuji-raf', mp4: 'video/mp4', m4a: 'audio/mp4', pdf: 'application/pdf', csv: 'text/csv', txt: 'text/plain' };

/**
 * The demo's other photos, videos and files have a record too, as each would once uploaded, with no Drive file, so
 * a right-click on one offers Share via public link as for a real one, and says the demo's aren't in a Google Drive. Each
 * goes with the first entry the server can read that holds it (none in the encrypted Diary); the Trash's are kept.
 */
/** The demo's photos kept with an original, by name, with the name and format the camera gave it. */
const DEMO_ORIGINALS: Record<string, { name: string; file: string; mime: string }> = {
  torii: { name: 'IMG_4127.HEIC', file: 'torii-original.heic', mime: 'image/heic' },
  station: { name: 'IMG_4089.JPG', file: 'station.jpg', mime: 'image/jpeg' },
  'coast-sunset': { name: 'DSCF2231.RAF', file: 'coast-sunset-original.raf', mime: 'image/x-fuji-raf' },
  'coast-lighthouse': { name: 'DSCF2207.JPG', file: 'coast-lighthouse.jpg', mime: 'image/jpeg' },
  'coast-pier': { name: 'DSCF2260.JPG', file: 'coast-pier.jpg', mime: 'image/jpeg' },
};

function heldAttachments() {
  const found = (dir: string, prefix: string) =>
    readdirSync(dir)
      .filter((f) => !f.endsWith('.mjs') && !f.endsWith('.json') && !(prefix === 'demo-photo-' && /-original\./.test(f)))
      .map((f) => {
        const dot = f.lastIndexOf('.');
        return { id: `${prefix}${f.slice(0, dot)}`, mime: DEMO_MIME[f.slice(dot + 1)] ?? 'application/octet-stream', size: statSync(`${dir}/${f}`).size, name: prefix === 'demo-file-' && !f.includes('-poster.') ? f : null };
      });
  // Photos' originals: kept under the name and format a camera gave them.
  const originals = Object.entries(DEMO_ORIGINALS).map(([name, orig]) => ({
    id: `demo-photo-${name}-original`,
    mime: orig.mime,
    size: statSync(`scripts/demoPhotos/${orig.file}`).size,
    name: orig.name,
  }));
  runSql(
    [...found('scripts/demoPhotos', 'demo-photo-'), ...found('scripts/demoFiles', 'demo-file-'), ...originals].map(
      ({ id, mime, size, name }) =>
        `INSERT OR IGNORE INTO attachments (id, owner_id, vault_id, drive_file_id, mime, size, created_at, name)
         SELECT ${sql(id)}, v.owner_id, c.vault_id, '', ${sql(mime)}, ${size}, c.updated_at, ${name ? sql(name) : 'NULL'}
         FROM cards c JOIN vaults v ON v.id = c.vault_id WHERE instr(c.payload, ${sql(`"${id}"`)}) > 0 ORDER BY c.updated_at LIMIT 1`,
    ),
  );
}

// ---- API ----

/** A device the demo's changes say they came from, so history shows changes from more than one. */
interface Device {
  id: string;
  name: string;
}
const LAPTOP: Device = { id: 'demo-device-laptop', name: 'Chrome on Mac' };
const PHONE: Device = { id: 'demo-device-phone', name: 'Safari on iPhone' };

async function call<T>(who: Person, path: string, body?: unknown, method = body === undefined ? 'GET' : 'POST', device?: Device): Promise<T> {
  const res = await fetch(API + path, {
    method,
    headers: {
      authorization: `Bearer ${who.token}`,
      'content-type': 'application/json',
      ...(device ? { 'X-Device-Id': device.id, 'X-Device-Name': device.name } : {}),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  if (!res.ok) throw new Error(`${path}: ${res.status} ${await res.text()}`);
  return (await res.json()) as T;
}

/** A payload whose `createdAt` defaults to when the card was saved. */
type NewPayload = CardPayload extends infer T ? (T extends unknown ? Omit<T, 'createdAt'> & { createdAt?: number } : never) : never;

interface Draft {
  id: string;
  vaultId: string;
  at: number;
  payload: CardPayload;
  /** Sent as in the Trash. */
  deleted?: boolean;
}

/**
 * Sends cards as a device would. `seqs` holds what the server last gave each card, so a card sent again is an edit
 * of it, with a version of its own in history; it's brought up to date with what this push gets back.
 */
async function push(who: Person, drafts: Draft[], keys: Map<string, CryptoKey>, device = LAPTOP, seqs = new Map<string, number>()) {
  const records: CardRecord[] = [];
  for (const d of drafts) {
    const json = JSON.stringify(d.payload);
    const key = keys.get(d.vaultId);
    records.push({
      id: d.id,
      vault_id: d.vaultId,
      updated_at: d.at,
      deleted: d.deleted ?? false,
      seq: seqs.get(d.id) ?? 0,
      payload: key ? await encryptPayload(key, json, d.id, d.vaultId) : json,
    });
  }
  for (let i = 0; i < records.length; i += PUSH_LIMIT) {
    const { results } = await call<{ results: { id: string; status: string; seq?: number }[] }>(who, '/sync/push', { records: records.slice(i, i + PUSH_LIMIT) }, 'POST', device);
    const failed = results.filter((r) => r.status !== 'ok');
    if (failed.length) throw new Error(`Push refused: ${JSON.stringify(failed)}`);
    for (const r of results) if (r.seq !== undefined) seqs.set(r.id, r.seq);
  }
}

/** IDs earlier demos used that this one doesn't: the Status group (the board by todo state does its job) and its tags. */
const RETIRED: [string, string][] = [
  ['demo-group-status', 'Status'],
  ['demo-tag-todo', 'To do'],
  ['demo-tag-doing', 'Doing'],
  ['demo-tag-done', 'Done'],
];

/**
 * An encrypted vault of `owner`'s, made with the demo PIN, and its key. One whose PIN was changed by hand is left as it
 * is, without the demo's entries (null).
 */
async function encryptedVault(owner: Person, name: string): Promise<{ vault: Vault; key: CryptoKey } | null> {
  const { vaults } = await call<SessionInfo>(owner, '/me');
  const found = vaults.find((v) => v.name === name && v.owner_id === owner.id);
  if (found?.encryption) {
    const key = await unlockWithPin(found.encryption, DEMO_PIN, found.id);
    return key && { vault: found, key };
  }
  const sealed = await createVaultKey(DEMO_PIN);
  const vault = found
    ? await call<Vault>(owner, `/vaults/${found.id}`, { pin: await hashPin(DEMO_PIN), encryption: sealed.encryption }, 'PATCH')
    : await call<Vault>(owner, '/vaults', { name, pin: await hashPin(DEMO_PIN), encryption: sealed.encryption });
  return { vault, key: sealed.key };
}

/** `member` sets the demo PIN as their own in an encrypted vault, which asks its owner for its key. */
async function askForKey(member: Person, vaultId: string) {
  const asked = await requestVaultKey(DEMO_PIN);
  await call(member, `/vaults/${vaultId}`, { pin: await hashPin(DEMO_PIN), encryption: { version: 1, member: asked } }, 'PATCH');
  return asked;
}

/**
 * Encrypted vaults shared both ways. Sam's "Just us" has let you in, with your own copy of its key under the demo
 * PIN, an entry of Sam's and a comment sealed with its key. Your "Gift ideas" has Sam waiting to be let in, so its
 * page shows the code to compare and Let in. A rerun asks for both keys again.
 */
async function sharedEncrypted(samDraft: (id: string, vaultId: string, when: number, payload: CardPayload) => Draft) {
  const justUs = await encryptedVault(SAM, 'Just us');
  if (justUs) {
    const { vault, key } = justUs;
    await call(SAM, `/vaults/${vault.id}/members`, { email: DEMO.email, role: 'editor' });
    const asked = await askForKey(DEMO, vault.id);
    await call(SAM, `/vaults/${vault.id}/members/${DEMO.id}/key`, { public: asked.public, grant: await grantVaultKey(key, asked.public, vault.id) }, 'PUT');
    await push(
      SAM,
      [
        samDraft('demo-sam-anniversary', vault.id, at(2, 21, 0), {
          type: 'note',
          title: 'Anniversary',
          tags: [],
          createdAt: at(2, 21, 0),
          content: doc(p('Table booked at the harbour place, 8 pm on the 14th.'), checklist(['Pick up the frame from the shop', false], ['Card', true])),
        }),
      ],
      new Map([[vault.id, key]]),
    );
    const sealedComment = await encryptComment(key, 'Don’t tell anyone about the frame!', 'demo-sam-anniversary', vault.id);
    const { comments } = await call<{ comments: { body: string }[] }>(SAM, '/cards/demo-sam-anniversary/comments');
    if (!comments.length) await call(SAM, '/cards/demo-sam-anniversary/comments', { body: sealedComment });
  }

  const gifts = await encryptedVault(DEMO, 'Gift ideas');
  if (gifts) {
    const { vault, key } = gifts;
    await push(
      DEMO,
      [
        {
          id: 'demo-gift-ideas',
          vaultId: vault.id,
          at: at(5, 20, 0),
          payload: { type: 'note', title: 'For Mum', tags: [], createdAt: at(5, 20, 0), content: doc(bullets('Silk scarf, the green one', 'Concert tickets in March')) },
        },
      ],
      new Map([[vault.id, key]]),
    );
    await call(DEMO, `/vaults/${vault.id}/members`, { email: SAM.email, role: 'editor' });
    await askForKey(SAM, vault.id);
  }
}

/**
 * Spaces as chat rooms, with what their admins and members set. Sam's Neighbours lets you write in it, with a
 * description, slow mode and only admins pinning, and a message Sam pinned; Sam's School news only lets its admins
 * post, so it has no writing box for you. Your Family is pinned to the top of your list and tells you only of replies,
 * at most every 5 minutes; Work is muted for a week. A Home folder holds Family and Health, kept beside any folder of
 * your own.
 */
async function chatRooms(family: string, work: string, health: string, samDraft: (id: string, vaultId: string, when: number, payload: CardPayload) => Draft, author: { id: string; name: string }) {
  const { vaults } = await call<SessionInfo>(SAM, '/me');
  const room = async (name: string, chat: Record<string, unknown>) => {
    const vault = vaults.find((v) => v.name === name && v.owner_id === SAM.id) ?? (await call<Vault>(SAM, '/vaults', { name }));
    await call(SAM, `/vaults/${vault.id}`, { chat }, 'PATCH');
    await call(SAM, `/vaults/${vault.id}/members`, { email: DEMO.email, role: 'editor' });
    return vault;
  };
  const neighbours = await room('Neighbours', { description: 'Our street: parcels, parking and the summer party.', slowModeSeconds: 30, onlyAdminsPin: true });
  const school = await room('School news', { description: 'Term dates and trips, from the class reps.', onlyAdminsPost: true });
  const message = (id: string, vaultId: string, when: number, words: string, extra: Partial<NoteCard> = {}) =>
    samDraft(id, vaultId, when, { type: 'note', title: '', tags: [], createdAt: when, author, content: lines(words), ...extra });
  await push(
    SAM,
    [
      message('demo-sam-neighbours-rules', neighbours.id, at(6, 9, 0), 'Bins go out Thursday night. Please keep the drive clear for the van on Fridays.', { pinnedAt: at(6, 9, 1) }),
      message('demo-sam-neighbours-rules-pinned', neighbours.id, at(6, 9, 1), '', { service: 'pinned', replyTo: { id: 'demo-sam-neighbours-rules', authorName: author.name, preview: 'Bins go out Thursday night.' } }),
      message('demo-sam-neighbours-party', neighbours.id, at(1, 18, 30), 'Street party on the 21st! Bring a dish if you can.'),
      message('demo-sam-school-trip', school.id, at(2, 8, 15), 'The museum trip is on Wednesday. Packed lunch, and back by 3.'),
    ],
    new Map(),
  );

  // Neighbours' comings and goings, as lines among its messages (`spaceEvents.ts`): written straight into the record
  // the server keeps, as the people in them (Kim, Leo) have no account here to do it.
  const neighbourly = [
    { id: 'demo-event-kim', email: 'kim@demo.test', name: 'Kim Novak' },
    { id: 'demo-event-leo', email: 'leo@demo.test', name: 'Leo Park' },
  ];
  const who = (email: string, role: string | null) => (role ? JSON.stringify({ who: email, role }) : null);
  const happened = (id: string, when: number, actor: string, field: string, before: string | null, after: string | null) =>
    `INSERT OR REPLACE INTO settings_changes (id, at, scope, vault_id, user_id, actor_id, field, before, after) VALUES (${sql(id)}, ${when}, 'space', ${sql(neighbours.id)}, ${sql(actor)}, ${sql(actor)}, ${sql(field)}, ${before === null ? 'NULL' : sql(before)}, ${after === null ? 'NULL' : sql(after)})`;
  runSql([
    ...neighbourly.map((u) => `INSERT OR IGNORE INTO users (id, google_sub, email, name, created_at) VALUES (${sql(u.id)}, ${sql(`sub-${u.id}`)}, ${sql(u.email)}, ${sql(u.name)}, ${Date.now()})`),
    happened('demo-event-added', at(6, 8, 40), SAM.id, 'member', null, who(DEMO.email, 'editor')),
    happened('demo-event-renamed', at(6, 8, 45), SAM.id, 'name', JSON.stringify('Our street'), JSON.stringify('Neighbours')),
    happened('demo-event-joined', at(5, 19, 0), 'demo-event-leo', 'member', who('leo@demo.test', 'invited, editor'), who('leo@demo.test', 'editor')),
    happened('demo-event-added-kim', at(4, 12, 0), SAM.id, 'member', null, who('kim@demo.test', 'editor')),
    happened('demo-event-left', at(3, 20, 0), 'demo-event-kim', 'member', who('kim@demo.test', 'editor'), null),
    happened('demo-event-removed', at(2, 9, 0), SAM.id, 'member', who('leo@demo.test', 'editor'), null),
  ]);

  await call(DEMO, `/vaults/${family}`, { pinned_at: at(9, 9), notify: { mode: 'replies', throttleSeconds: 300 } }, 'PATCH');
  await call(DEMO, `/vaults/${work}`, { notify: { mode: 'all', mutedUntil: Date.now() + 7 * 24 * 3600_000 } }, 'PATCH');
  const { folders = [] } = await call<{ folders?: { id: string; name: string; vaultIds: string[] }[] }>(DEMO, '/shared');
  const home = { id: 'demo-folder-home', name: 'Home', vaultIds: [family, health] };
  await call(DEMO, '/chat-folders', { folders: [...folders.filter((f) => f.id !== home.id), home] }, 'PUT');
}

// ---- The demo ----

export async function seed() {
  await fetch(`${API}/config`).catch(() => {
    throw new Error('The local server isn\'t running. Start it with `npm run dev:api` first.');
  });

  const before = seededBefore();
  await prepareAccounts([DEMO, SAM]);

  const personal = `vault-${DEMO.id}`;
  const samPersonal = `vault-${SAM.id}`;
  const { vaults } = await call<SessionInfo>(DEMO, '/me');
  // The Family vault from an earlier run is used again, with whatever was added to it.
  const family = vaults.find((v) => v.name === 'Family' && v.owner_id === DEMO.id) ?? (await call<Vault>(DEMO, '/vaults', { name: 'Family' }));
  await call(DEMO, `/vaults/${family.id}/members`, { email: SAM.email, role: 'editor' });
  // Camera roll opens straight to Photos by default (since 2026-12-06) and holds pure photo/video entries.
  const cameraRoll = vaults.find((v) => v.name === 'Camera roll' && v.owner_id === DEMO.id) ?? (await call<Vault>(DEMO, '/vaults', { name: 'Camera roll' }));
  await call(DEMO, `/vaults/${cameraRoll.id}`, { chat: { defaultLayout: 'photos' } }, 'PATCH');
  // The diary is private: locked with the PIN and encrypted. A diary already encrypted keeps its key, so entries
  // written in it stay readable; one whose PIN was changed is left alone, without the demo's entries.
  const diaryVault = `diary-${DEMO.id}`;
  const diary = vaults.find((v) => v.id === diaryVault);
  let diaryKey: CryptoKey | null;
  let recoveryKey: string | null = null;
  if (diary?.encryption) {
    diaryKey = await unlockWithPin(diary.encryption, DEMO_PIN);
  } else {
    const sealed = await createVaultKey(DEMO_PIN);
    await call<Vault>(DEMO, `/vaults/${diaryVault}`, { pin: await hashPin(DEMO_PIN), hidden: false, encryption: sealed.encryption }, 'PATCH');
    diaryKey = sealed.key;
    recoveryKey = sealed.recoveryKey;
  }
  const keys = new Map(diaryKey ? [[diaryVault, diaryKey]] : []);
  // Health is locked by the same PIN but not encrypted: out of sight in the app, while the server can still read it,
  // so its todo gets a reminder. One encrypted since, by hand, is left as it is, without the demo's entries.
  const health = vaults.find((v) => v.name === 'Health' && v.owner_id === DEMO.id) ?? (await call<Vault>(DEMO, '/vaults', { name: 'Health', pin: await hashPin(DEMO_PIN) }));
  // Shared with Sam to view, asking everyone for a PIN of their own: Sam, without one, is listed as seeing nothing.
  if (!health.encryption) {
    await call(DEMO, `/vaults/${health.id}`, { members_need_pin: true }, 'PATCH');
    await call(DEMO, `/vaults/${health.id}/members`, { email: SAM.email, role: 'viewer' });
  }

  const mine: Draft[] = [];
  const add = (id: string, vaultId: string, when: number, payload: NewPayload) => {
    mine.push({ id, vaultId, at: when, payload: { createdAt: when, ...payload } as CardPayload });
    return id;
  };
  /** Fields only some entries have: a tint, a preview style, view only, archived, pages after the first, a stack's entries, pure media kind/batch, a template, reactions, location, author, replyTo. */
  type Extras = Partial<Pick<NoteCard, 'color' | 'preview' | 'viewOnly' | 'archived' | 'pages' | 'stack' | 'media' | 'batch' | 'template' | 'reactions' | 'location' | 'author' | 'replyTo' | 'pinnedAt' | 'telegram' | 'forwardedFrom' | 'editedAt' | 'service'>>;
  const tag = (id: string, title: string, pinned: boolean, description = '', color?: CardColor) =>
    add(id, personal, at(9, 9), { type: 'tag', title, pinned, tags: [], content: description ? lines(description) : doc(p()), ...(color ? { color } : {}) });
  /** A tag group: one choice (an entry takes at most one of its tags) or many, ordered to sort by or not. */
  const group = (id: string, title: string, members: string[], choice: 'one' | 'many', ordered: boolean) =>
    add(id, personal, at(9, 9, 5), { type: 'tag', title, pinned: false, tags: [], content: doc(p()), members, choice, ordered });
  const note = (id: string, when: number, content: JSONNode, tags: string[] = [], title = '', vaultId = personal, extras: Extras = {}) =>
    add(id, vaultId, when, { type: 'note', title, content, tags, ...extras });
  const todo = (
    id: string,
    title: string,
    due: string | null,
    extra: Extras & { done?: number; tags?: string[]; when?: number; dueTime?: string; start?: string; repeat?: Repeat; waiting?: boolean; content?: JSONNode; vaultId?: string } = {},
  ) => {
    const { done, tags = [], when, dueTime, start, repeat, waiting, content, vaultId = personal, ...extras } = extra;
    return add(id, vaultId, done ?? when ?? at(3, 10), {
      type: 'todo',
      title,
      due,
      ...(due && dueTime ? { dueTime } : {}),
      ...(start ? { start } : {}),
      ...(due && repeat ? { repeat } : {}),
      ...(waiting && !done ? { waiting: true } : {}),
      status: done ? 'done' : 'open',
      completedAt: done ?? null,
      tags,
      content: content ?? doc(p()),
      ...extras,
    });
  };
  const link = (id: string, label: string): JSONNode => ({ type: 'cardLink', attrs: { id, label } });
  const web = (label: string, href: string): JSONNode => ({ type: 'text', text: label, marks: [{ type: 'link', attrs: { href } }] });
  /** A photo from scripts/demoPhotos, which the dev server serves in place of Google Drive (vite.config.ts). */
  const photo = (name: string, alt: string): JSONNode => photoNode(name, `demo-photo-${name}`, alt);
  /**
   * A photo from a camera, with what its file said (since 2026-12-05): when, on what, where when its space keeps
   * that, and its original, `demo-photo-<name>-original` (`DEMO_ORIGINALS`; the dev server sends the same picture).
   */
  const shotPlaces: HistoryPlace[] = [];
  const shot = (name: string, alt: string, facts: { days: number; hour: number; minute: number; zone: string; camera: Record<string, unknown>; place?: { lat: number; lng: number } }): JSONNode => {
    const node = photo(name, alt);
    // Where it was taken is kept apart from the entry, for whoever added it (`photo_places`).
    if (facts.place) shotPlaces.push({ photoId: `demo-photo-${name}`, vaultId: personal, sam: false, ...facts.place });
    const { width, height } = node.attrs as { width: number; height: number };
    const original = DEMO_ORIGINALS[name];
    return {
      ...node,
      attrs: {
        ...node.attrs,
        taken: `${toDateKey(new Date(at(facts.days, facts.hour, facts.minute)))}T${String(facts.hour).padStart(2, '0')}:${String(facts.minute).padStart(2, '0')}:00${facts.zone}`,
        camera: facts.camera,
        ...(original ? { original: { id: `demo-photo-${name}-original`, name: original.name, mime: original.mime, size: statSync(`scripts/demoPhotos/${original.file}`).size, width, height } } : {}),
      },
    };
  };
  shotPlaces.push({ photoId: 'demo-file-waves', vaultId: personal, sam: false, lat: 50.7142, lng: -1.8803 });
  const iphone = { make: 'Apple', model: 'iPhone 15 Pro', lens: 'iPhone 15 Pro back triple camera 6.765mm f/1.78', f: 1.78, iso: 50, focal: 6.77, focal35: 24 };
  const fuji = { make: 'FUJIFILM', model: 'X-T5', lens: 'XF16-55mmF2.8 R LM WR', f: 8, iso: 125, focal: 23, focal35: 35 };
  /** A file from scripts/demoFiles, likewise served by the dev server, with the name, type and size it's shown with. */
  const file = (name: string, ext: string, mime: string): JSONNode => ({
    type: 'file',
    attrs: { id: `demo-file-${name}`, name: `${name}.${ext}`, mime, size: statSync(`scripts/demoFiles/${name}.${ext}`).size },
  });

  /**
   * A video from scripts/demoFiles (`videos.mjs`), likewise, with the still beside it and the size and length a device
   * finds when one is added.
   */
  const video = (name: string, width: number, height: number): JSONNode => ({
    type: 'file',
    attrs: { id: `demo-file-${name}`, name: `${name}.mp4`, mime: 'video/mp4', size: statSync(`scripts/demoFiles/${name}.mp4`).size, poster: `demo-file-${name}-poster`, width, height, duration: 6 },
  });

  /**
   * A voice message from scripts/demoFiles (`voices.mjs`), likewise, with its length and loudness as a device finds
   * them when one is added, and its transcript, timed by sentence, when `transcribed`, as the server gives it.
   */
  const voices = JSON.parse(readFileSync('scripts/demoFiles/voices.json', 'utf8')) as Record<string, { duration: number; peaks: number[]; cues: { start: number; text: string }[] }>;
  const voice = (name: string, transcribed: boolean, id = `demo-file-${name}`): JSONNode => {
    const { duration, peaks, cues } = voices[name];
    return {
      type: 'file',
      attrs: {
        id,
        name: `${name}.m4a`,
        mime: 'audio/mp4',
        size: statSync(`scripts/demoFiles/${name}.m4a`).size,
        duration,
        peaks,
        ...(transcribed ? { transcript: cues.map((c) => c.text).join(' '), language: 'en', cues } : {}),
      },
    };
  };

  // Folders are pinned tags; the rest are plain tags, some with a color.
  const work = tag('demo-tag-work', 'Work', true, 'Anything for the day job.', 'blue');
  const home = tag('demo-tag-home', 'Home', true, '', 'green');
  const ideas = tag('demo-tag-ideas', 'Ideas', true, 'Half-baked thoughts worth keeping.', 'yellow');
  const travel = tag('demo-tag-travel', 'Travel', false, '', 'purple');
  const reading = tag('demo-tag-reading', 'Reading', false);
  const recipes = tag('demo-tag-recipes', 'Recipes', false, '', 'orange');

  // Groups: Priority sorts the journal (one choice, ordered) and makes a board's columns, and Topics just
  // gathers tags (many at once).
  const high = tag('demo-tag-high', 'High', false, '', 'red');
  const medium = tag('demo-tag-medium', 'Medium', false, '', 'yellow');
  const low = tag('demo-tag-low', 'Low', false, '', 'gray');
  group('demo-group-priority', 'Priority', [high, medium, low], 'one', true);
  group('demo-group-topics', 'Topics', [travel, reading, recipes], 'many', false);

  // A week of notes, oldest first.
  const packing = note(
    'demo-note-packing',
    at(8, 21, 10),
    doc(checklist(['Passport', true], ['Phone charger and adapter', true], ['Rain jacket', false], ['Comfortable shoes', false], ['Snacks for the flight', false])),
    [travel],
    'Packing list',
  );
  const kyoto = note(
    'demo-note-kyoto',
    at(8, 21, 30),
    doc(
      p('Kyoto, 4 days in April.'),
      steps('Fushimi Inari early, before the crowds', 'Arashiyama bamboo grove', 'Nishiki market for lunch', 'Philosopher\'s Path at sunset'),
      p('Pack using the ', link(packing, 'Packing list'), '.'),
      p('Shrine guide: ', web('Fushimi Inari-taisha', 'https://en.wikipedia.org/wiki/Fushimi_Inari-taisha')),
      shot('torii', 'Torii gates at Fushimi Inari', { days: 9, hour: 7, minute: 12, zone: '+09:00', camera: { ...iphone, exposure: 1 / 120 }, place: { lat: 34.9671, lng: 135.7727 } }),
      file('itinerary', 'pdf', 'application/pdf'),
    ),
    [travel],
    'Kyoto trip',
    personal,
    { location: { lat: 34.9671, lng: 135.7727, label: 'Fushimi Inari, Kyoto' } },
  );
  // Phrase cards for the trip, stacked in an order of their own (not the order written): each has a second page with
  // what it means, and the first has a third, for when to say it.
  note('demo-stack-phrases', at(8, 21, 39), lines('Phrases to learn before the trip. Page 2 of each card says what it means.'), [travel], 'Kyoto phrases', personal, {
    stack: ['demo-card-where', 'demo-card-thanks', 'demo-card-excuse'],
  });
  note('demo-card-thanks', at(8, 21, 40), lines('ありがとうございます'), [travel], '', personal, {
    pages: [doc(p(text('Thank you very much', ['bold'])), p('arigatō gozaimasu')), doc(p(text('When to say it', ['bold'])), p('To shop staff, hosts and anyone who helps. Among friends, just arigatō.'))],
  });
  note('demo-card-excuse', at(8, 21, 41), doc(p('すみません'), p('More: ', web('Etiquette in Japan', 'https://en.wikipedia.org/wiki/Etiquette_in_Japan'))), [travel], '', personal, { pages: [doc(p(text('Excuse me / sorry', ['bold'])), p('sumimasen: to get attention, or to apologise'))] });
  note('demo-card-where', at(8, 21, 42), doc(p('駅はどこですか？'), shot('station', 'Kyoto Station platform', { days: 10, hour: 18, minute: 40, zone: '+09:00', camera: { ...iphone, exposure: 1 / 60, iso: 400 }, place: { lat: 34.9858, lng: 135.7588 } })), [travel], '', personal, { pages: [doc(p(text('Where is the station?', ['bold'])), p('eki wa doko desu ka'), photo('map', 'The way from the hotel'))] });
  // Five photos of every shape (4:3, a 3:1 panorama, 3:4, square, 16:9): one more than a bubble shows, so the last
  // says +1.
  note(
    'demo-note-coast',
    at(6, 18, 0),
    doc(
      p('Weekend at the coast. Low tide at 4, and the pier lit up after dark.'),
      shot('coast-sunset', 'Sunset over the sea', { days: 7, hour: 19, minute: 48, zone: '+01:00', camera: { ...fuji, exposure: 1 / 250 }, place: { lat: 50.7155, lng: -1.9872 } }),
      // Shot on a phone, saying when, on what and where (since 2026-12-06), as a video added now does.
      { ...video('waves', 960, 540), attrs: { ...(video('waves', 960, 540).attrs as object), taken: `${toDateKey(new Date(at(7, 18, 2)))}T18:02:00+01:00`, camera: { make: 'Apple', model: 'iPhone 15 Pro' } } },
      photo('coast-panorama', 'The beach end to end'),
      // Taken with no place: the camera had no fix.
      shot('coast-lighthouse', 'The lighthouse', { days: 7, hour: 15, minute: 5, zone: '+01:00', camera: { ...fuji, exposure: 1 / 1000, f: 5.6 } }),
      photo('coast-umbrella', 'Our umbrella from the dunes'),
      shot('coast-pier', 'The pier at night', { days: 6, hour: 21, minute: 30, zone: '+01:00', camera: { ...fuji, exposure: 2.5, iso: 800 }, place: { lat: 50.7165, lng: -1.8749 } }),
    ),
    [travel],
  );
  // The wifi password is kept from being changed by mistake, and hidden until pressed.
  note('demo-note-wifi', at(7, 9, 2), doc(p('Guest wifi: Lemon-Tree, password ', text('sunflower-42', ['hidden']))), [home], '', personal, { viewOnly: true });
  // Edited later from the phone: its history has two versions.
  note('demo-note-standup', at(7, 10, 15), doc(h('Standup'), bullets('Shipped the search fix', 'Reviewing the export PR', 'Blocked on design for onboarding')), [work]);
  note('demo-note-book', at(6, 22, 40), doc(p(text('Thinking, Fast and Slow', ['italic'])), quote('Nothing in life is as important as you think it is, while you are thinking about it.'), p('Chapter 3 next.')), [reading]);
  // A voice message not transcribed yet: Transcribe under it.
  note('demo-note-idea-app', at(5, 8, 5), doc(p('App idea: a plant watering reminder that reads the weather forecast and skips rainy days.'), voice('idea-voice', false)), [ideas, low], '', personal, { color: 'yellow' });
  note('demo-note-curry', at(5, 19, 30), doc(p(text('Weeknight curry', ['bold'])), photo('curry', 'A bowl of curry'), bullets('1 onion, 2 garlic cloves, ginger', '2 tbsp curry paste', '1 can coconut milk', 'Chickpeas and spinach'), p('Simmer 20 minutes. Rice on the side.'), video('simmer', 540, 540), file('spice-list', 'txt', 'text/plain')), [recipes], 'Curry');
  note('demo-note-zh', at(4, 12, 20), lines('今天天氣很好，午餐去吃了牛肉麵。', '下次要試試隔壁的水餃店。'));
  note('demo-note-1on1', at(4, 15, 0), doc(p('1:1 with Mia'), bullets('Wants to lead the API migration', 'Conference budget: yes, up to two people', 'Follow up on hiring plan')), [work, medium]);
  note('demo-note-quote', at(3, 7, 45), lines('"The best time to plant a tree was 20 years ago. The second best time is now."'), [ideas], '', personal, { color: 'purple' });
  // Its photo shows as a count, by its own preview style.
  note('demo-note-gift', at(3, 20, 10), doc(p('Gift ideas for Mom'), bullets('Pottery class', 'The new cookbook she mentioned', 'Framed photo from the beach trip'), photo('beach-family', 'All of us on the beach')), [home], '', personal, {
    preview: { photos: 'off' },
  });
  // One wide photo, large by its own preview style.
  note('demo-note-night', at(2, 22, 30), doc(p('Night walk along the river. The skyline from the bridge.'), photo('skyline', 'The skyline at dusk')), [], '', personal, { preview: { photos: 'large' } });
  note('demo-note-short', at(2, 13, 33), lines('Parking: level 3, spot C14'));
  // Its links show one line each, whatever the device's setting.
  note(
    'demo-note-links',
    at(2, 18, 5),
    doc(
      p('Reading list'),
      bullets('https://en.wikipedia.org/wiki/Kintsugi', 'https://en.wikipedia.org/wiki/Wabi-sabi'),
    ),
    [reading],
    'Reading list',
    personal,
    { preview: { links: 'compact' } },
  );
  note('demo-note-meeting', at(1, 11, 0), doc(h('Design review'), p('Decided to keep the sidebar and move settings under the account menu.'), p('Next: prototype by Friday. See ', link(kyoto, 'Kyoto trip'), ' for the photo layout we liked.')), [work, ideas, high], '', personal, { reactions: { '👍': [DEMO.id] } });
  note('demo-note-long', at(1, 21, 15), lines(
    'Long note, to show how bubbles clamp:',
    'Line two of a note that keeps going.',
    'Line three.',
    'Line four.',
    'Line five.',
    'Line six.',
    'Line seven.',
    'Line eight.',
    'Line nine.',
    'Line ten.',
    'Line eleven, hidden in the bubble but there when you open it.',
    'Line twelve.',
  ));
  note('demo-note-deploy', at(1, 16, 20), doc(
    p('Deploying: run ', text('npm run check', ['code']), ' first, then push to ', text('main', ['code']), '.'),
    code('sh', 'npm run check', 'git push origin main', '# Workers Builds deploys it in about a minute'),
  ), [work], 'Deploy steps');
  note('demo-note-snippet', ago(150), doc(
    p('Debounce helper for the search box:'),
    code(
      'js',
      'export function debounce(fn, ms = 300) {',
      '  let timer;',
      '  return (...args) => {',
      '    clearTimeout(timer);',
      '    timer = setTimeout(() => fn(...args), ms);',
      '  };',
      '}',
    ),
  ), [work, ideas]);
  // The busiest entries: nearly everything an entry can have, together. The launch plan has headings, every inline
  // style, nested lists, a checklist, a quote, code, a rule, hidden words, links to entries and the web, two more
  // pages, a color, tags from both groups, reactions from two people, a place in the Family vault too, comments
  // open and resolved, and history from two devices (see LATER). It's long, so its bubble folds.
  const move = 'demo-todo-move';
  const launch = note(
    'demo-note-launch',
    at(2, 9, 0),
    doc(
      h('Goal'),
      p(
        'Ship ',
        text('Notes 2.0', ['bold']),
        ' to everyone by the ',
        text('end of the month', ['italic']),
        ', with ',
        text('sync', ['underline']),
        ' and search ',
        text('twice as fast', ['bold', 'italic']),
        '. ',
        text('No new settings', ['strike']),
        ' One new setting at most. Flag: ',
        text('notes2', ['code']),
        '.',
      ),
      h('Timeline'),
      list(
        'orderedList',
        nested('Week 1: freeze', list('bulletList', 'Cut the release branch', 'Only fixes after Wednesday')),
        nested('Week 2: beta', list('bulletList', 'Ten teams on the beta', nested('Collect feedback', list('bulletList', 'In-app survey', 'Two calls a day')))),
        'Week 3: roll out to 10%, then 50%',
        'Week 4: everyone',
      ),
      photo('whiteboard', 'The launch board'),
      file('launch-budget', 'csv', 'text/csv'),
      h('Before launch'),
      checklist(['Load test the sync server', true], ['Security review', true], ['Help center articles', false], ['Press kit', false], ['Status page ready', false]),
      quote('Make it work, make it right, make it fast. In that order.'),
      h3('Rollout switch'),
      code('ts', "export const rollout = (userId: string, percent: number) =>", '  hash(userId) % 100 < percent;'),
      rule,
      p('Related: ', link('demo-note-meeting', 'Design review'), ', ', link('demo-note-deploy', 'Deploy steps'), ' and ', link('demo-note-1on1', '1:1 with Mia'), '. Staging login: launch / ', text('orange-kite-77', ['hidden']), '.'),
      p('Announcement draft in the ', web('style guide', 'https://en.wikipedia.org/wiki/Style_guide'), '. Moving the team the same week: ', link(move, 'Move into the new flat'), '.'),
    ),
    [work, ideas, high],
    'Launch plan: Notes 2.0',
    personal,
    {
      color: 'blue',
      reactions: { '🚀': [DEMO.id, SAM.id], '👀': [SAM.id], '🎉': [DEMO.id] },
      pages: [
        doc(h('Risks'), list('bulletList', nested(text('Sync load', ['bold']), list('bulletList', 'Mitigation: 10% first')), 'Search index rebuild takes a night', 'Support queue on day one')),
        doc(h('FAQ'), p(text('Will my notes move?', ['bold'])), p('No. Nothing to do; they stay where they are.'), p(text('Can I go back?', ['bold'])), p('For a month, from the account menu.')),
      ],
    },
  );
  // The busiest todo: due at a time after a start date, high priority, a checklist with nested steps, links back to
  // an archived note and a web page, a door code kept hidden, a second page with the lease attached, a tint and a reaction.
  todo(move, 'Move into the new flat', addDays(today, 2), {
    tags: [home, high, travel],
    when: at(4, 20, 0),
    start: addDays(today, -4),
    dueTime: '18:00',
    color: 'green',
    reactions: { '💪': [DEMO.id] },
    content: doc(
      p('Keys from the agent at 5. Door code ', text('4729#', ['hidden']), '. Old place: ', link('demo-note-old-flat', 'Old flat'), '.'),
      h3('Before'),
      checklist(['Book the van', true], ['Pack the kitchen', true], ['Pack the books', false], ['Defrost the freezer', false]),
      h3('On the day'),
      list('orderedList', nested('Load the van', list('bulletList', 'Heavy boxes first', 'Plants last, in the cab')), 'Meter readings at both places', 'Photos of the empty rooms'),
      p('Movers: ', web('checklist ideas', 'https://en.wikipedia.org/wiki/Relocation_(personal)'), ', and ', text('tip the crew', ['bold']), '.'),
    ),
    // The lease, attached on the back page: a todo's file, and one on a page behind the front, for the Files page.
    pages: [doc(h('Change the address'), checklist(['Bank', true], ['Doctor', false], ['Work payroll', false], ['Post office redirect', false]), file('lease', 'pdf', 'application/pdf'))],
  });
  note('demo-note-today-1', ago(95), lines('Call the dentist about Thursday'));
  note('demo-note-today-2', ago(40), lines('Buy oat milk, bananas and coffee beans'), [home]);
  // A voice message alone, transcribed: its words play along, and search finds them ("dry cleaning").
  note('demo-note-voice', ago(20), doc(voice('errands-voice', true)), [home]);
  // Another just after it, recorded quietly: one ending plays on to it, and it's turned up to be heard as loud.
  note('demo-note-voice-more', ago(19), doc(voice('errands-more-voice', true)), [home]);
  note('demo-note-secret', at(2, 23, 0), lines('Gift budget this year: 300. Don\'t tell anyone.'), [], '', diaryVault);
  // Templates, on their own page, to start new entries from: their checklists come unticked, and {date} is the day.
  note('demo-template-packing', at(9, 9, 30), doc(checklist(['Passport', false], ['Chargers', false], ['Toothbrush', false], ['Rain jacket', false], ['Snacks', false])), [travel], 'Packing list', personal, { template: true });
  note(
    'demo-template-review',
    at(9, 9, 31),
    doc(h('Done this week'), { type: 'bulletList', content: [{ type: 'listItem', content: [{ type: 'paragraph' }] }] }, h('Next week'), checklist(['Inbox to zero', false], ['Plan the top three', false], ['Tidy the journal', false])),
    [work],
    'Weekly review, {date}',
    personal,
    { template: true, color: 'blue' },
  );
  // Older entries, back three years, a few with photos: the rail beside the journal, Photos and the Trash has years to show.
  note('demo-note-back-garden', at(64, 18, 20), doc(p('First tomatoes from the garden. Too many to eat, so sauce on Sunday.'), photo('garden', 'Tomatoes on the vine')), [home]);
  note('demo-note-back-books', at(130, 21, 5), doc(p('Finished the lighthouse book. Next: something short.')), [reading]);
  note('demo-note-back-snow', at(330, 22, 40), doc(p('First snow on our street. Walked home the long way.'), photo('snow', 'Snow on the street at night')));
  note('demo-note-back-cake', at(410, 19, 0), doc(p('Five candles for Ava. She blew them out in one go.'), photo('cake', 'The birthday cake')), [home]);
  note('demo-note-back-job', at(560, 9, 15), lines('First day at the new job. Desk by the window.'), [work]);
  note('demo-note-back-run', at(700, 7, 30), lines('Ran 5 km without stopping, the first time.'));
  note('demo-note-back-move', at(820, 20, 45), lines('Moved into the flat. Boxes everywhere, but the light is lovely.'), [home]);
  note('demo-note-back-start', at(1000, 21, 0), lines('Starting a journal. One line a day, more when there is more.'));
  // Put away: out of the journal, still in search and under the Archived chip.
  note('demo-note-old-flat', at(9, 20, 0), doc(p('Old flat'), bullets('Meter reading: 4821', 'Deposit back in 30 days')), [home], 'Old flat', personal, { archived: true });

  // Todos: overdue, due today (one at a time), upcoming, no date, repeating, waiting, done and archived. Those
  // are what the board by todo state shows: Open, Waiting and Done. Some have a start date too, so they span days
  // on the calendar and the timeline.
  todo('demo-todo-taxes', 'File the tax return', addDays(today, -2), { tags: [home, high], start: addDays(today, -9) });
  todo('demo-todo-plants', 'Water the plants', today, { tags: [home], repeat: { unit: 'day', every: 3 } });
  todo('demo-todo-review', 'Review the export PR', today, { tags: [work, high], dueTime: '15:00' });
  todo('demo-todo-flights', 'Book flights to Kyoto', addDays(today, 3), { tags: [travel, medium], start: addDays(today, 1) });
  todo('demo-todo-dentist', 'Dentist appointment', addDays(today, 7), { dueTime: '10:30', waiting: true, color: 'pink' });
  todo('demo-todo-read', 'Finish chapter 3', null, { tags: [reading, low] });
  todo('demo-todo-groceries', 'Groceries', addDays(today, -1), { done: at(1, 18, 0), tags: [home] });
  todo('demo-todo-sync', 'Weekly team sync', addDays(today, 1), { tags: [work], dueTime: '09:30', repeat: { unit: 'week', every: 1 } });
  todo('demo-todo-rent', 'Pay the rent', addDays(today, 12), { tags: [home], repeat: { unit: 'month', every: 1 }, color: 'green' });
  todo('demo-todo-onboarding', 'Onboarding design', addDays(today, 5), {
    tags: [work, medium],
    waiting: true,
    start: addDays(today, -3),
    content: doc(p('Waiting on the designs from Lee.'), photo('wireframe', 'Sketch of the first screen'), checklist(['Wireframes', true], ['Copy review', true], ['Handoff to engineering', false])),
  });
  todo('demo-todo-migration', 'Plan the API migration', addDays(today, 10), { tags: [work, medium], when: at(2, 9, 30), start: addDays(today, 4) });
  todo('demo-todo-slides', 'Send the conference slides', addDays(today, -3), { done: at(3, 17, 0), tags: [work] });
  todo('demo-todo-passport', 'Renew passport', addDays(today, -20), { done: at(8, 12, 0), tags: [travel], archived: true });

  // Quick notes, the space made for what's written outside any other (from Today, a tag, New note): a few quick ones,
  // a todo among them, as such a space fills up.
  const quickNotes = `notes-${DEMO.id}`;
  note('demo-quick-1', at(2, 8, 40), lines('Book title Sam mentioned: The Overstory'), [], '', quickNotes);
  note('demo-quick-2', at(1, 9, 15), lines('Wifi password at the café is on the receipt'), [], '', quickNotes);
  todo('demo-quick-todo', 'Call the bank back', addDays(today, 1), { when: at(1, 9, 20), vaultId: quickNotes });
  note('demo-quick-3', at(1, 10, 5), lines('Idea: a shared grocery list for the family space'), [], '', quickNotes);

  // Diary entries are notes in the Diary vault, which needs the PIN.
  // A voice message in the private Diary: it plays, but its sound never goes to the server to be transcribed.
  // Its voice message and photo are sealed with the Diary's key (`sealedDiaryFiles`), as a device seals them.
  note('demo-diary-3', at(3, 22, 0), doc(p('Quiet day.'), voice('diary-voice', false, 'demo-sealed-diary-voice')), [], '', diaryVault);
  note('demo-diary-2', at(2, 22, 0), doc(p('Tried the curry recipe. Too much ginger, but good.'), { type: 'photo', attrs: { id: 'demo-sealed-curry', alt: 'The curry' } }), [], '', diaryVault);
  // A todo in the encrypted Diary with a date: a device with the Diary open seals its reminder for each browser.
  todo('demo-diary-todo', 'Write to Grandma', addDays(today, 2), { dueTime: '19:00', when: at(1, 22, 30), vaultId: diaryVault });
  note('demo-diary-1', at(1, 22, 0), doc(p('Design review went well.'), p('Grateful for:'), bullets('Sunny weather', 'A good book', 'Dinner with Sam')), [], '', diaryVault);

  // Health, locked by the PIN without encryption: a note, and a todo whose reminder comes as one in the open would.
  note('demo-health-physio', at(2, 8, 0), doc(p('Physio: three sets of ten squats, then the stretches on the sheet.')), [], 'Physio exercises', health.id);
  todo('demo-health-refill', 'Refill the prescription', addDays(today, 1), { dueTime: '09:00', when: at(1, 8, 30), vaultId: health.id });

  // A shared vault with Sam: notes from both of you, acting as both a shared collection and a chat room.
  const demoAuthor = { id: DEMO.id, name: DEMO.name };
  const samAuthor = { id: SAM.id, name: SAM.name };
  add('demo-tag-chores', family.id, at(9, 9), { type: 'tag', title: 'Chores', pinned: false, tags: [], content: doc(p()), scope: 'vault' });
  note('demo-family-groceries', at(2, 17, 0), doc(p('Shared shopping list'), checklist(['Rice', true], ['Eggs', false], ['Dish soap', false])), ['demo-tag-chores'], '', family.id, {
    author: demoAuthor,
  });
  // Reactions: Sam's and yours together on one, Sam's alone on the other; a press puts yours on or takes it off.
  note('demo-family-trip', at(1, 9, 30), doc(p('Summer trip: beach or mountains? Vote below.'), photo('lake', 'The lake by the cabins')), [], 'Summer trip', family.id, {
    author: demoAuthor,
    reactions: { '🏔️': [SAM.id, DEMO.id], '🏖️': [SAM.id] },
    pinnedAt: at(1, 9, 35),
  });
  // Pinning in a shared space leaves a line saying who pinned what (`spaceEvents.ts`).
  note('demo-family-trip-pinned', at(1, 9, 35), doc(p()), [], '', family.id, {
    author: demoAuthor,
    service: 'pinned',
    replyTo: { id: 'demo-family-trip', authorName: demoAuthor.name, preview: 'Summer trip' },
  });
  note('demo-family-reply', ago(9), lines("Awesome, thanks! I'll start dinner at 5:45."), [], '', family.id, {
    author: demoAuthor,
    replyTo: { id: 'demo-sam-family', authorName: SAM.name, preview: 'Picked up the dry cleaning. Back by 6.' },
  });
  // A minute after the one before, so the two are grouped as a chat app's run of messages (since 2026-12-09).
  note('demo-family-reply-2', ago(8), lines('Could you get milk as well?'), [], '', family.id, { author: demoAuthor });
  note('demo-family-emoji', ago(4), lines('🙏🏽😊'), [], '', family.id, {
    author: demoAuthor,
    replyTo: { id: 'demo-sam-family-2', authorName: SAM.name, preview: 'Sounds great — grabbing bread on the way too.' },
  });
  // Pure media entries (since 2026-12-06): a 3-photo collage batch in Family, pure voice & file in Personal,
  // and pure photo/video entries in Camera roll (which opens on Photos layout by default).
  const coastSunset = photo('coast-sunset', 'Sunset along the coast');
  note('demo-family-collage-1', ago(22), doc({ ...coastSunset, attrs: { ...coastSunset.attrs, favorite: true } }, p('Weekend drive along the coast')), [], '', family.id, {
    author: demoAuthor,
    media: 'photo',
    batch: 'demo-batch-coast',
  });
  note('demo-family-collage-2', ago(21), doc(photo('coast-lighthouse', 'Lighthouse on the headland')), [], '', family.id, {
    author: demoAuthor,
    media: 'photo',
    batch: 'demo-batch-coast',
  });
  note('demo-family-collage-3', ago(20), doc(photo('coast-pier', 'The old wooden pier')), [], '', family.id, {
    author: demoAuthor,
    media: 'photo',
    batch: 'demo-batch-coast',
  });
  note('demo-media-voice', ago(45), doc(voice('idea-voice', true)), [ideas], '', personal, { media: 'audio' });
  note('demo-media-file', ago(40), doc(file('lease', 'pdf', 'application/pdf'), p('Signed copy for reference')), [home], '', personal, { media: 'file' });
  note('demo-cam-1', at(5, 16, 20), doc(photo('garden', 'Morning light in the garden')), [], '', cameraRoll.id, { media: 'photo' });
  // Three shots taken 4 seconds apart, for Photo Stacks in Camera roll: the two alike stack, and the crooked one, which
  // looks too different, stays out.
  const burstDay = toDateKey(new Date(at(5, 16, 20)));
  const lakePhoto = photo('lake', 'Mountain lake');
  const lakeRetakePhoto = photo('lake-retake', 'Mountain lake retake');
  note('demo-cam-burst-1', at(5, 16, 22), doc({ ...lakePhoto, attrs: { ...lakePhoto.attrs, id: 'demo-photo-lake--1', taken: `${burstDay}T16:22:00+08:00` } }), [], '', cameraRoll.id, { media: 'photo' });
  note('demo-cam-burst-2', at(5, 16, 22) + 8_000, doc({ ...lakeRetakePhoto, attrs: { ...lakeRetakePhoto.attrs, id: 'demo-photo-lake-retake--1', taken: `${burstDay}T16:22:08+08:00` } }), [], '', cameraRoll.id, { media: 'photo' });
  note('demo-cam-burst-3', at(5, 16, 22) + 4_000, doc({ ...lakePhoto, attrs: { ...lakePhoto.attrs, id: 'demo-photo-lake--2', taken: `${burstDay}T16:22:04+08:00` } }), [], '', cameraRoll.id, { media: 'photo' });
  note('demo-cam-2', at(4, 18, 45), doc(photo('skyline', 'Evening skyline')), [], '', cameraRoll.id, { media: 'photo' });
  note('demo-cam-3', at(3, 11, 10), doc(photo('snow', 'Fresh snow on the trail')), [], '', cameraRoll.id, { media: 'photo' });
  const beachPhoto = photo('beach-family', 'Afternoon at the beach');
  const cakePhoto = photo('cake', 'Freshly baked cake');
  note('demo-cam-4', at(2, 15, 30), doc({
    ...beachPhoto,
    attrs: {
      ...beachPhoto.attrs,
      favorite: true,
      taken: `${toDateKey(new Date(at(2, 15, 30)))}T15:30:00+08:00`,
      motion: { id: 'demo-photo-beach-family-motion', mime: 'video/mp4', size: statSync('scripts/demoFiles/waves.mp4').size, duration: 6 },
    },
  }, p('Sunny afternoon by the water')), [], '', cameraRoll.id, { media: 'photo' });
  note('demo-cam-5', at(1, 17, 15), doc(video('waves', 960, 540)), [], '', cameraRoll.id, { media: 'video' });
  note('demo-cam-6', ago(50), doc({ ...cakePhoto, attrs: { ...cakePhoto.attrs, favorite: true } }, p('Weekend bake')), [], '', cameraRoll.id, { media: 'photo' });
  // One year ago on today's exact calendar day so the "On this day" Memory always shows in the demo (distinct ID so photoDays keeps it).
  const oneYearAgoDay = `${Number(today.slice(0, 4)) - 1}${today.slice(4)}`;
  const oneYearAgoMs = Date.parse(`${oneYearAgoDay}T11:20:00Z`);
  const memoryPhoto = photo('torii', 'Shrine gate one year ago');
  note(
    'demo-cam-memory-1y',
    oneYearAgoMs,
    doc({ ...memoryPhoto, attrs: { ...memoryPhoto.attrs, id: 'demo-photo-torii--1', favorite: true, taken: `${oneYearAgoDay}T11:20:00+08:00` } }, p('Autumn trip last year')),
    [],
    '',
    cameraRoll.id,
    { media: 'photo' },
  );

  // A Telegram group brought in from Telegram Desktop's export (since 2026-12-10): a space with only you in it that
  // shows as a chat, the others by their Telegram names, with lines about the group, a reply, an edit, a forward,
  // reactions (more than Telegram names), a pin, an album, a voice message, a file the export left out, a round video
  // message, a GIF, a sticker and an animated sticker.
  const hiking = vaults.find((v) => v.name === 'Hiking crew' && v.owner_id === DEMO.id) ?? (await call<Vault>(DEMO, '/vaults', { name: 'Hiking crew' }));
  await call(DEMO, `/vaults/${hiking.id}`, { chat: { telegram: { chat: '4001001', me: 'user1001', personal: false } } }, 'PATCH');
  const mia = { id: 'telegram:user1002', name: 'Mia Torres' };
  const leo = { id: 'telegram:user1003', name: 'Leo' };
  const tg = (id: number, when: number, content: JSONNode, author: { id: string; name: string }, extras: Extras = {}) =>
    note(`demo-tg-${id}`, when, content, [], '', hiking.id, { author, telegram: { chat: '4001001', id }, ...extras });
  tg(1, at(12, 9, 0), lines('You created the group “Hiking crew”'), demoAuthor, { service: true });
  tg(2, at(12, 9, 1), lines('You added Mia Torres and Leo'), demoAuthor, { service: true });
  tg(3, at(12, 9, 5), lines('Saturday: Pine Ridge loop? 14 km, about 5 hours.'), mia);
  tg(4, at(12, 9, 12), lines('I’m in. Can we start early?'), leo, { replyTo: { id: 'demo-tg-3', authorName: mia.name, preview: 'Saturday: Pine Ridge loop? 14 km, about 5 hours.' } });
  tg(5, at(12, 9, 20), doc(p('7:00 at the trailhead parking. ', text('I’ll bring the map.', ['bold']))), demoAuthor, {
    replyTo: { id: 'demo-tg-4', authorName: leo.name, preview: 'I’m in. Can we start early?' },
    editedAt: at(12, 9, 22),
    reactions: { '👍': [mia.id, leo.id, 'telegram:someone-2'] },
    pinnedAt: at(12, 10, 5),
  });
  tg(6, at(12, 10, 0), lines('Trail conditions: dry, light wind. Sunset 17:42.'), leo, { forwardedFrom: 'Pine Ridge Park', reactions: { '🙏': [mia.id] } });
  tg(7, at(12, 10, 5), lines('Mia Torres pinned a message'), mia, { service: true });
  const snowShot = photo('snow', 'Snow on the ridge');
  const lakeShot = photo('lake', 'The lake at the top');
  note('demo-tg-8', at(10, 15, 30), doc({ ...snowShot, attrs: { ...snowShot.attrs, id: 'demo-photo-snow--9001' } }, p('Made it to the top!')), [], '', hiking.id, { author: mia, telegram: { chat: '4001001', id: 8 }, media: 'photo', batch: 'telegram-4001001-8' });
  note('demo-tg-9', at(10, 15, 30), doc({ ...lakeShot, attrs: { ...lakeShot.attrs, id: 'demo-photo-lake--9001' } }), [], '', hiking.id, { author: mia, telegram: { chat: '4001001', id: 9 }, media: 'photo', batch: 'telegram-4001001-8' });
  tg(10, at(10, 16, 2), doc(voice('errands-voice', false, 'demo-file-errands-voice--9001')), demoAuthor, { media: 'audio' });
  tg(11, at(10, 18, 40), doc(p('Here’s the route for next time.'), p('📎 pine-ridge-loop.gpx (not in the export)')), leo);
  // A round video message, a GIF and a sticker, as Telegram shows them (`look`, since 2026-12-10).
  const looked = (node: JSONNode, look: string, id: string): JSONNode => ({ ...node, attrs: { ...node.attrs, id, look } });
  tg(12, at(10, 18, 45), doc(looked(video('simmer', 540, 540), 'round', 'demo-file-simmer--9001')), leo, { media: 'video' });
  tg(13, at(10, 18, 46), doc(looked(video('lake-pan', 960, 540), 'gif', 'demo-file-lake-pan--9001')), mia, { media: 'video' });
  tg(14, at(10, 18, 50), doc({ type: 'photo', attrs: { id: 'demo-photo-sticker-peak--9001', width: 256, height: 256, look: 'sticker' } }), demoAuthor, { media: 'photo' });
  // An animated sticker (since 2026-12-10): its still, with its animation kept beside it as a Live Photo's clip is.
  const sunAnimation = { id: 'demo-photo-sticker-sun-motion', mime: 'application/x-tgsticker', size: statSync('scripts/demoPhotos/sticker-sun-motion.tgs').size };
  tg(15, at(10, 18, 52), doc({ type: 'photo', attrs: { id: 'demo-photo-sticker-sun', width: 512, height: 512, look: 'sticker', motion: sunAnimation } }), mia, { media: 'photo' });
  // A photo and a video of a linked chat still to come (since 2026-12-10): standing in at their shape, the photo with
  // Telegram's tiny blurred picture of it (32 by 18 pixels, as Telegram sends one), until they come.
  const tiny = `data:image/jpeg;base64,${readFileSync('scripts/demoPhotos/coast-pier-tiny.jpg').toString('base64')}`;
  tg(16, at(10, 19, 5), doc(p('The pier on the way home'), p('📎 Photo (in Telegram)')), leo, { telegram: { chat: '4001001', id: 16, coming: { kind: 'photo', width: 1600, height: 900, thumb: tiny } } });
  tg(17, at(10, 19, 6), doc(p('📎 Video (in Telegram)')), leo, { telegram: { chat: '4001001', id: 17, coming: { kind: 'video', width: 720, height: 1280 } } });

  const pushed = mine.filter((d) => (diaryKey || d.vaultId !== diaryVault) && !(health.encryption && d.vaultId === health.id));
  // Cards an earlier demo had and this one doesn't: sent as deleted, so a browser that synced them lets them go.
  const retired = RETIRED.map(([id, title]): CardRecord => {
    const payload: CardPayload = { type: 'tag', title, pinned: false, tags: [], content: doc(p()), createdAt: at(9, 9) };
    return { id, vault_id: personal, updated_at: Date.now(), deleted: true, seq: 0, payload: JSON.stringify(payload) };
  });
  await call(DEMO, '/sync/push', { records: retired });
  const seqs = new Map<string, number>();
  // Entries first written shorter, then edited on the phone, so their history has both versions.
  const LATER: Record<string, JSONNode> = {
    'demo-note-standup': doc(h('Standup'), bullets('Shipped the search fix', 'Reviewing the export PR')),
    'demo-note-launch': doc(h('Goal'), p('Ship Notes 2.0 by the end of the month.'), h('Before launch'), checklist(['Load test the sync server', false], ['Security review', false])),
  };
  const revised = pushed.filter((d) => d.id in LATER);
  await push(DEMO, revised.map((d) => ({ ...d, payload: { ...d.payload, content: LATER[d.id] } })), keys, LAPTOP, seqs);
  await push(DEMO, pushed.filter((d) => !revised.includes(d)), keys, LAPTOP, seqs);
  await push(DEMO, revised.map((d) => ({ ...d, at: ago(30) })), keys, PHONE, seqs);

  // Kyoto trip and the launch plan are in the Family vault too, so Sam sees them there; the curry recipe has a public link.
  await call(DEMO, `/cards/${kyoto}/shares`, { vault_id: family.id, role: 'edit' });
  await call(DEMO, `/cards/${launch}/shares`, { vault_id: family.id, role: 'edit' });
  await call(DEMO, '/cards/demo-note-curry/links', {});
  // Chores is kept to two vaults: it lives in Family and is in Personal besides, so entries in both offer it.
  await call(DEMO, '/cards/demo-tag-chores/shares', { vault_id: personal, role: 'edit' });
  // Claude and other AI apps may read the Personal vault.
  await call(DEMO, `/vaults/${personal}`, { ai_access: 'read' }, 'PATCH');

  // Years of history behind all that (`demoHistory.ts`): about 10,000 entries in every vault, two more of which hold
  // it: Work, shared with Sam to edit, and Projects.
  const workVault = vaults.find((v) => v.name === 'Work' && v.owner_id === DEMO.id) ?? (await call<Vault>(DEMO, '/vaults', { name: 'Work' }));
  // Sam is an admin in it: Sam can rename it, set its room rules and manage its other members.
  await call(DEMO, `/vaults/${workVault.id}/members`, { email: SAM.email, role: 'admin' });
  const projects = vaults.find((v) => v.name === 'Projects' && v.owner_id === DEMO.id) ?? (await call<Vault>(DEMO, '/vaults', { name: 'Projects' }));
  // Projects archives its done todos a week after they're left: the app does it once signed in, the first time with
  // years of them, and the History says "Archived automatically".
  await call(DEMO, `/vaults/${projects.id}`, { chat: { archiveDoneDays: 7 } }, 'PATCH');
  const past = history(
    { personal, family: family.id, work: workVault.id, projects: projects.id, diary: diaryKey ? diaryVault : null, health: health.encryption ? null : health.id },
    { work, home, ideas, travel, reading, recipes, high, medium, low },
    { demo: DEMO.id, sam: SAM.id },
  );
  const pastSeqs = new Map<string, number>();
  // Earlier versions first, then each entry as it is, from the laptop or the phone, by you or by Sam.
  for (const drafts of [past.earlier, past.drafts]) {
    for (const sam of [false, true]) {
      for (const phone of [false, true]) {
        const these = drafts.filter((d) => d.sam === sam && d.phone === phone);
        if (these.length) await push(sam ? SAM : DEMO, these, keys, phone ? PHONE : LAPTOP, pastSeqs);
      }
    }
  }
  for (const c of past.comments) {
    const { comments } = await call<{ comments: { id: string; body: string }[] }>(c.sam ? SAM : DEMO, `/cards/${c.card}/comments`, { body: c.body });
    if (c.resolved) await call(DEMO, `/cards/${c.card}/comments/${comments[0].id}`, { resolved: true }, 'PATCH');
  }

  // Sam's own vault, shared with you to view: you can read and comment, not change.
  const { vaults: samVaults } = await call<SessionInfo>(SAM, '/me');
  const bookClub = samVaults.find((v) => v.name === 'Book club' && v.owner_id === SAM.id) ?? (await call<Vault>(SAM, '/vaults', { name: 'Book club' }));
  await call(SAM, `/vaults/${bookClub.id}/members`, { email: DEMO.email, role: 'viewer' });
  // Sam's Surprise party, locked by Sam's PIN and shared with you to edit, asks everyone for a PIN of their own, so you
  // see nothing in it until you set yours. A rerun takes yours off again.
  const party = samVaults.find((v) => v.name === 'Surprise party' && v.owner_id === SAM.id) ?? (await call<Vault>(SAM, '/vaults', { name: 'Surprise party' }));
  await call(SAM, `/vaults/${party.id}`, { pin: await hashPin(DEMO_PIN), members_need_pin: true }, 'PATCH');
  await call(SAM, `/vaults/${party.id}/members`, { email: DEMO.email, role: 'editor' });
  await call(DEMO, `/vaults/${party.id}`, { pin: null }, 'PATCH');

  // Sam writes in the shared vault, comments, and shares a note of their own with you.
  const samDraft = (id: string, vaultId: string, when: number, payload: CardPayload): Draft => ({ id, vaultId, at: when, payload });
  await push(
    SAM,
    [
      samDraft('demo-sam-party', party.id, at(1, 20, 0), {
        type: 'note',
        title: 'Party plan',
        tags: [],
        createdAt: at(1, 20, 0),
        author: samAuthor,
        content: doc(p('Saturday at 7, at ours. Keep it quiet!'), checklist(['Cake from the bakery', false], ['Balloons', true], ['Playlist', false])),
      }),
      samDraft('demo-sam-family-photo', family.id, ago(15), {
        type: 'note',
        title: '',
        tags: [],
        createdAt: ago(15),
        author: samAuthor,
        media: 'photo',
        content: doc(photo('cake', 'Fresh out of the oven'), p('Fresh out of the oven!')),
      }),
      samDraft('demo-sam-family', family.id, ago(12), {
        type: 'note',
        title: '',
        tags: ['demo-tag-chores'],
        createdAt: ago(12),
        author: samAuthor,
        content: lines('Picked up the dry cleaning. Back by 6.'),
      }),
      samDraft('demo-sam-family-2', family.id, ago(6), {
        type: 'note',
        title: '',
        tags: [],
        createdAt: ago(6),
        author: samAuthor,
        content: lines('Sounds great — grabbing bread on the way too.'),
      }),
      // One to three emoji alone show large with no bubble, as in Telegram (since 2026-12-10).
      samDraft('demo-sam-family-emoji', family.id, ago(5), {
        type: 'note',
        title: '',
        tags: [],
        createdAt: ago(5),
        author: samAuthor,
        content: lines('🎉'),
      }),
      samDraft('demo-sam-recipe', samPersonal, at(4, 18, 0), {
        type: 'note',
        title: 'Grandma\'s dumplings',
        tags: [],
        createdAt: at(4, 18, 0),
        author: samAuthor,
        content: doc(bullets('500 g pork mince', 'Napa cabbage, salted and squeezed', 'Ginger, scallion, soy sauce, sesame oil'), p('Fold, boil, and add cold water three times.')),
      }),
      samDraft('demo-sam-bookclub', bookClub.id, at(3, 19, 0), {
        type: 'note',
        title: 'Next book',
        tags: [],
        createdAt: at(3, 19, 0),
        author: samAuthor,
        content: doc(p('November: ', text('Klara and the Sun', ['italic'])), p('Meet at the café on the 28th.'), file('reading-list', 'txt', 'text/plain')),
        // A vault you can only view: its reactions show, and none can be added, and its file opens and downloads but
        // has no share button, as only those who can change a vault share from it.
        reactions: { '📚': [SAM.id] },
      }),
    ],
    new Map(),
  );
  await call(SAM, '/cards/demo-family-trip/comments', { body: 'Mountains! The beach was too crowded last year.' });
  await call(DEMO, '/cards/demo-family-trip/comments', { body: 'Mountains it is. I\'ll look at cabins.' });
  // A question already answered, resolved, and one still open on a card on the board.
  const asked = await call<{ comments: { id: string }[] }>(SAM, `/cards/${kyoto}/comments`, { body: 'Can I come for the last two days?' });
  await call(DEMO, `/cards/${kyoto}/comments/${asked.comments[0].id}`, { resolved: true }, 'PATCH');
  await call(SAM, `/cards/${kyoto}/comments`, { body: 'Is the ryokan booked yet?' });
  await call(SAM, '/cards/demo-sam-recipe/shares', { email: DEMO.email, role: 'comment' });
  // The launch plan's thread: one settled, two still open.
  const risk = await call<{ comments: { id: string }[] }>(SAM, `/cards/${launch}/comments`, { body: 'Is 10% on day one too much for the sync server?' });
  await call(DEMO, `/cards/${launch}/comments`, { body: 'The load test passed at 3x, so it should be fine.' });
  await call(DEMO, `/cards/${launch}/comments/${risk.comments[0].id}`, { resolved: true }, 'PATCH');
  await call(SAM, `/cards/${launch}/comments`, { body: 'Who writes the help center articles?' });
  await call(DEMO, `/cards/${launch}/comments`, { body: 'Mia offered. I\'ll confirm on Monday.' });

  await chatRooms(family.id, workVault.id, health.id, samDraft, samAuthor);
  await sharedEncrypted(samDraft);

  await reports();

  trashedAttachments(DEMO.id, family.id, personal);
  heldAttachments();
  runSql(
    past.attachments.map(
      (a) =>
        `INSERT OR REPLACE INTO attachments (id, owner_id, vault_id, drive_file_id, mime, size, created_at, name) VALUES (${[a.id, a.owner, a.vaultId, '', a.mime].map(sql).join(', ')}, ${a.size}, ${a.at}, ${a.name ? sql(a.name) : 'NULL'})`,
    ),
  );
  if (diaryKey) await sealedDiaryFiles(DEMO.id, diaryVault, diaryKey);
  // Where photos were taken, each kept for whoever added it; Family shares them (Share photo locations), so Sam sees
  // the demo's there and the demo Sam's, while Personal's stay the demo's own.
  runSql([
    PHOTOS_CHANGED('places', `SELECT id AS vault_id FROM vaults`),
    `DELETE FROM photo_places WHERE photo_id LIKE 'demo-%'`,
    ...[...shotPlaces, ...past.places].map(
      (pl) =>
        `INSERT OR REPLACE INTO photo_places (photo_id, user_id, vault_id, data, updated_at) VALUES (${[pl.photoId, pl.sam ? SAM.id : DEMO.id, pl.vaultId, JSON.stringify({ lat: pl.lat, lng: pl.lng })].map(sql).join(', ')}, ${Date.now()})`,
    ),
    `UPDATE attachments SET added_by = owner_id WHERE id LIKE 'demo-%' AND added_by IS NULL`,
  ]);
  // Search inside photos (since 2026-12-07): seed realistic scene descriptions, labels and OCR text for the demo's
  // main non-encrypted photos (never for the encrypted Diary vault), leaving older history shots unindexed so Settings
  // can also show the "Scan older photos" backfill state.
  const demoVision: [string, string, string, string[], string][] = [
    ['demo-photo-torii', personal, 'Red vermilion torii gates lining a quiet hillside path at Fushimi Inari shrine.', ['torii gate', 'shrine', 'red', 'pathway', 'Japan', 'travel', 'architecture'], '伏見稲荷大社'],
    ['demo-photo-torii--1', cameraRoll.id, 'Red vermilion torii gates lining a quiet hillside path at Fushimi Inari shrine.', ['torii gate', 'shrine', 'red', 'pathway', 'Japan', 'travel'], '伏見稲荷大社'],
    ['demo-photo-station', personal, 'Train platform and overhead sign inside Kyoto Station in the evening.', ['train station', 'platform', 'sign', 'Japan', 'travel', 'transit'], '京都駅\nPlatform 2 · Shinkansen'],
    ['demo-photo-map', personal, 'Hand-drawn walking map showing the route from the hotel to the train station.', ['map', 'diagram', 'route', 'directions', 'document'], 'Hotel -> Kyoto Station\n10 min walk · Karasuma St'],
    ['demo-photo-coast-sunset', family.id, 'Golden sunset reflecting across calm ocean water along the coast.', ['sunset', 'ocean', 'beach', 'sea', 'golden hour', 'coast', 'horizon'], ''],
    ['demo-photo-coast-pier', family.id, 'Illuminated wooden pier extending into dark water under a bright full moon.', ['pier', 'night', 'moon', 'ocean', 'lights', 'coast'], ''],
    ['demo-photo-coast-panorama', personal, 'Wide panoramic view of a sandy beach stretching along the coastline.', ['beach', 'panorama', 'coast', 'sand', 'ocean'], ''],
    ['demo-photo-coast-lighthouse', personal, 'White coastal lighthouse standing on a grassy headland above the sea.', ['lighthouse', 'coast', 'ocean', 'landmark', 'travel'], ''],
    ['demo-photo-coast-umbrella', personal, 'Colorful beach umbrella pitched in the sand dunes overlooking the waves.', ['umbrella', 'beach', 'dunes', 'summer', 'coast'], ''],
    ['demo-file-waves', cameraRoll.id, 'Ocean waves rolling gently onto the sandy shoreline at sunset.', ['waves', 'ocean', 'beach', 'sunset', 'water', 'coast'], ''],
    ['demo-photo-curry', personal, 'Steaming bowl of homemade chickpea and spinach curry served warm.', ['curry', 'food', 'bowl', 'dinner', 'homemade', 'recipe'], ''],
    ['demo-photo-beach-family', cameraRoll.id, 'Family standing together on a sunny sandy beach by the water.', ['beach', 'family', 'sunny', 'ocean', 'people', 'vacation'], ''],
    ['demo-photo-skyline', cameraRoll.id, 'City skyline glowing with warm evening lights reflected in the river.', ['skyline', 'city', 'river', 'dusk', 'lights', 'buildings'], ''],
    ['demo-photo-whiteboard', personal, 'Office whiteboard covered in Q4 product launch milestones and sticky notes.', ['whiteboard', 'office', 'notes', 'diagram', 'planning', 'work'], 'Q4 Launch Board\n1. Sync load test 3x\n2. Help center docs\n3. 10% rollout'],
    ['demo-photo-garden', personal, 'Ripe red tomatoes growing on leafy green vines in a backyard garden.', ['tomatoes', 'garden', 'vegetables', 'plants', 'red', 'harvest'], ''],
    ['demo-photo-snow', cameraRoll.id, 'Quiet street blanketed in fresh white snow under glowing evening streetlights.', ['snow', 'winter', 'street', 'night', 'weather'], ''],
    ['demo-photo-cake', cameraRoll.id, 'Homemade birthday cake topped with five lit candles.', ['birthday cake', 'candles', 'dessert', 'celebration', 'food', 'baking'], ''],
    ['demo-photo-wireframe', personal, 'Hand-drawn UI wireframe sketch of the app sidebar and main layout.', ['wireframe', 'sketch', 'design', 'UI', 'notebook', 'document'], 'First Screen Sketch\nSidebar · Filter Bar · Composer'],
    ['demo-photo-lake-1', cameraRoll.id, 'Calm alpine lake framed by dark mountain peaks beneath a clear sky.', ['lake', 'mountains', 'nature', 'water', 'landscape', 'hiking'], ''],
    ['demo-photo-lake-2', cameraRoll.id, 'Calm alpine lake framed by dark mountain peaks beneath a clear sky.', ['lake', 'mountains', 'nature', 'water', 'landscape', 'hiking'], ''],
    ['demo-photo-lake-3', cameraRoll.id, 'Calm alpine lake framed by dark mountain peaks beneath a clear sky.', ['lake', 'mountains', 'nature', 'water', 'landscape', 'hiking'], ''],
    ['demo-photo-lake-retake', family.id, 'Mountain lake view reflecting tall peaks along the shoreline.', ['lake', 'mountains', 'nature', 'reflection', 'water', 'trip'], ''],
  ];
  runSql([
    PHOTOS_CHANGED('vision', `SELECT id AS vault_id FROM vaults`),
    `DELETE FROM photo_vision WHERE photo_id LIKE 'demo-%'`,
    ...demoVision.map(([photoId, vaultId, summary, labels, ocr]) => {
      const emb = demoEmbed([summary, labels.join(' '), ocr].filter(Boolean).join(' '));
      return `INSERT OR REPLACE INTO photo_vision (photo_id, vault_id, summary, labels, ocr, embedding, updated_at) VALUES (${[photoId, vaultId, summary, JSON.stringify(labels), ocr].map(sql).join(', ')}, ${emb ? sql(emb) : 'NULL'}, ${Date.now()})`;
    }),
  ]);
  await call(DEMO, `/vaults/${family.id}`, { chat: { ...(family.chat ?? {}), sharePlaces: true } }, 'PATCH');

  // Drafts, left as if typed on another device: one in the journal box when it shows #travel, and a reply under
  // Kyoto to Sam's open question. Each shows in its box until sent or emptied.
  const paragraph = (text: string) => ({ type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text }] }] });
  await call(
    DEMO,
    '/drafts',
    {
      drafts: [
        { kind: 'journal', key: '/journal?tag=demo-tag-travel', value: paragraph('Look up rail passes for the Kyoto trip') },
        { kind: 'comment', key: kyoto, value: "Not yet. I'm choosing between two near the" },
      ],
    },
    'PUT',
  );

  const signIn = (u: Person) => ({ token: u.token, user: { id: u.id, email: u.email, name: u.name } });
  writeFileSync(SESSION_FILE, JSON.stringify({ ...signIn(DEMO), sam: signIn(SAM) }));
  await letGo(before, keys);

  return { cards: mine.length + 3 + past.entries, pin: DEMO_PIN, recoveryKey, diaryOpen: !!diaryKey };
}
