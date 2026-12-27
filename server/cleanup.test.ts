import { describe, expect, it } from 'vitest';
import { SESSION_DAYS } from './auth';
import { removeExpired } from './cleanup';
import { connectAi, DAY, setup } from './testHarness';

describe('removing expired rows', () => {
  it('drops expired sessions and AI tokens, and keeps live ones', async () => {
    const t = setup();
    const ann = await t.signIn('ann');
    await connectAi(t.call, ann.cookie);
    const count = (table: string) => (t.db.raw.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n;
    expect([count('sessions'), count('oauth_tokens'), count('oauth_grants')]).toEqual([1, 1, 1]);

    await removeExpired(t.db, 1_000_000 + DAY);
    expect([count('sessions'), count('oauth_grants')]).toEqual([1, 1]);
    expect((await t.call('/api/me', {}, ann.cookie)).status).toBe(200);

    await removeExpired(t.db, 1_000_000 + (SESSION_DAYS + 400) * DAY);
    expect([count('sessions'), count('oauth_tokens'), count('oauth_grants'), count('oauth_clients')]).toEqual([0, 0, 0, 0]);
  });

  it("keeps each space's newest 100 feed fetches", async () => {
    const t = setup();
    const ann = await t.signIn('ann');
    const ben = await t.signIn('ben');
    const add = t.db.raw.prepare(`INSERT INTO feed_fetch_logs (id, vault_id, kind, platform, target, created_at) VALUES (?, ?, 'board', 'web', 'x', ?)`);
    for (let i = 0; i < 130; i++) add.run(`ann-${i}`, ann.vault, i);
    for (let i = 0; i < 40; i++) add.run(`ben-${i}`, ben.vault, i);

    await removeExpired(t.db, 1_000_000);
    const kept = t.db.raw.prepare(`SELECT vault_id, COUNT(*) AS n, MIN(created_at) AS oldest FROM feed_fetch_logs GROUP BY vault_id`).all();
    expect(kept).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ vault_id: ann.vault, n: 100, oldest: 30 }),
        expect.objectContaining({ vault_id: ben.vault, n: 40, oldest: 0 }),
      ]),
    );
  });
});
