import { useEffect, useMemo, useRef, useState } from 'react';
import { askedScope } from '../../domain/aiScope';
import { formatMoment } from '../../domain/dates';
import { count as plural } from '../../domain/plural';
import { aiSessionState } from '../../domain/privacyTiers';
import type { AiAccess, Vault } from '../../domain/types';
import { Link, useLocation } from 'react-router';
import { useAccount } from '../../auth/AuthContext';
import { useCards } from '../../state/CardsContext';
import { trackEvent } from '../../state/telemetry';
import { SyncAuthExpired, SyncOffline } from '../../sync/engine';
import { answerOAuth, disconnectAiApp, fetchAiActivity, fetchAiApps, fetchOAuthClient, updateAiSettingsAllowed } from '../../sync/http';
import { AI_DEFAULT_ACCESS_KEY } from '../../storage/vaultOps';
import type { ConnectedApp } from '../../sync/protocol';
import { AiActivityFeed } from '../AiActivityFeed';
import { Empty, Section } from '../components';
import { useToast } from '../Toast';
import { AI_ACCESS_LABEL, AiAccessField } from '../AiAccessField';
import { ActiveAiSessions } from '../AiSession';
import { SettingToggle } from '../DisplaySection';
import { resolveLockedDisplay } from '../../domain/lockedDisplay';

export const mcpUrl = () => `${location.origin}/api/mcp`;

const BLOCKED_REDIRECT_SCHEMES = new Set(['javascript:', 'data:', 'vbscript:', 'blob:', 'file:']);

function isSafeRedirectTarget(urlStr: string): boolean {
  try {
    const parsed = new URL(urlStr);
    return !BLOCKED_REDIRECT_SCHEMES.has(parsed.protocol);
  } catch {
    return false;
  }
}

/** Formats the redirect destination so custom schemes (e.g. `myapp://claude.ai/cb`) cannot spoof an HTTPS host. */
function formatRedirectDisplay(redirectUri: string, fallbackHost: string): { label: string; nonHttps: boolean } {
  try {
    const parsed = new URL(redirectUri);
    if (parsed.protocol === 'https:') return { label: parsed.host || fallbackHost, nonHttps: false };
    return { label: parsed.host ? `${parsed.protocol}//${parsed.host}` : redirectUri, nonHttps: true };
  } catch {
    return { label: fallbackHost || redirectUri, nonHttps: true };
  }
}

const vaultSummary = (vaults: Vault[], locked: ReadonlySet<string>) => {
  const shown = vaults.slice(0, 5).map((v) => {
    const session = aiSessionState(v);
    const effective = session && v.ai_access === 'off' ? session.access : v.ai_access;
    const tag = session && v.ai_access === 'off' ? `${AI_ACCESS_LABEL[effective].toLowerCase()}, temporary` : AI_ACCESS_LABEL[effective].toLowerCase();
    return `${resolveLockedDisplay(v, locked.has(v.id)).name} (${tag}${v.role && v.role !== 'owner' ? ', shared' : ''})`;
  });
  return vaults.length > 5 ? `${shown.join(', ')} and ${vaults.length - 5} more` : shown.join(', ');
};

/**
 * The page an AI app sends the person to, to approve it once. Which vaults AI apps may reach is managed in the app
 * under Settings → Privacy and security → AI apps (default for open vaults, plus per-vault overrides).
 */
export function ConnectPage() {
  const search = useLocation().search;
  const query = new URLSearchParams(search);
  const { vaults, locked } = useCards();
  const { account, signOut } = useAccount();
  const [client, setClient] = useState<{ name: string; redirect_host: string } | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const busyRef = useRef(false);
  const isFramed = useMemo(() => {
    try {
      return window.self !== window.top;
    } catch {
      return true;
    }
  }, []);

  const params: Record<string, string> = {};
  for (const key of ['client_id', 'redirect_uri', 'state', 'code_challenge', 'code_challenge_method', 'resource', 'scope']) {
    const value = query.get(key);
    if (value !== null) params[key] = value;
  }
  const clientId = params.client_id ?? '';
  const redirectUri = params.redirect_uri ?? '';
  const valid = query.get('response_type') === 'code' && !!clientId && !!redirectUri;

  useEffect(() => {
    if (!valid || isFramed) return;
    let live = true;
    setClient(null);
    setProblem(null);
    fetchOAuthClient(clientId, redirectUri).then(
      (res) => {
        if (live) setClient(res);
      },
      (err: unknown) => {
        if (live) {
          setProblem(err instanceof SyncOffline ? 'Connect to the internet to continue.' : "This connection request isn't valid. Start again from the AI app.");
        }
      },
    );
    return () => {
      live = false;
    };
  }, [valid, isFramed, clientId, redirectUri]);

  const answer = async (approve: boolean) => {
    if (busyRef.current || isFramed) return;
    busyRef.current = true;
    setBusy(true);
    try {
      const nextUrl = await answerOAuth(params, approve);
      if (!isSafeRedirectTarget(nextUrl)) {
        throw new Error('Unsafe redirect URL');
      }
      if (approve) trackEvent('ai_app_connected');
      location.href = nextUrl;
    } catch (err) {
      busyRef.current = false;
      setBusy(false);
      setProblem(err instanceof SyncAuthExpired ? 'Your session ended. Sign in again, then start again from the AI app.' : "That didn't go through. Try again.");
    }
  };

  const reports = askedScope(params) === 'reports';
  const reachable = vaults.filter(
    (v) =>
      !v.encryption &&
      !v.withheld &&
      (v.ai_access !== 'off' || !!aiSessionState(v)) &&
      ((v.role ?? 'owner') === 'owner' || v.lock === 'none') &&
      !(v.hidden && locked.has(v.id)),
  );
  const redirectInfo = client ? formatRedirectDisplay(redirectUri, client.redirect_host) : null;
  const accountLabel = account.email ? `${account.name} (${account.email})` : account.name;

  return (
    <main className="connect">
      <div className="connect__card">
        {isFramed ? (
          <>
            <h1>Can't connect inside a frame</h1>
            <p>For your security, approving an AI app must happen in a top-level browser tab.</p>
            <Link className="btn" to="/today">
              Back to notes
            </Link>
          </>
        ) : !valid || problem ? (
          <>
            <h1>Can't connect</h1>
            <p>{problem ?? "This link is missing details. Start again from the AI app."}</p>
            {problem?.startsWith('Your session') && (
              <button type="button" className="btn" onClick={() => void signOut()}>
                Sign in again
              </button>
            )}
            <Link className="btn" to="/today">
              Back to notes
            </Link>
          </>
        ) : !client ? (
          <p className="prose-note">Checking the request…</p>
        ) : (
          <>
            <h1>Connect {client.name}?</h1>
            <p className="prose-note">
              {client.name} ({redirectInfo?.label ?? client.redirect_host}) wants to {reports ? `read the reports people send about this app, as ${accountLabel}` : `use the notes of ${accountLabel}`}.
            </p>
            {redirectInfo?.nonHttps && (
              <p className="connect__warn">
                This app uses a local or custom app address ({redirectInfo.label}) instead of an HTTPS website. Only allow if you started this connection from {client.name}.
              </p>
            )}

            <h2>What it can reach</h2>
            {reports ? (
              <ReportsReach name={client.name} />
            ) : reachable.length ? (
              <p className="prose-note">
                Currently open to AI: {vaultSummary(reachable, locked)}.
              </p>
            ) : (
              <p className="connect__warn">No space is open to AI yet, so {client.name} will see nothing until you turn it on.</p>
            )}
            {!reports && (
              <>
                <ul className="connect__caps">
                  <li>
                    <strong>Read</strong> notes, todos, stacks, tags, saved links, photo descriptions, and version history in open spaces.
                  </li>
                  <li>
                    <strong>Edit</strong> (in spaces set to Read and write): create or update entries, manage tags and stacks, pin items, comment, and move items to reversible Trash.
                  </li>
                  <li>
                    <strong>Never</strong> permanently delete anything, read end-to-end encrypted spaces, or change locks, sharing, or AI access.
                  </li>
                </ul>
                <p className="prose-note">
                  You can set a default for all open spaces or change individual spaces any time in{' '}
                  <Link to="/settings/ai">Settings, AI apps</Link>. Screen-Locked spaces default to off, and end-to-end encrypted spaces are never visible to AI. Every
                  change it makes is kept in history, marked as made by {client.name}, and can be undone.
                </p>
              </>
            )}

            <div className="button-row">
              <button type="button" className="btn btn--primary" disabled={busy} onClick={() => void answer(true)}>
                Allow
              </button>
              <button type="button" className="btn" disabled={busy} onClick={() => void answer(false)}>
                Cancel
              </button>
            </div>
          </>
        )}
      </div>
    </main>
  );
}

/** What a connection to the reports reaches, which is no notes at all. */
function ReportsReach({ name }: { name: string }) {
  return (
    <p className="prose-note">
      Only the problems and suggestions people send from the app, with their screenshots. {name} can change where each stands and answer the person in your name. It can't
      reach any notes. This works only for the account that runs the app.
    </p>
  );
}

function lastUsed(app: ConnectedApp, recentCount: number): string {
  const parts: string[] = [];
  if (app.scope === 'reports') parts.push('Reports only, no notes');
  parts.push(app.last_used_at ? `Last used ${formatMoment(app.last_used_at)}` : 'Not used yet');
  if (app.scope === 'notes' && recentCount > 0) parts.push(`${plural(recentCount, 'change')} in last 7 days`);
  return parts.join(' · ');
}

/** Settings: how to connect an AI app, default & per-vault AI access, and the apps already connected. */
export function AiAppsSection() {
  const { vaults, locked, repo, engine, accountId } = useCards();
  const toast = useToast();
  const [apps, setApps] = useState<ConnectedApp[] | null>(null);
  const [counts7d, setCounts7d] = useState<Record<string, number>>({});
  const [expandedAppId, setExpandedAppId] = useState<string | null>(null);
  const [defaultAccess, setDefaultAccess] = useState<AiAccess | null>(null);
  const [savingDefault, setSavingDefault] = useState(false);
  // Whether AI apps may change settings: off unless turned on, read from the server (null until it says).
  const [settingsAllowed, setSettingsAllowed] = useState<boolean | null>(null);
  const [savingSettings, setSavingSettings] = useState(false);
  const savingSettingsRef = useRef(false);
  const [disconnectingIds, setDisconnectingIds] = useState<Set<string>>(() => new Set());
  const disconnectingRef = useRef<Set<string>>(new Set());
  const [filter, setFilter] = useState('');
  const [filtering, setFiltering] = useState(false);
  const [offline, setOffline] = useState(false);
  const [loadRound, setLoadRound] = useState(0);

  useEffect(() => {
    let live = true;
    void repo.getMeta(AI_DEFAULT_ACCESS_KEY).then((stored) => {
      if (live && (stored === 'off' || stored === 'read' || stored === 'write')) {
        setDefaultAccess((cur) => cur ?? stored);
      }
    });
    fetchAiApps().then(
      (res) => {
        if (!live) return;
        setOffline(false);
        setApps(res.apps);
        setDefaultAccess(res.default_access);
        setSettingsAllowed(res.settings);
        void repo.setMeta(AI_DEFAULT_ACCESS_KEY, res.default_access);
      },
      () => {
        if (live) setOffline(true);
      },
    );
    // Load only lightweight 7-day counts on mount; each app's detailed activity loads when expanded.
    fetchAiActivity(undefined, 0).then(
      (res) => {
        if (live) setCounts7d(res.counts_7d);
      },
      () => undefined,
    );
    return () => {
      live = false;
    };
  }, [repo, loadRound]);

  useEffect(() => {
    if (!offline) return;
    const onOnline = () => setLoadRound((n) => n + 1);
    window.addEventListener('online', onOnline);
    return () => window.removeEventListener('online', onOnline);
  }, [offline]);

  const changeDefault = async (next: AiAccess) => {
    setSavingDefault(true);
    try {
      await repo.setAiDefaultLocal(accountId, next);
      setDefaultAccess(next);
      await engine.sync().catch(() => undefined);
      toast(
        engine.getStatus().state === 'offline'
          ? "Saved on this device — AI apps won't see this change until you're back online."
          : 'Default AI access updated',
      );
    } catch {
      toast("That change couldn't be saved.");
    } finally {
      setSavingDefault(false);
    }
  };

  const allowSettings = async (on: boolean) => {
    if (savingSettingsRef.current) return;
    savingSettingsRef.current = true;
    setSavingSettings(true);
    setSettingsAllowed(on);
    try {
      await updateAiSettingsAllowed(on);
      toast(on ? 'AI apps may change settings' : 'AI apps may no longer change settings');
    } catch {
      setSettingsAllowed(!on);
      toast('Connect to the internet to change this.');
    } finally {
      savingSettingsRef.current = false;
      setSavingSettings(false);
    }
  };

  const disconnect = async (app: ConnectedApp) => {
    if (disconnectingRef.current.has(app.id)) return;
    disconnectingRef.current.add(app.id);
    setDisconnectingIds(new Set(disconnectingRef.current));
    try {
      await disconnectAiApp(app.id);
      setApps((list) => list?.filter((a) => a.id !== app.id) ?? null);
      toast(`Disconnected ${app.name}`);
    } catch {
      toast("Couldn't disconnect. Check your connection and try again.");
    } finally {
      disconnectingRef.current.delete(app.id);
      setDisconnectingIds(new Set(disconnectingRef.current));
    }
  };

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(mcpUrl());
      toast('Copied');
    } catch {
      toast("Couldn't copy. Select the address and copy it yourself.");
    }
  };

  const ownedOpen = vaults.filter((v) => (v.role ?? 'owner') === 'owner' && v.lock === 'none');
  const ownedConfigurable = vaults.filter((v) => (v.role ?? 'owner') === 'owner' && !v.encryption && (v.lock === 'none' || !locked.has(v.id)));
  const shownDefault: AiAccess = defaultAccess ?? ownedOpen.find((v) => !v.ai_access_override)?.ai_access ?? 'write';
  const lockedPrivateCount = vaults.filter(
    (v) => (v.role ?? 'owner') === 'owner' && v.lock === 'pin' && !v.encryption && locked.has(v.id) && !v.hidden,
  ).length;
  const encryptedCount = vaults.filter((v) => !!v.encryption && !(v.hidden && locked.has(v.id))).length;
  const sharedOpen = vaults.filter((v) => v.role && v.role !== 'owner' && v.lock === 'none' && !v.withheld && v.ai_access !== 'off');
  const query = ownedConfigurable.length > 6 && filtering ? filter.trim().toLowerCase() : '';
  const shownVaults = query ? ownedConfigurable.filter((v) => v.name.toLowerCase().includes(query)) : ownedConfigurable;

  const vaultsById = useMemo(() => new Map(vaults.map((v) => [v.id, v])), [vaults]);

  return (
    <Section title="AI apps">
      <p className="prose-note">
        Claude and other AI apps can search, organize, and edit spaces you open to them (including reusable prompts like Daily briefing and Triage overdue, plus live read-only
        digests). Every edit is reversible in history, and AI apps can never permanently delete anything or see encrypted spaces. In Claude: Settings, Connectors, add this address:
      </p>
      <div className="code-row vault-gap">
        <code className="code-row__value" tabIndex={0}>
          {mcpUrl()}
        </code>
        <button type="button" className="btn" aria-label="Copy connector address" onClick={() => void copy()}>
          Copy address
        </button>
      </div>

      <div className="ai-field vault-gap">
        <label className="field-row">
          Default for open spaces
          <select
            value={shownDefault}
            disabled={savingDefault}
            aria-label="Default AI access for open spaces"
            onChange={(e) => void changeDefault(e.target.value as AiAccess)}
          >
            <option value="off">Off</option>
            <option value="read">Read</option>
            <option value="write">Read and write</option>
          </select>
        </label>
        <p className="prose-note">
          Applies to every unlocked space you own, including new ones, unless you choose otherwise below. Screen-Locked spaces default to off; end-to-end encrypted spaces are always off.
        </p>
      </div>

      {/* Off unless turned on (since 2026-12-05): what they may change, and what never, said where it's allowed. */}
      <div className="ai-field vault-gap">
        <div className="setting-toggles">
          <SettingToggle
            label="Let AI apps change settings"
            checked={!!settingsAllowed}
            disabled={settingsAllowed === null || savingSettings}
            onChange={(on) => void allowSettings(on)}
          />
        </div>
        <p className="prose-note">
          In spaces they may read and write: a space’s name, description, rules and archiving (where you’re its owner or an admin), your notifications for it, and
          pinning it; your sidebar folders; and your default for shared spaces’ notifications. Never AI access, PINs, encryption, hidden spaces or people. Each change is kept in
          your <Link to="/history?settings=1">settings history</Link>, marked with the app, and can be changed back there.
        </p>
      </div>

      <ActiveAiSessions vaults={vaults} locked={locked} />

      {ownedConfigurable.length > 0 && (
        <div className="ai-vaults vault-gap">
          {ownedConfigurable.length > 6 && (
            filtering ? (
              <div className="lock-panel__row ai-vaults__filter">
                <input
                  className="text-input"
                  value={filter}
                  placeholder="Filter spaces…"
                  aria-label="Filter spaces"
                  autoFocus
                  onChange={(e) => setFilter(e.target.value)}
                />
                <button
                  type="button"
                  className="btn btn--quiet"
                  onClick={() => {
                    setFilter('');
                    setFiltering(false);
                  }}
                >
                  Done
                </button>
              </div>
            ) : (
              <div className="setting-value-row ai-vaults__head">
                <span className="prose-note">Per-space access ({ownedConfigurable.length} spaces)</span>
                <button type="button" className="btn btn--quiet" onClick={() => setFiltering(true)}>
                  Filter
                </button>
              </div>
            )
          )}
          <div className="list">
            {shownVaults.map((v) => (
              <AiAccessField key={v.id} vault={v} defaultAccess={shownDefault} compact />
            ))}
          </div>
          {query && !shownVaults.length && <p className="prose-note">No space matches "{filter}".</p>}
        </div>
      )}

      {lockedPrivateCount > 0 && (
        <p className="prose-note vault-gap">
          {lockedPrivateCount} Screen-Locked {lockedPrivateCount === 1 ? 'space is locked' : 'spaces are locked'} — unlock {lockedPrivateCount === 1 ? 'it' : 'them'} first to change AI access (off by default).
        </p>
      )}
      {encryptedCount > 0 && (
        <p className="prose-note vault-gap">
          {plural(encryptedCount, 'encrypted space')} {encryptedCount === 1 ? 'is' : 'are'} always off.
        </p>
      )}
      {sharedOpen.length > 0 && (
        <p className="prose-note vault-gap">
          Shared spaces open to AI (read only): {sharedOpen.map((v) => v.name).join(', ')}.
        </p>
      )}

      {offline ? (
        <div className="vault-gap">
          <Empty>Connect to the internet to see connected apps.</Empty>
          <button type="button" className="btn btn--quiet" onClick={() => setLoadRound((n) => n + 1)}>
            Try again
          </button>
        </div>
      ) : apps === null ? null : apps.length ? (
        <div className="list vault-gap">
          {apps.map((app) => {
            const expanded = expandedAppId === app.id;
            return (
              <div className="ai-app-item" key={app.id}>
                <div className="row">
                  <span className="row__body">
                    <span className="row__title">{app.name}</span>
                    <span className="row__preview">{lastUsed(app, counts7d[app.name] ?? 0)}</span>
                  </span>
                  <span className="ai-app-item__actions">
                    {app.scope === 'notes' && (
                      <button
                        type="button"
                        className="btn"
                        aria-expanded={expanded}
                        onClick={() => setExpandedAppId((cur) => (cur === app.id ? null : app.id))}
                      >
                        {expanded ? 'Hide activity' : 'Activity'}
                      </button>
                    )}
                    <button
                      type="button"
                      className="btn"
                      disabled={disconnectingIds.has(app.id)}
                      onClick={() => void disconnect(app)}
                    >
                      Disconnect
                    </button>
                  </span>
                </div>
                {expanded && <AiActivityFeed appName={app.name} vaultsById={vaultsById} locked={locked} onCounts={setCounts7d} />}
              </div>
            );
          })}
        </div>
      ) : (
        <Empty>No AI app is connected.</Empty>
      )}
    </Section>
  );
}
