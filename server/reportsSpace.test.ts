import { describe, expect, it } from 'vitest';
import { plainText } from '../src/domain/content';
import { parsePayload } from '../src/domain/payload';
import type { FullReport } from '../src/domain/reports';
import type { CardRecord, TodoCard } from '../src/domain/types';
import { removeExpired } from './cleanup';
import { changeReport, SHOT_DAYS } from './reports';
import { fillReportsSpace, SENT } from './reportsSpace';
import { DAY, setup } from './testHarness';
import type { SendPush } from './webpush';

const shot = { mime: 'image/png', width: 10, height: 20, data: btoa('picture') };
const details = { facts: { App: { version: 'abc' } }, trail: [] };

async function app() {
  const pushes: string[] = [];
  const push: SendPush = async (to, m) => (pushes.push(`${to.endpoint}: ${(m as { title: string }).title}`), 'sent');
  const t = setup({ owner: 'olive@example.com', sendPush: push });
  const fay = await t.signIn('fay');
  const send = (method: string, path: string, body?: unknown, who = fay) => t.call(`/api/reports${path}`, { method, ...(body ? { body: JSON.stringify(body) } : {}) }, who.cookie);
  const report = async (over: object = {}, who = fay) =>
    ((await (await send('POST', '', { client_id: crypto.randomUUID(), kind: 'bug', body: 'It *broke*\n\nOn my phone', details, platform: 'web', version: 'abc', shots: [shot], ...over }, who)).json()) as { id: number }).id;
  const see = async (id: number) => (await (await send('GET', `/${id}`)).json()) as FullReport;
  const owner = async () => {
    const olive = await t.signIn('olive');
    for (const p of [olive, fay]) await t.db.prepare(`INSERT INTO push_subscriptions (id, user_id, endpoint, p256dh, auth, time_zone, created_at) VALUES (?, ?, ?, 'k', 'a', 'UTC', 1)`).bind(p.user.id, p.user.id, p.user.name).run();
    const space = `reports-${olive.user.id}`;
    const entries = async () => (await t.pull(olive.cookie)).records.filter((r) => r.vault_id === space && parsePayload(r.payload).type !== 'tag');
    /** Saves an entry as one of the owner's devices. */
    const save = (r: CardRecord, change: object, over: Partial<CardRecord> = {}) =>
      t.push(olive.cookie, [{ ...r, updated_at: r.updated_at + 1, payload: JSON.stringify({ ...parsePayload(r.payload), ...change }), ...over }]);
    const reply = (to: string, text: string, over: Partial<CardRecord> = {}) =>
      t.push(olive.cookie, [
        {
          id: crypto.randomUUID(), vault_id: space, updated_at: 1_000_000, deleted: false, seq: 0,
          payload: JSON.stringify({ type: 'note', title: '', tags: [], createdAt: 1, replyTo: { id: to }, content: { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text }] }] } }),
          ...over,
        },
      ]);
    return { olive, space, entries, save, reply };
  };
  return { ...t, fay, send, report, see, owner, pushes, tell: push };
}

describe('the Reports space', () => {
  it('has each report as a todo from its sender, with the picture, closed to AI and new to the owner', async () => {
    const t = await app();
    const o = await t.owner();
    const id = await t.report();
    const me = (await (await t.call('/api/me', {}, o.olive.cookie)).json()) as { vaults: { id: string }[] };
    expect(me.vaults.find((v) => v.id === o.space)).toMatchObject({ name: 'Reports', members: 2, ai_access: 'off', role: 'owner' });
    const [entry, ...more] = await o.entries();
    expect(more).toEqual([]);
    const card = parsePayload(entry.payload) as TodoCard;
    expect(card).toMatchObject({ type: 'todo', status: 'open', author: { id: t.fay.user.id, name: 'fay' } });
    expect(card.title).toBe('It *broke*');
    expect(plainText(card.content)).toContain('On my phone');
    expect(plainText(card.content)).toContain(`#${id} · web · abc`);
    expect(plainText(card.pages![0])).toContain('version: abc');
    const photo = card.content.content!.find((n) => n.type === 'photo')!.attrs!.id as string;
    expect(await (await t.call(`/api/attachments/${photo}`, {}, o.olive.cookie)).text()).toBe('picture');
    expect((await t.call(`/api/attachments/${photo}`, {}, (await t.signIn('guy')).cookie)).status).toBe(404);
    expect(t.pushes).toEqual(['olive: fay in Reports']);
    // The sender isn't in it.
    expect((await t.pull(t.fay.cookie)).records).toEqual([]);
  });

  it('takes in those sent before the owner signed in, once each', async () => {
    const t = await app();
    await t.report();
    await t.report({ kind: 'idea' });
    const o = await t.owner();
    await fillReportsSpace(t.db, t.env, 1_000_000, t.tell);
    await t.db.prepare(`UPDATE reports SET card_id = NULL`).run();
    await fillReportsSpace(t.db, t.env, 1_000_000, t.tell);
    expect(await o.entries()).toHaveLength(2);
  });

  it('makes a report done when it’s ticked, open when it’s unticked and closed in the Trash', async () => {
    const t = await app();
    const o = await t.owner();
    const id = await t.report();
    const step = async (change: object, deleted = false) => {
      await o.save((await o.entries())[0], change, { deleted });
      return (await t.see(id)).status;
    };
    expect(await step({ color: 'red' })).toBe('open');
    expect(await step({ status: 'done', completedAt: 5 })).toBe('done');
    expect(t.pushes).toContain('fay: Your problem is done');
    expect(await step({ status: 'open', completedAt: null })).toBe('open');
    expect(await step({}, true)).toBe('closed');
    expect(await step({})).toBe('open');
    // Closed by the agent, then in and out of the Trash: still closed, and the person isn't told it's done.
    await changeReport(t.db, t.env, id, { status: 'closed' }, { user: o.olive.user, app: 'Claude Code' }, 1_000_000, t.tell);
    expect(await step({}, true)).toBe('closed');
    expect(await step({})).toBe('closed');
    expect(t.pushes.filter((p) => p.endsWith('is done'))).toHaveLength(1);
  });

  it('sends the owner’s replies to the person, once, and nothing else they write', async () => {
    const t = await app();
    const o = await t.owner();
    const id = await t.report();
    const [entry] = await o.entries();
    await o.reply('something-else', 'Not about a report');
    await o.reply(entry.id, 'In another space', { vault_id: o.olive.vault });
    expect((await t.see(id)).messages).toEqual([]);
    await o.reply(entry.id, 'Which phone?');
    expect((await t.see(id)).messages).toMatchObject([{ author: 'owner', app: null, body: 'Which phone?' }]);
    expect(t.pushes).toContain('fay: An answer to your problem');
    const sent = (await o.entries()).find((r) => r.payload.includes('Which phone?'))!;
    expect(parsePayload(sent.payload).reactions).toEqual({ [SENT]: ['app-reports'] });
    // Changed later, it isn't sent again.
    await o.save(sent, { color: 'red' });
    // The person's answer comes as a reply, and can be replied to as well.
    await t.send('POST', `/${id}/messages`, { body: 'A Pixel' });
    const answer = (await o.entries()).find((r) => r.payload.includes('A Pixel'))!;
    expect(parsePayload(answer.payload)).toMatchObject({ author: { name: 'fay' }, replyTo: { id: entry.id } });
    await o.reply(answer.id, 'Thanks');
    expect((await t.see(id)).messages.map((m) => m.body)).toEqual(['Which phone?', 'A Pixel', 'Thanks']);
  });

  it('does nothing for someone else who writes in it', async () => {
    const t = await app();
    const o = await t.owner();
    const id = await t.report();
    const guy = await t.signIn('guy');
    await t.db.prepare(`INSERT INTO vault_members (vault_id, user_id, role) VALUES (?, ?, 'editor')`).bind(o.space, guy.user.id).run();
    const [entry] = await o.entries();
    await t.push(guy.cookie, [{ ...entry, updated_at: entry.updated_at + 1, payload: JSON.stringify({ ...parsePayload(entry.payload), status: 'done' }) }]);
    expect((await t.see(id)).status).toBe('open');
  });

  it('shows what the agent did: a report done, and an answer', async () => {
    const t = await app();
    const o = await t.owner();
    const id = await t.report();
    await changeReport(t.db, t.env, id, { status: 'done', reply: 'Fixed', note: 'in abc123' }, { user: o.olive.user, app: 'Claude Code' }, 1_000_000, t.tell);
    const cards = (await o.entries()).map((r) => parsePayload(r.payload));
    expect(cards).toHaveLength(2);
    expect(cards.find((c) => c.type === 'todo')).toMatchObject({ status: 'done' });
    expect(cards.find((c) => c.type === 'note')).toMatchObject({ author: { id: o.olive.user.id }, reactions: { [SENT]: ['app-reports'] } });
    expect((await t.see(id)).messages).toHaveLength(1);
    // Saying more opens it again.
    await t.send('POST', `/${id}/messages`, { body: 'Still broken' });
    expect((await o.entries()).map((r) => parsePayload(r.payload)).find((c) => c.type === 'todo')).toMatchObject({ status: 'open' });
  });

  it('lets go of a report its sender took back, and of old screenshots', async () => {
    const t = await app();
    const o = await t.owner();
    const id = await t.report();
    expect((await t.send('DELETE', `/${id}`, undefined, o.olive)).status).toBe(404);
    await t.send('DELETE', `/${id}`);
    const [gone] = await o.entries();
    expect(gone.deleted).toBe(true);
    expect(gone.payload).not.toContain('broke');
    expect((await t.db.prepare(`SELECT COUNT(*) AS n FROM card_versions WHERE payload LIKE '%broke%'`).first<{ n: number }>())!.n).toBe(0);
    expect((await t.db.prepare(`SELECT COUNT(*) AS n FROM attachments`).first<{ n: number }>())!.n).toBe(0);

    const old = await t.report({ body: 'Old' });
    await changeReport(t.db, t.env, old, { status: 'done' }, { user: o.olive.user, app: 'Claude Code' }, 1_000_000, t.tell);
    const entry = async () => (await t.db.prepare(`SELECT payload FROM cards WHERE payload LIKE '%Old%'`).first<{ payload: string }>())!.payload;
    expect(await entry()).toContain('"photo"');
    await removeExpired(t.db, 1_000_000 + (SHOT_DAYS + 1) * DAY);
    expect(await entry()).not.toContain('"photo"');
  });

  it('refuses to write reports into a conflicting space owned by someone else', async () => {
    const t = await app();
    const o = await t.owner();
    // Simulate a pre-existing vault with the owner's reports-<id> owned by someone else.
    await t.db.prepare(`INSERT INTO vaults (id, owner_id, name, created_at) VALUES (?, ?, 'Trap', 1)`).bind(o.space, t.fay.user.id).run();
    await t.db.prepare(`INSERT INTO vault_members (vault_id, user_id, role) VALUES (?, ?, 'owner')`).bind(o.space, t.fay.user.id).run();
    await t.report({ body: 'Private bug' });
    expect((await t.pull(t.fay.cookie)).records).toEqual([]);
  });

  it('prevents predictable card_id collision DoS, scrubs card_translations/photo_vision on takeBack, and prunes orphaned attachments on removeOldShots', async () => {
    const t = await app();
    const o = await t.owner();
    // Attacker pre-creates predictable card IDs "report-1" in their own vault.
    await t.push(t.fay.cookie, [
      {
        id: 'report-1',
        vault_id: t.fay.vault,
        updated_at: 1,
        deleted: false,
        seq: 0,
        payload: JSON.stringify({ type: 'note', title: 'squat', tags: [], createdAt: 1, content: { type: 'doc', content: [] } }),
      },
    ]);

    const id = await t.report({ body: 'Real bug after squat' });
    const entries = await o.entries();
    expect(entries).toHaveLength(1);
    expect(entries[0].id).not.toBe('report-1');
    const photoId = (parsePayload(entries[0].payload) as TodoCard).content.content!.find((n) => n.type === 'photo')!.attrs!.id as string;

    // Seed card_translations and photo_vision rows tied to this report card/photo, then take back.
    await t.db
      .prepare(`INSERT INTO card_translations (card_id, target_lang, source_text, from_lang, pieces, updated_at) VALUES (?, 'en', 'hi', 'ja', '["hi"]', 1)`)
      .bind(entries[0].id)
      .run();
    await t.db
      .prepare(`INSERT INTO photo_vision (photo_id, vault_id, summary, labels, ocr, updated_at) VALUES (?, ?, 'sum', '[]', 'secret', 1)`)
      .bind(photoId, o.space)
      .run();

    await t.send('DELETE', `/${id}`);
    expect((await t.db.prepare(`SELECT COUNT(*) AS n FROM card_translations WHERE card_id = ?`).bind(entries[0].id).first<{ n: number }>())!.n).toBe(0);
    expect((await t.db.prepare(`SELECT COUNT(*) AS n FROM photo_vision WHERE photo_id = ?`).bind(photoId).first<{ n: number }>())!.n).toBe(0);

    // Aged done report: removeExpired removes photo_vision + attachments as well as report_shots.
    const aged = await t.report({ body: 'Aged shot' });
    await changeReport(t.db, t.env, aged, { status: 'done' }, { user: o.olive.user, app: 'Claude Code' }, 1_000_000, t.tell);
    const agedEntry = (await o.entries()).find((r) => r.payload.includes('Aged shot'))!;
    const agedPhoto = (parsePayload(agedEntry.payload) as TodoCard).content.content!.find((n) => n.type === 'photo')!.attrs!.id as string;
    await t.db
      .prepare(`INSERT INTO photo_vision (photo_id, vault_id, summary, labels, ocr, updated_at) VALUES (?, ?, 'sum', '[]', 'aged-ocr', 1)`)
      .bind(agedPhoto, o.space)
      .run();
    await removeExpired(t.db, 1_000_000 + (SHOT_DAYS + 1) * DAY);
    expect((await t.db.prepare(`SELECT COUNT(*) AS n FROM attachments WHERE id = ?`).bind(agedPhoto).first<{ n: number }>())!.n).toBe(0);
    expect((await t.db.prepare(`SELECT COUNT(*) AS n FROM photo_vision WHERE photo_id = ?`).bind(agedPhoto).first<{ n: number }>())!.n).toBe(0);
  });
});
