import { describe, expect, it } from 'vitest';
import type { FullReport, Report, ReportsSummary } from '../src/domain/reports';
import { removeExpired } from './cleanup';
import { changeReport, getReport, listReports, REPORTS_A_DAY, SHOT_DAYS, type OwnerChange } from './reports';
import { DAY, setup } from './testHarness';
import type { SendPush } from './webpush';

const shot = { mime: 'image/png', width: 10, height: 20, data: btoa('picture') };
const details = { facts: { App: { version: 'abc' } }, trail: [{ ago: 3, kind: 'page', what: '/journal' }] };

async function app() {
  const pushes: { endpoint: string; message: { title: string; body: string; url: string } }[] = [];
  const push: SendPush = async (to, message) => (pushes.push({ endpoint: to.endpoint, message: message as never }), 'sent');
  const t = setup({ owner: 'Olive@example.com, other@example.com', sendPush: push });
  const [olive, fay, guy] = [await t.signIn('olive'), await t.signIn('fay'), await t.signIn('guy')];
  for (const p of [olive, fay, guy]) {
    await t.db.prepare(`INSERT INTO push_subscriptions (id, user_id, endpoint, p256dh, auth, time_zone, created_at) VALUES (?, ?, ?, 'k', 'a', 'UTC', 1)`).bind(p.user.id, p.user.id, p.user.name).run();
  }
  const send = (who: { cookie: string }, method: string, path: string, body?: unknown) => t.call(`/api/reports${path}`, { method, ...(body ? { body: JSON.stringify(body) } : {}) }, who.cookie);
  const get = async <T>(who: { cookie: string }, path: string) => (await (await send(who, 'GET', path)).json()) as T;
  const report = async (who: { cookie: string }, over: object = {}) => {
    const res = await send(who, 'POST', '', { client_id: crypto.randomUUID(), kind: 'bug', body: 'It broke', details, platform: 'web', version: 'abc', shots: [shot], ...over });
    return { status: res.status, ...((await res.json()) as { id: number }) };
  };
  const change = (id: number, to: OwnerChange) => changeReport(t.db, {}, id, to, { user: olive.user, app: 'Claude Code' }, 1_000_000, push);
  return { ...t, olive, fay, guy, send, get, report, change, pushes };
}

describe('reports', () => {
  it('reach the owner, with the details and screenshots, and nobody else', async () => {
    const t = await app();
    const { id, status } = await t.report(t.fay);
    expect(status).toBe(201);
    expect(t.pushes).toEqual([{ endpoint: 'olive', message: { title: 'fay in Reports', body: 'It broke', url: `/journal?vault=reports-${t.olive.user.id}`, tag: `chat:reports-${t.olive.user.id}` } }]);
    const seen = await t.get<FullReport>(t.fay, `/${id}`);
    expect(seen).toMatchObject({ details, mine: true, unread: false });
    expect(await (await t.call(`/api/reports/shots/${seen.shots[0].id}`, {}, t.fay.cookie)).text()).toBe('picture');
    expect(await getReport(t.db, id, t.olive.user.id, true)).toMatchObject({ details, from: { name: 'fay' }, unread: true });
    // The owner's own isn't news to them.
    const own = await t.report(t.olive);
    expect(await getReport(t.db, own.id, t.olive.user.id, true)).toMatchObject({ unread: false });

    // Others' aren't on the owner's own feedback page: they're in their Reports space.
    expect((await t.send(t.olive, 'GET', `/${id}`)).status).toBe(404);
    expect((await t.send(t.olive, 'GET', `/shots/${seen.shots[0].id}`)).status).toBe(404);
    expect((await t.send(t.guy, 'GET', `/${id}`)).status).toBe(404);
    expect((await t.send(t.guy, 'GET', `/shots/${seen.shots[0].id}`)).status).toBe(404);
    expect((await t.send(t.guy, 'POST', `/${id}/messages`, { body: 'hi' })).status).toBe(404);
    expect((await t.send(t.guy, 'DELETE', `/${id}`)).status).toBe(404);
    expect((await t.get<{ reports: Report[] }>(t.guy, '')).reports).toEqual([]);
  });

  it('are kept once, when one is sent again after a lost answer', async () => {
    const t = await app();
    const client_id = crypto.randomUUID();
    const first = await t.report(t.fay, { client_id });
    expect((await t.report(t.fay, { client_id })).id).toBe(first.id);
    expect((await t.get<{ reports: Report[] }>(t.fay, '')).reports).toHaveLength(1);
    // Someone else's with the same one is their own.
    expect((await t.report(t.guy, { client_id })).id).not.toBe(first.id);
  });

  it('turn down what the app would never send, and too many in a day', async () => {
    const t = await app();
    for (const bad of [{ kind: 'x' }, { body: ' ' }, { shots: [{ ...shot, mime: 'text/html' }] }, { shots: Array(5).fill(shot) }, { shots: [{ ...shot, data: '<b>' }] }]) {
      expect((await t.report(t.fay, bad)).status).toBe(400);
    }
    expect((await t.report(t.fay, { details: 'nonsense' })).status).toBe(201);
    for (let i = 1; i < REPORTS_A_DAY; i++) await t.report(t.fay);
    expect((await t.report(t.fay)).status).toBe(429);
    t.advance(DAY + 1);
    expect((await t.report(t.fay)).status).toBe(201);
  });

  it('tell the person of an answer and of being done, and keep the owner’s notes from them', async () => {
    const t = await app();
    const { id } = await t.report(t.fay);
    t.pushes.length = 0;
    await t.change(id, { note: 'for me' });
    expect((await t.get<ReportsSummary>(t.fay, '/summary')).unread).toBe(0);
    await t.change(id, { reply: 'Which browser?' });
    await t.change(id, { status: 'doing' });
    await t.change(id, { status: 'done' });
    expect(t.pushes.map((p) => [p.endpoint, p.message.title])).toEqual([['fay', 'An answer to your problem'], ['fay', 'Your problem is done']]);
    expect((await t.get<ReportsSummary>(t.fay, '/summary')).unread).toBe(1);
    expect((await t.get<FullReport>(t.fay, `/${id}`)).messages.map((m) => m.body)).toEqual(['Which browser?']);
    expect((await getReport(t.db, id, t.olive.user.id, true))!.messages.map((m) => m.author)).toEqual(['note', 'owner']);
    // Saying more opens it again.
    const more = (await (await t.send(t.fay, 'POST', `/${id}/messages`, { body: 'Still broken', shots: [shot] })).json()) as FullReport;
    expect(more.status).toBe('open');
    expect(more.messages.at(-1)).toMatchObject({ author: 'reporter', shots: [{ width: 10 }] });
  });

  it('go when taken back or with the account, and their screenshots some time after they’re done', async () => {
    const t = await app();
    const left = async (table: string) => (await t.db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).first<{ n: number }>())!.n;
    const { id } = await t.report(t.fay);
    expect((await t.send(t.fay, 'DELETE', `/${id}`)).status).toBe(200);
    expect(await left('report_shots')).toBe(0);
    const kept = await t.report(t.fay);
    await t.change(kept.id, { status: 'done' });
    await removeExpired(t.db, 1_000_000 + (SHOT_DAYS - 1) * DAY);
    expect(await left('report_shots')).toBe(1);
    await removeExpired(t.db, 1_000_000 + (SHOT_DAYS + 1) * DAY);
    expect([await left('report_shots'), await left('reports')]).toEqual([0, 1]);
    const again = await t.signIn('fay');
    await t.call('/api/account/delete', { method: 'POST', body: JSON.stringify({ email: 'fay@example.com' }) }, again.cookie);
    expect(await left('reports')).toBe(0);
  });

  it('prevents delete-and-resubmit quota bypass, handles deleted report messages with 404, and filters listReports in SQL', async () => {
    const t = await app();
    // Submit and immediately delete REPORTS_A_DAY reports — deleted tombstones still count toward daily quota.
    for (let i = 0; i < REPORTS_A_DAY; i++) {
      const created = await t.report(t.fay);
      expect(created.status).toBe(201);
      expect((await t.send(t.fay, 'DELETE', `/${created.id}`)).status).toBe(200);
    }
    expect((await t.report(t.fay)).status).toBe(429);

    // Deleting a report and posting a message returns 404 (not 500 or 200 null).
    t.advance(DAY + 1);
    const created = await t.report(t.fay);
    expect((await t.send(t.fay, 'DELETE', `/${created.id}`)).status).toBe(200);
    expect((await t.send(t.fay, 'POST', `/${created.id}/messages`, { body: 'after delete' })).status).toBe(404);

    // SQL filtering on listReports returns matching kind/status cleanly.
    const bug = await t.report(t.guy, { kind: 'bug', body: 'Open bug' });
    const idea = await t.report(t.guy, { kind: 'idea', body: 'Closed idea' });
    await t.change(idea.id, { status: 'closed' });
    const onlyOpenBugs = await listReports(t.db, t.olive.user.id, true, { status: 'open', kind: 'bug' });
    expect(onlyOpenBugs.map((r) => r.id)).toEqual([bug.id]);
    const onlyClosedIdeas = await listReports(t.db, t.olive.user.id, true, { status: 'closed', kind: 'idea' });
    expect(onlyClosedIdeas.map((r) => r.id)).toEqual([idea.id]);
  });
});
