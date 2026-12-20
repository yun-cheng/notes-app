import { describe, expect, it, vi } from 'vitest';
import { normalizeTelemetryRoute, scrubClientErrorMessage, scrubErrorName } from '../src/domain/telemetry';
import type { AdminHealthResponse } from '../src/sync/protocol';
import { removeExpired } from './cleanup';
import { ALERT_COOLDOWN_MS, ALERT_ESCALATION_MIN_GAP_MS, ALERT_STATE_RETENTION_MS, checkMonitoringAlerts } from './monitoringAlerts';
import { reportsSpaceId } from './reportsSpace';
import { extractMcpOperation, inspectMcpReply, loadAdminHealth, recordClientError, recordCronRun, recordServerError, recordSlowRequest, TELEMETRY_RETENTION_DAYS } from './telemetry';
import { connectAi, DAY, notePayload, rec, setup } from './testHarness';

describe('monitoring telemetry & owner /api/admin/health', () => {
  it('extracts metadata-only MCP operation labels without arguments or resource URIs', () => {
    expect(extractMcpOperation({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'search_cards', arguments: { query: 'secret salary' } } })).toBe('tool:search_cards');
    expect(extractMcpOperation({ jsonrpc: '2.0', id: 2, method: 'prompts/get', params: { name: 'daily_briefing', arguments: { topic: 'private' } } })).toBe('prompt:daily_briefing');
    expect(extractMcpOperation({ jsonrpc: '2.0', id: 3, method: 'resources/read', params: { uri: 'notes://card/secret-card-id-123' } })).toBe('resources/read');
    expect(extractMcpOperation({ jsonrpc: '2.0', id: 4, method: 'tools/list' })).toBe('tools/list');
    expect(extractMcpOperation(null)).toBe('invalid');

    expect(inspectMcpReply({ jsonrpc: '2.0', id: 1, result: { content: [] } })).toEqual({ ok: true });
    expect(inspectMcpReply({ jsonrpc: '2.0', id: 1, result: { isError: true, content: [] } })).toEqual({ ok: false, errorCode: 'tool_error' });
    expect(inspectMcpReply({ jsonrpc: '2.0', id: 1, error: { code: -32602, message: 'bad' } })).toEqual({ ok: false, errorCode: '-32602' });
  });

  it('gates /api/admin/health to OWNER_EMAILS and exposes owner flag only to owners on /api/reports/summary', async () => {
    const t = setup({ owner: 'ann@example.com', startAt: Date.UTC(2026, 11, 13, 12, 0, 0) });
    const ann = await t.signIn('ann');
    const ben = await t.signIn('ben');

    const annSummary = (await (await t.call('/api/reports/summary', {}, ann.cookie)).json()) as { unread: number; owner?: boolean };
    const benSummary = (await (await t.call('/api/reports/summary', {}, ben.cookie)).json()) as { unread: number; owner?: boolean };
    expect(annSummary.owner).toBe(true);
    expect(benSummary.owner).toBeUndefined();

    const denied = await t.call('/api/admin/health', {}, ben.cookie);
    expect(denied.status).toBe(403);

    const ok = await t.call('/api/admin/health?days=7', {}, ann.cookie);
    expect(ok.status).toBe(200);
    const body = (await ok.json()) as AdminHealthResponse;
    expect(body.days).toBe(7);
    expect(body.users.total).toBe(2);
    expect(body.users.activeSessions).toBe(2);
    expect(body.mcp.daily).toHaveLength(7);
    expect(body.errors.totalWindow).toBe(0);
  });

  it('records metadata-only MCP calls, tool errors, and server errors into /api/admin/health without leaking content', async () => {
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      const startAt = Date.UTC(2026, 11, 13, 12, 0, 0);
      const t = setup({ owner: 'ann@example.com', startAt });
      const ann = await t.signIn('ann');
      const ben = await t.signIn('ben');

      // Mark Ann active today and Ben active 3 days ago; create cards & a shared space.
      await t.call('/api/presence/ping', { method: 'POST' }, ann.cookie);
      await t.db.prepare(`UPDATE users SET last_seen_at = ? WHERE id = ?`).bind(startAt - 3 * DAY, ben.user.id).run();
      await t.push(ann.cookie, [rec(ann.vault, 'c1', { payload: notePayload('Top secret note') })]);
      await t.call(`/api/vaults/${ann.vault}/members`, { method: 'POST', body: JSON.stringify({ email: ben.user.email, role: 'editor' }) }, ann.cookie);

      // Connect an AI app and run both successful and failing MCP calls.
      const ai = await connectAi(t.call, ann.cookie, 'Claude Desktop');
      const mcp = (body: object) =>
        t.call('/api/mcp', {
          method: 'POST',
          headers: { authorization: `Bearer ${ai.access_token}` },
          body: JSON.stringify(body),
        });

      expect((await mcp({ jsonrpc: '2.0', id: 1, method: 'tools/list' })).status).toBe(200);
      expect(
        (await mcp({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'search_cards', arguments: { query: 'ULTRA_SECRET_QUERY' } } })).status,
      ).toBe(200);
      expect(
        (await mcp({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'nonexistent_tool', arguments: { secret: 'DO_NOT_LOG' } } })).status,
      ).toBe(200);
      expect(
        (await mcp({ jsonrpc: '2.0', id: 4, method: 'resources/read', params: { uri: 'notes://card/secret-uri-999' } })).status,
      ).toBe(200);

      // Record a 5xx server error rollup and verify aggregation.
      await recordServerError(t.db, {
        method: 'POST',
        route: '/api/sync/push',
        status: 500,
        errorName: 'TypeError',
        at: startAt,
      });

      const res = await t.call('/api/admin/health?days=7', {}, ann.cookie);
      expect(res.status).toBe(200);
      const health = (await res.json()) as AdminHealthResponse;

      expect(health.users.dau).toBe(1);
      expect(health.users.wau).toBe(2);
      expect(health.users.mau).toBe(2);
      expect(health.content.activeCards).toBe(1);
      expect(health.content.sharedVaults).toBe(1);
      expect(health.integrations.aiApps).toBe(1);

      expect(health.mcp.totalCalls).toBe(4);
      expect(health.mcp.totalErrors).toBe(2); // nonexistent_tool + missing resource
      expect(health.mcp.byClient).toEqual([expect.objectContaining({ client: 'Claude Desktop', calls: 4, errors: 2 })]);
      expect(health.mcp.byTool.map((x) => x.operation).sort()).toEqual([
        'resources/read',
        'tool:nonexistent_tool',
        'tool:search_cards',
        'tools/list',
      ]);

      expect(health.errors.total24h).toBe(1);
      expect(health.errors.totalWindow).toBe(1);
      expect(health.errors.recent[0]).toMatchObject({
        method: 'POST',
        route: '/api/sync/push',
        status: 500,
        errorName: 'TypeError',
        count: 1,
      });

      // Strict privacy check: neither logs nor health response contain arguments, queries, or resource URIs.
      const serialized = JSON.stringify(health) + logSpy.mock.calls.flat().join('\n') + errSpy.mock.calls.flat().join('\n');
      expect(serialized).not.toContain('ULTRA_SECRET_QUERY');
      expect(serialized).not.toContain('DO_NOT_LOG');
      expect(serialized).not.toContain('secret-uri-999');
      expect(serialized).not.toContain('Top secret note');

      // Daily cleanup prunes telemetry rollups older than 90 days.
      await removeExpired(t.db, startAt + (TELEMETRY_RETENTION_DAYS + 2) * DAY);
      const afterPrune = await loadAdminHealth(t.db, 90, startAt);
      expect(afterPrune.mcp.totalCalls).toBe(0);
      expect(afterPrune.errors.totalWindow).toBe(0);
    } finally {
      logSpy.mockRestore();
      errSpy.mockRestore();
    }
  });

  it('ingests allowlisted anonymous product events & scrubbed client errors without storing unknown events or PII', async () => {
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      const startAt = Date.UTC(2026, 11, 13, 12, 0, 0);
      const t = setup({ owner: 'ann@example.com', startAt });
      const ann = await t.signIn('ann');

      // Mix valid allowlisted events with a disallowed event and a route containing a secret UUID.
      const evRes = await t.call(
        '/api/telemetry/events',
        {
          method: 'POST',
          body: JSON.stringify({
            platform: 'pwa',
            events: [
              { event: 'page_viewed', route: '/vault/550e8400-e29b-41d4-a716-446655440000?q=secret', count: 2 },
              { event: 'entry_created', count: 3 },
              { event: 'not_allowed_event', route: '/hack', count: 99 },
            ],
          }),
        },
        ann.cookie,
      );
      expect(evRes.status).toBe(200);
      expect(await evRes.json()).toEqual({ ok: true, accepted: 2 });

      // Report a frontend error containing appVersion, quoted note text, an email, and a UUID.
      const errRes = await t.call(
        '/api/telemetry/errors',
        {
          method: 'POST',
          body: JSON.stringify({
            platform: 'web',
            appVersion: 'v2026.12.13',
            route: '/card/550e8400-e29b-41d4-a716-446655440000',
            errorName: 'TypeError',
            message: 'Cannot read "My Private Diary" for alice@secret.com (550e8400-e29b-41d4-a716-446655440000)',
          }),
        },
        ann.cookie,
      );
      expect(errRes.status).toBe(200);

      // Ping presence (records unlinkable DAU hash), record a slow endpoint, and run a cron task (ok + error).
      await t.call('/api/presence/ping', { method: 'POST' }, ann.cookie);
      await recordSlowRequest(t.db, { method: 'POST', route: '/api/sync/push', status: 200, durationMs: 1450, at: startAt });
      await recordCronRun(t.db, 'reminders', async () => undefined, startAt);
      await expect(
        recordCronRun(
          t.db,
          'drive_deletions',
          async () => {
            throw new RangeError('boom');
          },
          startAt,
        ),
      ).rejects.toThrow('boom');

      const health = (await (await t.call('/api/admin/health?days=7', {}, ann.cookie)).json()) as AdminHealthResponse;
      expect(health.analytics.pageViews).toBe(2);
      expect(health.analytics.featureActions).toBe(3);
      expect(health.analytics.topPages).toEqual([{ route: '/vault/:id', views: 2 }]);
      expect(health.analytics.topFeatures).toEqual([{ event: 'entry_created', count: 3 }]);
      expect(health.analytics.byPlatform).toEqual([{ platform: 'pwa', count: 5 }]);

      expect(health.clientErrors.total24h).toBe(1);
      expect(health.clientErrors.byPlatform).toEqual([{ platform: 'web', count: 1 }]);
      expect(health.clientErrors.recent[0]).toMatchObject({
        platform: 'web',
        appVersion: 'v2026.12.13',
        route: '/card/:id',
        errorName: 'TypeError',
        count: 1,
      });

      expect(health.users.dailyActive).toHaveLength(7);
      expect(health.users.dailyActive.at(-1)?.dau).toBe(1);

      expect(health.slowRequests.totalWindow).toBe(1);
      expect(health.slowRequests.routes[0]).toMatchObject({
        method: 'POST',
        route: '/api/sync/push',
        count: 1,
        avgMs: 1450,
        maxMs: 1450,
      });

      expect(health.crons.jobs).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ job: 'reminders', lastStatus: 'ok', runCount: 1, failCount: 0 }),
          expect.objectContaining({ job: 'drive_deletions', lastStatus: 'error', lastError: 'RangeError', runCount: 1, failCount: 1 }),
        ]),
      );

      expect(health.translations).toMatchObject({
        dailyLimit: 200,
        todayCalls: 0,
        todayUsers: 0,
        cappedUsersToday: 0,
        windowCalls: 0,
        windowUsers: 0,
        storedEntries: 0,
      });
      expect(health.translations.daily).toHaveLength(7);

      // Seed translation usage + D1 cached translation rows and verify /api/admin/health reports them accurately.
      await t.push(ann.cookie, [
        {
          id: 'card-tr-stat',
          vault_id: ann.vault,
          payload: JSON.stringify({ type: 'note', createdAt: startAt, title: '', content: { type: 'doc', content: [] }, tags: [] }),
          updated_at: startAt,
          deleted: false,
          seq: 0,
        },
      ]);
      await t.db
        .prepare('INSERT INTO translation_counts (user_id, day, count) VALUES (?, ?, ?)')
        .bind(ann.user.id, new Date(startAt).toISOString().slice(0, 10), 200)
        .run();
      await t.db
        .prepare('INSERT INTO card_translations (card_id, target_lang, source_text, from_lang, pieces, updated_at) VALUES (?, ?, ?, ?, ?, ?)')
        .bind('card-tr-stat', 'en', 'こんにちは', 'ja', '["Hello"]', startAt)
        .run();
      const withTr = await loadAdminHealth(t.db, 7, startAt);
      expect(withTr.translations).toMatchObject({
        todayCalls: 200,
        todayUsers: 1,
        cappedUsersToday: 1,
        windowCalls: 200,
        windowUsers: 1,
        storedEntries: 1,
        byTargetLang: [{ lang: 'en', count: 1 }],
      });

      const serialized = JSON.stringify(health) + errSpy.mock.calls.flat().join('\n');
      expect(serialized).not.toContain('My Private Diary');
      expect(serialized).not.toContain('alice@secret.com');
      expect(serialized).not.toContain('550e8400-e29b-41d4-a716-446655440000');
      expect(serialized).not.toContain('not_allowed_event');

      // 90-day cleanup prunes product_events_daily, client_errors_daily, active_users_daily, and slow_requests_daily.
      await removeExpired(t.db, startAt + (TELEMETRY_RETENTION_DAYS + 2) * DAY);
      const afterPrune = await loadAdminHealth(t.db, 90, startAt);
      expect(afterPrune.analytics.pageViews).toBe(0);
      expect(afterPrune.clientErrors.totalWindow).toBe(0);
      expect(afterPrune.slowRequests.totalWindow).toBe(0);
      expect(afterPrune.users.dailyActive.every((d) => d.dau === 0)).toBe(true);
    } finally {
      errSpy.mockRestore();
    }
  });

  it('posts proactive alerts into the owner Reports space with cooldown, escalation, and cron recovery reset', async () => {
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      const startAt = Date.UTC(2026, 11, 13, 12, 0, 0);
      const t = setup({ owner: 'ann@example.com', startAt });
      const ann = await t.signIn('ann');
      const env = { OWNER_EMAILS: 'ann@example.com' };

      // Below threshold: no alerts sent.
      for (let i = 0; i < 3; i++) {
        await recordServerError(t.db, { method: 'POST', route: '/api/sync/push', status: 500, errorName: 'Error', at: startAt });
      }
      expect(await checkMonitoringAlerts(t.db, env, startAt)).toEqual({ sent: [] });

      // Cross server 5xx threshold (10), client crash threshold (10), and fail a cron job.
      for (let i = 0; i < 7; i++) {
        await recordServerError(t.db, { method: 'POST', route: '/api/sync/push', status: 500, errorName: 'Error', at: startAt });
      }
      for (let i = 0; i < 6; i++) {
        await recordClientError(t.db, {
          platform: 'ios',
          appVersion: '0.1.0',
          route: '/space/vault-secret-123',
          errorName: 'SIGABRT',
          message: 'Crash reading "Secret Note" for bob@secret.com',
          at: startAt,
        });
      }
      for (let i = 0; i < 4; i++) {
        await recordClientError(t.db, {
          platform: 'android',
          appVersion: '1.0.0',
          route: '/settings',
          errorName: 'NullPointerException',
          message: 'Null deref',
          at: startAt,
        });
      }
      await expect(
        recordCronRun(
          t.db,
          'drive_deletions',
          async () => {
            throw new RangeError('boom');
          },
          startAt,
        ),
      ).rejects.toThrow('boom');

      const first = await checkMonitoringAlerts(t.db, env, startAt);
      expect(first.sent).toEqual(['server_errors_24h', 'client_errors_24h', 'cron_error:drive_deletions']);

      const space = reportsSpaceId(ann.user.id);
      const cardsAfterFirst = (
        await t.db.prepare(`SELECT id, payload FROM cards WHERE vault_id = ? AND deleted = 0 ORDER BY id`).bind(space).all<{ id: string; payload: string }>()
      ).results.filter((c) => c.id.startsWith('alert-'));
      expect(cardsAfterFirst).toHaveLength(3);
      const joined = cardsAfterFirst.map((c) => c.payload).join('\n');
      expect(joined).toContain('Server 5xx spike (10 in 24h)');
      expect(joined).toContain('Client crash spike (10 in 24h)');
      expect(joined).toContain('ios: 6, android: 4');
      expect(joined).toContain('Background job \\"drive_deletions\\" failing');
      expect(joined).not.toContain('Secret Note');
      expect(joined).not.toContain('bob@secret.com');
      expect(joined).not.toContain('vault-secret-123');

      // Within cooldown: running again 10 minutes later does NOT spam duplicate alerts.
      expect(await checkMonitoringAlerts(t.db, env, startAt + 10 * 60_000)).toEqual({ sent: [] });

      // Escalation: if server errors double (>= 20) after >= 30 min gap, re-alerts once with escalated title.
      // Meanwhile, repeated cron failures on the 5-minute schedule must NOT re-alert before the 6h cooldown.
      for (let i = 0; i < 10; i++) {
        await recordServerError(t.db, { method: 'POST', route: '/api/sync/push', status: 500, errorName: 'Error', at: startAt + ALERT_ESCALATION_MIN_GAP_MS });
      }
      for (let i = 0; i < 5; i++) {
        await expect(
          recordCronRun(
            t.db,
            'drive_deletions',
            async () => {
              throw new RangeError('still broken');
            },
            startAt + ALERT_ESCALATION_MIN_GAP_MS,
          ),
        ).rejects.toThrow('still broken');
      }
      const escalated = await checkMonitoringAlerts(t.db, env, startAt + ALERT_ESCALATION_MIN_GAP_MS);
      expect(escalated.sent).toEqual(['server_errors_24h']);

      // Cron recovery clears cooldown state so a subsequent failure alerts immediately.
      const recoveredAt = startAt + 40 * 60_000;
      await recordCronRun(t.db, 'drive_deletions', async () => 'ok', recoveredAt);
      expect(await checkMonitoringAlerts(t.db, env, recoveredAt)).toEqual({ sent: [] });

      const failedAgainAt = startAt + 45 * 60_000;
      await expect(
        recordCronRun(
          t.db,
          'drive_deletions',
          async () => {
            throw new TypeError('again');
          },
          failedAgainAt,
        ),
      ).rejects.toThrow('again');
      expect(await checkMonitoringAlerts(t.db, env, failedAgainAt)).toEqual({ sent: ['cron_error:drive_deletions'] });

      // After full 6h cooldown expires, still-active spike alerts again.
      const afterCooldown = startAt + ALERT_COOLDOWN_MS + 60_000;
      const repeated = await checkMonitoringAlerts(t.db, env, afterCooldown);
      expect(repeated.sent).toContain('client_errors_24h');

      // Cleanup removes alert rows older than 30 days.
      await removeExpired(t.db, afterCooldown + ALERT_STATE_RETENTION_MS + DAY);
      const remaining = await t.db.prepare(`SELECT COUNT(*) AS n FROM monitoring_alerts_sent`).first<{ n: number }>();
      expect(remaining?.n).toBe(0);
    } finally {
      errSpy.mockRestore();
    }
  });

  it('filters /api/admin/health by platform and supports owner-only test alert delivery', async () => {
    const startAt = Date.UTC(2026, 11, 13, 12, 0, 0);
    const t = setup({ owner: 'ann@example.com', startAt });
    const ann = await t.signIn('ann');
    const ben = await t.signIn('ben');

    await t.call(
      '/api/telemetry/events',
      { method: 'POST', body: JSON.stringify({ platform: 'ios', events: [{ event: 'page_viewed', route: '/journal', count: 3 }] }) },
      ann.cookie,
    );
    await t.call(
      '/api/telemetry/events',
      { method: 'POST', body: JSON.stringify({ platform: 'android', events: [{ event: 'entry_created', count: 2 }] }) },
      ann.cookie,
    );
    await recordClientError(t.db, { platform: 'ios', appVersion: '0.1.0', route: '/journal', errorName: 'SIGABRT', message: 'boom', at: startAt });
    await recordClientError(t.db, { platform: 'android', appVersion: '1.0.0', route: '/settings', errorName: 'NPE', message: 'null', at: startAt });

    const iosHealth = (await (await t.call('/api/admin/health?days=7&platform=ios', {}, ann.cookie)).json()) as AdminHealthResponse;
    expect(iosHealth.platform).toBe('ios');
    expect(iosHealth.analytics.pageViews).toBe(3);
    expect(iosHealth.analytics.featureActions).toBe(0);
    // byPlatform stays unfiltered so the owner can see all platforms at a glance.
    expect(iosHealth.analytics.byPlatform).toEqual([
      { platform: 'ios', count: 3 },
      { platform: 'android', count: 2 },
    ]);
    expect(iosHealth.clientErrors.total24h).toBe(1);
    expect(iosHealth.clientErrors.recent).toHaveLength(1);
    expect(iosHealth.clientErrors.recent[0].platform).toBe('ios');
    expect(iosHealth.alerts.thresholds).toEqual({ serverErrors24h: 10, clientErrors24h: 10 });

    // Non-owner cannot trigger test alerts.
    const denied = await t.call('/api/admin/alerts/test', { method: 'POST', body: '{}' }, ben.cookie);
    expect(denied.status).toBe(403);

    // Owner triggers test alert -> delivered into Reports space.
    const sent = await t.call('/api/admin/alerts/test', { method: 'POST', body: '{}' }, ann.cookie);
    expect(sent.status).toBe(200);
    expect(await sent.json()).toEqual({ ok: true, delivered: true });
    const testCards = (
      await t.db.prepare(`SELECT id, payload FROM cards WHERE vault_id = ? AND id LIKE 'alert-test-%'`).bind(reportsSpaceId(ann.user.id)).all<{ id: string; payload: string }>()
    ).results;
    expect(testCards).toHaveLength(1);
    expect(testCards[0].payload).toContain('Test alert: Proactive monitoring alerts are active');
  });

  it('scrubs apostrophe-inverted quotes, unclosed quotes, encoded emails, tokens, hidden routes, and enforces telemetry payload & rate limits', async () => {
    // Route normalization collapses /vaults/hidden and token paths.
    expect(normalizeTelemetryRoute('/vaults/hidden')).toBe('/vaults');
    expect(normalizeTelemetryRoute('/join-folder/secretToken123')).toBe('/join-folder/:token');
    expect(normalizeTelemetryRoute('/invite-links/secretToken123')).toBe('/invite-links/:token');
    expect(normalizeTelemetryRoute('/folder-invites/secretToken123')).toBe('/folder-invites/:token');
    expect(normalizeTelemetryRoute('/public/calls/secretToken123')).toBe('/public/calls/:token');
    expect(normalizeTelemetryRoute('/public/calendar/secretToken123')).toBe('/public/calendar/:token');

    // Error name sanitizer rejects prose & control chars (takes first line only).
    expect(scrubErrorName('TypeError')).toBe('TypeError');
    expect(scrubErrorName('  Weird "Secret"\nName  ')).toBe('WeirdSecret');
    expect(scrubErrorName('!!!')).toBe('Error');

    // Apostrophe quote inversion + unclosed quote + %40 + Bearer/JWT/OAuth KV + non-HTTP URLs + /Users/ + #fragment.
    const msg1 = scrubClientErrorMessage(`Couldn't decrypt "Top Secret Diary" for alice%40secret.com (550e8400-e29b-41d4-a716-446655440000)`);
    expect(msg1).not.toContain('Top Secret Diary');
    expect(msg1).not.toContain('alice');
    expect(msg1).toContain("Couldn't");
    // Text after a closed quote must survive (unclosed-quote scrubber must not swallow the rest of the line).
    expect(msg1).toContain('for ...@...');
    expect(msg1).toContain('(:id)');

    const msg2 = scrubClientErrorMessage(`Failed reading "Unclosed secret note title`);
    expect(msg2).not.toContain('Unclosed secret');
    const msg2Single = scrubClientErrorMessage(`Failed reading 'Unclosed single secret`);
    expect(msg2Single).not.toContain('Unclosed single');

    const msg3 = scrubClientErrorMessage(
      `Bearer eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.sig access_token=ghp_123456 wss://sync.test/ws?t=1 file:///Users/alice/secret.txt /s/tok123#frag`,
    );
    expect(msg3).not.toContain('eyJhbGci');
    expect(msg3).not.toContain('ghp_123456');
    expect(msg3).not.toContain('sync.test');
    expect(msg3).not.toContain('alice');
    expect(msg3).not.toContain('tok123');
    expect(msg3).not.toContain('frag');

    // Server payload size & type validation + rate limiting.
    const startAt = Date.UTC(2026, 11, 14, 12, 0, 0);
    const t = setup({ owner: 'ann@example.com', startAt });
    const ann = await t.signIn('ann');

    const badShape = await t.call('/api/telemetry/events', { method: 'POST', body: '[]' }, ann.cookie);
    expect(badShape.status).toBe(400);

    const hugeErr = await t.call(
      '/api/telemetry/errors',
      { method: 'POST', body: JSON.stringify({ platform: 'web', route: '/journal', errorName: 'E', message: 'x'.repeat(5000) }) },
      ann.cookie,
    );
    expect(hugeErr.status).toBe(413);

    // Rate limit on /api/telemetry/errors (30/min per user).
    let limited = 0;
    for (let i = 0; i < 32; i++) {
      const r = await t.call(
        '/api/telemetry/errors',
        { method: 'POST', body: JSON.stringify({ platform: 'web', route: '/journal', errorName: 'E', message: `err ${i}` }) },
        ann.cookie,
      );
      if (r.status === 429) limited++;
    }
    expect(limited).toBeGreaterThan(0);
  });
});
