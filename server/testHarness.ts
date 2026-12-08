import { expect } from 'vitest';
import type { CardRecord } from '../src/domain/types';
import type { PullResponse, PushResult, SessionInfo } from '../src/sync/protocol';
import { createApp } from './app';
import type { GoogleFetch } from './drive';
import type { AiBinding } from './translate';
import type { WebFetch } from './unfurl';
import type { SendPush } from './webpush';
import { InvalidGoogleToken, type VerifyGoogleToken } from './auth';
import { createTestDb } from './testDb';

export const CLIENT_ID = 'test-client';
export const DAY = 86_400_000;

export function setup(options: { googleFetch?: GoogleFetch; webFetch?: WebFetch; clientSecret?: string; ai?: AiBinding; sendPush?: SendPush; owner?: string; startAt?: number } = {}) {
  const db = createTestDb();
  let clock = options.startAt ?? 1_000_000;
  const verifyGoogle: VerifyGoogleToken = async (credential) => {
    if (credential === 'bad') throw new InvalidGoogleToken('no');
    return { sub: credential, email: `${credential}@example.com`, name: credential, picture: `https://photos.example/${credential}.jpg` };
  };
  const app = createApp({ verifyGoogle, now: () => clock, googleFetch: options.googleFetch, webFetch: options.webFetch, sendPush: options.sendPush });
  const env = { DB: db, GOOGLE_CLIENT_ID: CLIENT_ID, GOOGLE_CLIENT_SECRET: options.clientSecret, AI: options.ai, OWNER_EMAILS: options.owner };
  const call = (path: string, init: RequestInit = {}, cookie?: string) =>
    app.request(path, { ...init, headers: { 'content-type': 'application/json', ...(cookie ? { cookie } : {}), ...init.headers } }, env);
  const signIn = async (name: string) => {
    const res = await call('/api/auth/google', { method: 'POST', body: JSON.stringify({ credential: name }) });
    const info = (await res.json()) as SessionInfo;
    const cookie = res.headers.get('set-cookie')!.split(';')[0];
    return { ...info, cookie, vault: info.vaults[0].id, res };
  };
  const push = async (cookie: string, records: CardRecord[]) => {
    const res = await call('/api/sync/push', { method: 'POST', body: JSON.stringify({ records }) }, cookie);
    expect(res.status).toBe(200);
    return ((await res.json()) as { results: PushResult[] }).results;
  };
  const pull = async (cookie: string, since = 0) => (await (await call(`/api/sync/pull?since=${since}`, {}, cookie)).json()) as PullResponse;
  return { db, env, call, signIn, push, pull, advance: (ms: number) => (clock += ms) };
}

export const rec = (vault: string, id: string, over: Partial<CardRecord> = {}): CardRecord => ({
  id, vault_id: vault, updated_at: 100, deleted: false, seq: 0, payload: `payload-${id}`, ...over,
});

export const REDIRECT = 'https://claude.ai/api/mcp/auth_callback';

async function challengeFor(verifier: string) {
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier)));
  return btoa(String.fromCharCode(...digest)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

/** Runs the whole OAuth flow an AI app goes through, approving it as the signed-in user. */
export async function connectAi(call: ReturnType<typeof setup>['call'], cookie: string, name = 'Claude', asked: { resource?: string; scope?: string } = {}, approved = asked) {
  const reg = (await (await call('/api/oauth/register', { method: 'POST', body: JSON.stringify({ client_name: name, redirect_uris: [REDIRECT] }) })).json()) as {
    client_id: string;
  };
  const verifier = 'v'.repeat(20) + crypto.randomUUID();
  const approval = await call(
    '/api/oauth/authorize',
    {
      method: 'POST',
      body: JSON.stringify({
        client_id: reg.client_id,
        redirect_uri: REDIRECT,
        code_challenge: await challengeFor(verifier),
        code_challenge_method: 'S256',
        state: 'xyz',
        ...approved,
        approve: true,
      }),
    },
    cookie,
  );
  const { redirect } = (await approval.json()) as { redirect: string };
  const code = new URL(redirect).searchParams.get('code')!;
  const form = new URLSearchParams({ grant_type: 'authorization_code', code, client_id: reg.client_id, redirect_uri: REDIRECT, code_verifier: verifier, ...asked });
  const tokens = (await (
    await call('/api/oauth/token', { method: 'POST', body: form.toString(), headers: { 'content-type': 'application/x-www-form-urlencoded' } })
  ).json()) as { access_token: string; refresh_token: string; error?: string };
  return { clientId: reg.client_id, verifier, redirect, ...tokens };
}

export { challengeFor };

/** Two signed-in people, with helpers for calling the API as either. */
export async function people() {
  const t = setup();
  const ann = await t.signIn('ann');
  const ben = await t.signIn('ben');
  const json = async <T>(res: Response | Promise<Response>) => (await (await res).json()) as T;
  const send = (cookie: string, method: string, path: string, body?: unknown) =>
    t.call(path, { method, ...(body === undefined ? {} : { body: JSON.stringify(body) }) }, cookie);
  const me = async (cookie: string) => json<SessionInfo>(t.call('/api/me', {}, cookie));
  const ids = async (cookie: string) => (await t.pull(cookie)).records.map((r) => r.id).sort();
  return { ...t, ann, ben, json, send, me, ids };
}

export const notePayload = (title: string, extra: object = {}) =>
  JSON.stringify({ type: 'note', title, content: { type: 'doc', content: [] }, tags: [], createdAt: 1, ...extra });
