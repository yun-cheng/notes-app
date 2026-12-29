import { useCallback, useEffect, useState } from 'react';
import { Link } from 'react-router';
import {
  DEVELOPER_FLAG_MODES,
  FEATURE_META,
  type DeveloperFlagMode,
  type FeatureKey,
  type ServerFeatureFlags,
} from '../../domain/features';
import { refreshFeatures } from '../../state/features';
import { SyncHttpError } from '../../sync/engine';
import { fetchAdminFeatures, fetchAdminHealth, sendAdminTestAlert, updateAdminFeatureFlag } from '../../sync/http';
import type { AdminHealthResponse } from '../../sync/protocol';
import { Page, Section } from '../components';
import { PausedVersionsSection } from './PausedVersionsSection';

const WINDOWS = [7, 14, 30] as const;
const PLATFORMS = ['all', 'web', 'pwa', 'android', 'ios', 'macos'] as const;
type PlatformFilter = (typeof PLATFORMS)[number];

function formatBytes(bytes: number): string {
  if (bytes <= 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let n = bytes;
  let u = 0;
  while (n >= 1024 && u < units.length - 1) {
    n /= 1024;
    u++;
  }
  return `${n >= 10 || u === 0 ? Math.round(n) : n.toFixed(1)} ${units[u]}`;
}

function formatAgo(ts: number, now: number): string {
  const diff = Math.max(0, Math.floor((now - ts) / 1000));
  if (diff < 60) return `${diff}s ago`;
  if (diff < 3600) return `${Math.floor(diff / 60)}m ago`;
  if (diff < 86400) return `${Math.floor(diff / 3600)}h ago`;
  return `${Math.floor(diff / 86400)}d ago`;
}

function formatErrorRate(errors: number, calls: number): string {
  if (calls <= 0) return '0%';
  const pct = (errors / calls) * 100;
  return pct === 0 ? '0%' : pct < 1 ? `${pct.toFixed(1)}%` : `${Math.round(pct)}%`;
}

/**
 * Owner-only health, usage, MCP telemetry, and server error dashboard (`/admin`).
 * Displays metadata-only aggregates — never note text, queries, or user PII.
 */
export function AdminHealthPage() {
  const [days, setDays] = useState<(typeof WINDOWS)[number]>(7);
  const [platform, setPlatform] = useState<PlatformFilter>('all');
  const [data, setData] = useState<AdminHealthResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [forbidden, setForbidden] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [testingAlert, setTestingAlert] = useState(false);
  const [alertFeedback, setAlertFeedback] = useState<string | null>(null);
  const [devFlags, setDevFlags] = useState<ServerFeatureFlags | null>(null);
  const [savingFlag, setSavingFlag] = useState<FeatureKey | null>(null);

  const load = useCallback(async (windowDays: number, selectedPlatform: PlatformFilter) => {
    setLoading(true);
    setError(null);
    setForbidden(false);
    try {
      const [next, flagRes] = await Promise.all([
        fetchAdminHealth(windowDays, selectedPlatform === 'all' ? null : selectedPlatform),
        fetchAdminFeatures().catch(() => null),
      ]);
      setData(next);
      if (flagRes) setDevFlags(flagRes.flags);
    } catch (err) {
      if (err instanceof SyncHttpError && err.status === 403) {
        setForbidden(true);
        setData(null);
      } else {
        setError(err instanceof Error ? err.message : 'Could not load health data');
      }
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load(days, platform);
  }, [days, platform, load]);

  const handleTestAlert = async () => {
    setTestingAlert(true);
    setAlertFeedback(null);
    try {
      const res = await sendAdminTestAlert();
      setAlertFeedback(res.delivered ? 'Test alert sent to your Reports space.' : 'Could not deliver alert (Reports space unavailable or encrypted).');
    } catch (err) {
      setAlertFeedback(err instanceof Error ? err.message : 'Could not send test alert.');
    } finally {
      setTestingAlert(false);
    }
  };

  const handleFlagMode = async (key: FeatureKey, mode: DeveloperFlagMode) => {
    setSavingFlag(key);
    try {
      const res = await updateAdminFeatureFlag(key, mode);
      setDevFlags(res.flags);
      await refreshFeatures();
    } catch {
      // Leave previous state if request failed.
    } finally {
      setSavingFlag(null);
    }
  };

  const controls = !forbidden ? (
    <div className="admin-controls">
      <div className="admin-window" role="group" aria-label="Platform filter">
        {PLATFORMS.map((p) => (
          <button
            key={p}
            type="button"
            className={`admin-window__btn${platform === p ? ' is-active' : ''}`}
            aria-pressed={platform === p}
            onClick={() => setPlatform(p)}
          >
            {p === 'all' ? 'All' : p}
          </button>
        ))}
      </div>
      <div className="admin-window" role="group" aria-label="Time window">
        {WINDOWS.map((w) => (
          <button
            key={w}
            type="button"
            className={`admin-window__btn${days === w ? ' is-active' : ''}`}
            aria-pressed={days === w}
            onClick={() => setDays(w)}
          >
            {w}d
          </button>
        ))}
      </div>
      <button type="button" className="btn" disabled={loading} onClick={() => void load(days, platform)}>
        {loading ? 'Refreshing…' : 'Refresh'}
      </button>
    </div>
  ) : null;

  return (
    <Page title="Monitoring & health" up="/settings" actions={controls} viewOnly={false}>
      {forbidden ? (
        <Section title="Owner access required">
          <p className="muted">This page is only available to accounts listed in the server’s OWNER_EMAILS configuration.</p>
        </Section>
      ) : error && !data ? (
        <Section title="Could not load monitoring data">
          <p className="muted">{error}</p>
          <button type="button" className="btn" onClick={() => void load(days, platform)}>
            Try again
          </button>
        </Section>
      ) : !data ? (
        <p className="muted">Loading health summary…</p>
      ) : (
        <div className="admin-page">
          <p className="muted admin-note">
            Metadata-only aggregates — zero note contents, queries, or personal data.
            {data.platform ? ` Filtered to ${data.platform} for analytics & client crashes.` : ''}
            {data.external.posthogUrl && (
              <>
                {' · '}
                <a href={data.external.posthogUrl} target="_blank" rel="noreferrer">
                  Open PostHog
                </a>
              </>
            )}
            {data.external.sentryUrl && (
              <>
                {' · '}
                <a href={data.external.sentryUrl} target="_blank" rel="noreferrer">
                  Open Sentry
                </a>
              </>
            )}
          </p>

          <div className="admin-grid">
            <div className="admin-stat">
              <div className="admin-stat__label">Active users (DAU / WAU / MAU)</div>
              <div className="admin-stat__value">
                {data.users.dau} / {data.users.wau} / {data.users.mau}
              </div>
              <div className="admin-stat__sub">
                {data.users.total} total · +{data.users.new7d} (7d) · {data.users.activeSessions} sessions
              </div>
            </div>

            <div className="admin-stat">
              <div className="admin-stat__label">Spaces & entries</div>
              <div className="admin-stat__value">{data.content.activeCards.toLocaleString()}</div>
              <div className="admin-stat__sub">
                {data.content.vaults} spaces ({data.content.sharedVaults} shared, {data.content.encryptedVaults} E2EE, {data.content.pinLockedVaults} PIN)
              </div>
            </div>

            <div className="admin-stat">
              <div className="admin-stat__label">MCP calls ({data.days}d)</div>
              <div className="admin-stat__value">{data.mcp.totalCalls.toLocaleString()}</div>
              <div className="admin-stat__sub">
                {formatErrorRate(data.mcp.totalErrors, data.mcp.totalCalls)} errors · {data.mcp.avgMs} ms avg · {data.mcp.maxMs} ms max
              </div>
            </div>

            <div className="admin-stat">
              <div className="admin-stat__label">Page views &amp; actions ({data.days}d)</div>
              <div className="admin-stat__value">{data.analytics.pageViews.toLocaleString()}</div>
              <div className="admin-stat__sub">
                {data.analytics.featureActions.toLocaleString()} feature actions
                {data.analytics.byPlatform.length > 0 && ` · ${data.analytics.byPlatform.map((p) => `${p.platform}: ${p.count}`).join(', ')}`}
              </div>
            </div>

            <div className={`admin-stat${data.errors.total24h + data.clientErrors.total24h > 0 ? ' admin-stat--alert' : ''}`}>
              <div className="admin-stat__label">Errors (server / client)</div>
              <div className="admin-stat__value">
                {data.errors.total24h} / {data.clientErrors.total24h} <span className="admin-stat__unit">24h</span>
              </div>
              <div className="admin-stat__sub">
                {data.errors.totalWindow} server · {data.clientErrors.totalWindow} client ({data.days}d) ·{' '}
                <Link to="/feedback">{data.content.openReports} open reports</Link>
              </div>
            </div>
          </div>

          <Section title={`Daily active users (last ${data.days} days)`}>
            {data.users.dailyActive.every((d) => d.dau === 0) ? (
              <p className="muted">No daily active user history recorded yet for the last {data.days} days.</p>
            ) : (
              <div className="admin-bars" role="img" aria-label={`Daily active users over the last ${data.days} days`}>
                {(() => {
                  const max = Math.max(1, ...data.users.dailyActive.map((d) => d.dau));
                  return data.users.dailyActive.map((d) => {
                    const pct = Math.max(d.dau > 0 ? 8 : 0, Math.round((d.dau / max) * 100));
                    return (
                      <div key={d.day} className="admin-bars__col" title={`${d.day}: ${d.dau} active users`}>
                        <div className="admin-bars__track">
                          <div className="admin-bars__fill" style={{ height: `${pct}%` }} />
                        </div>
                        {data.days <= 14 && <span className="admin-bars__day">{d.day.slice(5)}</span>}
                      </div>
                    );
                  });
                })()}
              </div>
            )}
          </Section>

          <Section title={`Product analytics (last ${data.days} days)`}>
            {data.analytics.pageViews === 0 && data.analytics.featureActions === 0 ? (
              <p className="muted">No anonymous page views or feature actions recorded in the last {data.days} days.</p>
            ) : (
              <>
                <div className="admin-bars" role="img" aria-label={`Daily page views and feature actions over the last ${data.days} days`}>
                  {(() => {
                    const max = Math.max(1, ...data.analytics.daily.map((d) => d.pageViews + d.actions));
                    return data.analytics.daily.map((d) => {
                      const total = d.pageViews + d.actions;
                      const pct = Math.max(total > 0 ? 6 : 0, Math.round((total / max) * 100));
                      return (
                        <div key={d.day} className="admin-bars__col" title={`${d.day}: ${d.pageViews} views, ${d.actions} actions`}>
                          <div className="admin-bars__track">
                            <div className="admin-bars__fill" style={{ height: `${pct}%` }} />
                          </div>
                          {data.days <= 14 && <span className="admin-bars__day">{d.day.slice(5)}</span>}
                        </div>
                      );
                    });
                  })()}
                </div>

                <div className="admin-split">
                  <div>
                    <h3 className="admin-subhead">Top pages</h3>
                    {data.analytics.topPages.length === 0 ? (
                      <p className="muted">No page views yet.</p>
                    ) : (
                      <div className="admin-table-wrap">
                        <table className="admin-table">
                          <thead>
                            <tr>
                              <th>Route</th>
                              <th>Views</th>
                            </tr>
                          </thead>
                          <tbody>
                            {data.analytics.topPages.map((row) => (
                              <tr key={row.route}>
                                <td>
                                  <code>{row.route}</code>
                                </td>
                                <td>{row.views.toLocaleString()}</td>
                              </tr>
                            ))}
                          </tbody>
                        </table>
                      </div>
                    )}
                  </div>

                  <div>
                    <h3 className="admin-subhead">Feature usage</h3>
                    {data.analytics.topFeatures.length === 0 ? (
                      <p className="muted">No feature actions yet.</p>
                    ) : (
                      <div className="admin-table-wrap">
                        <table className="admin-table">
                          <thead>
                            <tr>
                              <th>Event</th>
                              <th>Count</th>
                            </tr>
                          </thead>
                          <tbody>
                            {data.analytics.topFeatures.map((row) => (
                              <tr key={row.event}>
                                <td>
                                  <code>{row.event}</code>
                                </td>
                                <td>{row.count.toLocaleString()}</td>
                              </tr>
                            ))}
                          </tbody>
                        </table>
                      </div>
                    )}
                  </div>
                </div>
              </>
            )}
          </Section>

          <Section title={`Translation & AI usage (last ${data.days} days)`}>
            <div className="admin-kpis">
              <div className="admin-kpi">
                <div className="admin-kpi__label">Today’s AI calls</div>
                <div className="admin-kpi__value">{data.translations.todayCalls.toLocaleString()}</div>
                <div className="admin-kpi__sub">
                  {data.translations.todayUsers} user{data.translations.todayUsers === 1 ? '' : 's'}
                  {data.translations.cappedUsersToday > 0 ? ` · ${data.translations.cappedUsersToday} hit limit` : ''}
                </div>
              </div>
              <div className="admin-kpi">
                <div className="admin-kpi__label">{data.days}d AI calls</div>
                <div className="admin-kpi__value">{data.translations.windowCalls.toLocaleString()}</div>
                <div className="admin-kpi__sub">
                  {data.translations.windowUsers} user{data.translations.windowUsers === 1 ? '' : 's'} · cap {data.translations.dailyLimit}/day
                </div>
              </div>
              <div className="admin-kpi">
                <div className="admin-kpi__label">Cached in D1</div>
                <div className="admin-kpi__value">{data.translations.storedEntries.toLocaleString()}</div>
                <div className="admin-kpi__sub">
                  <code>{data.translations.model}</code>
                </div>
              </div>
            </div>
            {data.translations.windowCalls === 0 && data.translations.storedEntries === 0 ? (
              <p className="muted">No server translations recorded in the last {data.days} days.</p>
            ) : (
              <>
                {data.translations.windowCalls > 0 && (
                  <div className="admin-bars" role="img" aria-label={`Daily AI translation calls over the last ${data.days} days`}>
                    {(() => {
                      const max = Math.max(1, ...data.translations.daily.map((d) => d.calls));
                      return data.translations.daily.map((d) => {
                        const pct = Math.max(d.calls > 0 ? 6 : 0, Math.round((d.calls / max) * 100));
                        return (
                          <div key={d.day} className="admin-bars__col" title={`${d.day}: ${d.calls} calls (${d.users} users)`}>
                            <div className="admin-bars__track">
                              <div className="admin-bars__fill" style={{ height: `${pct}%` }} />
                            </div>
                            {data.days <= 14 && <span className="admin-bars__day">{d.day.slice(5)}</span>}
                          </div>
                        );
                      });
                    })()}
                  </div>
                )}
                {data.translations.byTargetLang.length > 0 && (
                  <div className="admin-table-wrap">
                    <table className="admin-table">
                      <thead>
                        <tr>
                          <th>Target language</th>
                          <th>Cached translations</th>
                        </tr>
                      </thead>
                      <tbody>
                        {data.translations.byTargetLang.map((row) => (
                          <tr key={row.lang}>
                            <td>
                              <code>{row.lang}</code>
                            </td>
                            <td>{row.count.toLocaleString()}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                )}
              </>
            )}
          </Section>

          <Section title={`MCP activity (last ${data.days} days)`}>
            {data.mcp.totalCalls === 0 ? (
              <p className="muted">No MCP calls recorded in the last {data.days} days.</p>
            ) : (
              <>
                <div className="admin-bars" role="img" aria-label={`Daily MCP calls over the last ${data.days} days`}>
                  {(() => {
                    const max = Math.max(1, ...data.mcp.daily.map((d) => d.calls));
                    return data.mcp.daily.map((d) => {
                      const pct = Math.max(d.calls > 0 ? 6 : 0, Math.round((d.calls / max) * 100));
                      return (
                        <div key={d.day} className="admin-bars__col" title={`${d.day}: ${d.calls} calls, ${d.errors} errors`}>
                          <div className="admin-bars__track">
                            <div
                              className={`admin-bars__fill${d.errors > 0 ? ' is-warn' : ''}`}
                              style={{ height: `${pct}%` }}
                            />
                          </div>
                          {data.days <= 14 && <span className="admin-bars__day">{d.day.slice(5)}</span>}
                        </div>
                      );
                    });
                  })()}
                </div>

                <div className="admin-split">
                  <div>
                    <h3 className="admin-subhead">Top operations</h3>
                    <div className="admin-table-wrap">
                      <table className="admin-table">
                        <thead>
                          <tr>
                            <th>Operation</th>
                            <th>Calls</th>
                            <th>Errors</th>
                            <th>Avg</th>
                            <th>Max</th>
                          </tr>
                        </thead>
                        <tbody>
                          {data.mcp.byTool.map((row) => (
                            <tr key={`${row.scope}:${row.operation}`}>
                              <td>
                                <code>{row.operation}</code>
                                {row.scope !== 'notes' && <span className="admin-badge">{row.scope}</span>}
                              </td>
                              <td>{row.calls}</td>
                              <td className={row.errors > 0 ? 'admin-num--alert' : ''}>{row.errors}</td>
                              <td>{row.avgMs} ms</td>
                              <td>{row.maxMs} ms</td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  </div>

                  <div>
                    <h3 className="admin-subhead">AI clients</h3>
                    <div className="admin-table-wrap">
                      <table className="admin-table">
                        <thead>
                          <tr>
                            <th>Client</th>
                            <th>Calls</th>
                            <th>Errors</th>
                            <th>Avg</th>
                          </tr>
                        </thead>
                        <tbody>
                          {data.mcp.byClient.map((row) => (
                            <tr key={row.client}>
                              <td>{row.client}</td>
                              <td>{row.calls}</td>
                              <td className={row.errors > 0 ? 'admin-num--alert' : ''}>{row.errors}</td>
                              <td>{row.avgMs} ms</td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  </div>
                </div>
              </>
            )}
          </Section>

          <Section title={`Server errors (last ${data.days} days)`}>
            {data.errors.recent.length === 0 ? (
              <p className="admin-ok">No 5xx or uncaught Worker errors recorded in the last {data.days} days.</p>
            ) : (
              <div className="admin-table-wrap">
                <table className="admin-table">
                  <thead>
                    <tr>
                      <th>Route</th>
                      <th>Status</th>
                      <th>Error</th>
                      <th>Count</th>
                      <th>Last seen</th>
                    </tr>
                  </thead>
                  <tbody>
                    {data.errors.recent.map((row) => (
                      <tr key={`${row.day}:${row.method}:${row.route}:${row.status}:${row.errorName}`}>
                        <td>
                          <span className="admin-method">{row.method}</span> <code>{row.route}</code>
                        </td>
                        <td className="admin-num--alert">{row.status}</td>
                        <td>
                          <code>{row.errorName}</code>
                        </td>
                        <td>{row.count}</td>
                        <td className="muted">{formatAgo(row.lastAt, data.generatedAt)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </Section>

          <Section title={`Frontend crashes & errors (last ${data.days} days)`}>
            {data.clientErrors.byPlatform.length > 0 && (
              <p className="muted admin-note" style={{ marginBottom: 10 }}>
                By platform: {data.clientErrors.byPlatform.map((p) => `${p.platform}: ${p.count}`).join(' · ')}
              </p>
            )}
            {data.clientErrors.recent.length === 0 ? (
              <p className="admin-ok">No frontend crashes or uncaught exceptions recorded in the last {data.days} days.</p>
            ) : (
              <div className="admin-table-wrap">
                <table className="admin-table">
                  <thead>
                    <tr>
                      <th>Platform &amp; version</th>
                      <th>Route</th>
                      <th>Error</th>
                      <th>Message</th>
                      <th>Count</th>
                      <th>Last seen</th>
                    </tr>
                  </thead>
                  <tbody>
                    {data.clientErrors.recent.map((row) => (
                      <tr key={`${row.day}:${row.platform}:${row.appVersion}:${row.route}:${row.errorName}:${row.messageKey}`}>
                        <td>
                          <span className="admin-badge">{row.platform}</span>
                          {row.appVersion && <span className="admin-badge">{row.appVersion}</span>}
                        </td>
                        <td>
                          <code>{row.route}</code>
                        </td>
                        <td className="admin-num--alert">
                          <code>{row.errorName}</code>
                        </td>
                        <td>{row.messageKey}</td>
                        <td>{row.count}</td>
                        <td className="muted">{formatAgo(row.lastAt, data.generatedAt)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </Section>

          <Section title={`Slow API endpoints (>= 1s, last ${data.days} days)`}>
            {data.slowRequests.routes.length === 0 ? (
              <p className="admin-ok">No slow non-SSE API requests recorded in the last {data.days} days.</p>
            ) : (
              <div className="admin-table-wrap">
                <table className="admin-table">
                  <thead>
                    <tr>
                      <th>Route</th>
                      <th>Count</th>
                      <th>Avg</th>
                      <th>Max</th>
                      <th>Last seen</th>
                    </tr>
                  </thead>
                  <tbody>
                    {data.slowRequests.routes.map((row) => (
                      <tr key={`${row.method}:${row.route}`}>
                        <td>
                          <span className="admin-method">{row.method}</span> <code>{row.route}</code>
                        </td>
                        <td>{row.count}</td>
                        <td>{row.avgMs} ms</td>
                        <td className="admin-num--alert">{row.maxMs} ms</td>
                        <td className="muted">{formatAgo(row.lastAt, data.generatedAt)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </Section>

          <Section title="Background jobs & queues">
            <div className="admin-kv" style={{ marginBottom: 12 }}>
              <div className="admin-kv__item">
                <span className="muted">Pending Drive deletions</span>
                <strong>{data.crons.queues.driveDeletions}</strong>
              </div>
              <div className="admin-kv__item">
                <span className="muted">Reports awaiting sync</span>
                <strong>{data.crons.queues.pendingReports}</strong>
              </div>
              <div className="admin-kv__item">
                <span className="muted">In-flight large uploads</span>
                <strong>{data.crons.queues.activeUploads}</strong>
              </div>
            </div>
            {data.crons.jobs.length === 0 ? (
              <p className="muted">No scheduled cron runs recorded yet.</p>
            ) : (
              <div className="admin-table-wrap">
                <table className="admin-table">
                  <thead>
                    <tr>
                      <th>Job</th>
                      <th>Status</th>
                      <th>Duration</th>
                      <th>Runs / Fails</th>
                      <th>Last run</th>
                    </tr>
                  </thead>
                  <tbody>
                    {data.crons.jobs.map((job) => (
                      <tr key={job.job}>
                        <td>
                          <code>{job.job}</code>
                        </td>
                        <td className={job.lastStatus === 'ok' ? 'admin-ok' : 'admin-num--alert'}>
                          {job.lastStatus}
                          {job.lastError ? ` (${job.lastError})` : ''}
                        </td>
                        <td>{job.lastMs} ms</td>
                        <td>
                          {job.runCount} / <span className={job.failCount > 0 ? 'admin-num--alert' : ''}>{job.failCount}</span>
                        </td>
                        <td className="muted">{formatAgo(job.lastRunAt, data.generatedAt)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </Section>

          <Section title="Proactive alerts (Reports space)">
            <div className="admin-kv" style={{ marginBottom: 12 }}>
              <div className="admin-kv__item">
                <span className="muted">Server 5xx threshold</span>
                <strong>≥ {data.alerts.thresholds.serverErrors24h} / 24h</strong>
              </div>
              <div className="admin-kv__item">
                <span className="muted">Client crash threshold</span>
                <strong>≥ {data.alerts.thresholds.clientErrors24h} / 24h</strong>
              </div>
              <div className="admin-kv__item">
                <span className="muted">Alert cooldown</span>
                <strong>{data.alerts.cooldownHours}h</strong>
              </div>
            </div>
            <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap', marginBottom: 12 }}>
              <button type="button" className="btn" disabled={testingAlert} onClick={() => void handleTestAlert()}>
                {testingAlert ? 'Sending test alert…' : 'Send test alert'}
              </button>
              {alertFeedback && <span className="muted">{alertFeedback}</span>}
            </div>
            {data.alerts.sent.length === 0 ? (
              <p className="admin-ok">No alert spikes currently in cooldown.</p>
            ) : (
              <div className="admin-table-wrap">
                <table className="admin-table">
                  <thead>
                    <tr>
                      <th>Alert</th>
                      <th>Count at alert</th>
                      <th>Last sent</th>
                      <th>Status</th>
                    </tr>
                  </thead>
                  <tbody>
                    {data.alerts.sent.map((row) => {
                      const cooling = data.generatedAt - row.lastSentAt < data.alerts.cooldownHours * 3_600_000;
                      return (
                        <tr key={row.alertKey}>
                          <td>
                            <code>{row.alertKey}</code>
                          </td>
                          <td>{row.lastCount}</td>
                          <td className="muted">{formatAgo(row.lastSentAt, data.generatedAt)}</td>
                          <td className={cooling ? 'admin-num--alert' : 'admin-ok'}>{cooling ? 'Cooling down' : 'Ready'}</td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            )}
          </Section>

          <Section title="Developer feature flags">
            <p className="muted admin-note" style={{ marginBottom: 12 }}>
              Live rollout &amp; kill switches (no redeploy needed). <strong>On</strong> = available to all users; <strong>Owner</strong> = visible
              only to owner accounts for testing; <strong>Off</strong> = hidden globally.
            </p>
            {devFlags ? (
              <div className="admin-table-wrap">
                <table className="admin-table">
                  <thead>
                    <tr>
                      <th>Feature</th>
                      <th>Scope</th>
                      <th>Mode</th>
                    </tr>
                  </thead>
                  <tbody>
                    {FEATURE_META.map((meta) => {
                      const mode = devFlags[meta.key];
                      return (
                        <tr key={meta.key}>
                          <td>
                            <div>
                              <strong>{meta.title}</strong> <code>{meta.key}</code>
                            </div>
                            <div className="muted" style={{ fontSize: 12 }}>
                              {meta.description}
                            </div>
                          </td>
                          <td>
                            <span className="admin-badge">{meta.userToggleable ? 'User + Dev' : 'Dev only'}</span>
                          </td>
                          <td>
                            <div className="admin-window" role="group" aria-label={`Flag mode for ${meta.title}`}>
                              {DEVELOPER_FLAG_MODES.map((m) => (
                                <button
                                  key={m}
                                  type="button"
                                  className={`admin-window__btn${mode === m ? ' is-active' : ''}`}
                                  aria-pressed={mode === m}
                                  disabled={savingFlag === meta.key}
                                  onClick={() => void handleFlagMode(meta.key, m)}
                                >
                                  {m === 'owner' ? 'Owner' : m === 'on' ? 'On' : 'Off'}
                                </button>
                              ))}
                            </div>
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            ) : (
              <p className="muted">Loading developer feature flags…</p>
            )}
          </Section>

          <PausedVersionsSection />

          <Section title="Connected integrations & storage">
            <div className="admin-kv">
              <div className="admin-kv__item">
                <span className="muted">Google Drive</span>
                <strong>{data.integrations.drive}</strong>
              </div>
              <div className="admin-kv__item">
                <span className="muted">Notion</span>
                <strong>{data.integrations.notion}</strong>
              </div>
              <div className="admin-kv__item">
                <span className="muted">Google Photos</span>
                <strong>{data.integrations.googlePhotos}</strong>
              </div>
              <div className="admin-kv__item">
                <span className="muted">Telegram users</span>
                <strong>{data.integrations.telegramUsers}</strong>
              </div>
              <div className="admin-kv__item">
                <span className="muted">Active AI apps</span>
                <strong>{data.integrations.aiApps}</strong>
              </div>
              <div className="admin-kv__item">
                <span className="muted">Attachments</span>
                <strong>
                  {data.content.attachments.toLocaleString()} ({formatBytes(data.content.attachmentBytes)})
                </strong>
              </div>
            </div>
          </Section>
        </div>
      )}
    </Page>
  );
}
