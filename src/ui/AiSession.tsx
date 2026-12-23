import { useEffect, useMemo, useReducer, useRef, useState } from 'react';
import {
  AI_ACCESS_LABEL,
  AI_SESSION_DURATIONS,
  AI_SESSION_EXTENSIONS,
  AI_SESSION_FAILED,
  AI_SESSION_OFFLINE,
  aiSessionAccessOptions,
  aiSessionListVaults,
  aiSessionState,
  canOpenAiSession,
  formatRemainingCountdown,
  startCountdown,
  watchAiSessions,
  type AiSession,
  type AiSessionMinutes,
  type TempAiAccess,
} from '../domain/privacyTiers';
import type { Vault } from '../domain/types';
import { useServices } from '../state/CardsContext';
import { SyncOffline } from '../sync/engine';
import { revokeAiSession, startAiSession } from '../sync/http';
import { Icon } from './Icon';
import { usePopover } from './usePopover';
import { useToast } from './Toast';

/** Fires `onWake` when a backgrounded tab returns or the device wakes from sleep so timers never stay stale. */
function useWakeRefresh(onWake: () => void) {
  useEffect(() => {
    const onVisible = () => {
      if (document.visibilityState === 'visible') onWake();
    };
    document.addEventListener('visibilitychange', onVisible);
    window.addEventListener('focus', onWake);
    window.addEventListener('pageshow', onWake);
    return () => {
      document.removeEventListener('visibilitychange', onVisible);
      window.removeEventListener('focus', onWake);
      window.removeEventListener('pageshow', onWake);
    };
  }, [onWake]);
}

/**
 * The timed AI sessions running or ending on `vaults` (keep the array's identity between renders). Redraws only when one
 * of them changes phase, with one timer at a time: never every second, and not at all once none is left.
 */
export function useAiSessions(vaults: readonly Vault[]): { vault: Vault; session: AiSession }[] {
  const [tick, redraw] = useReducer((n: number) => n + 1, 0);
  useWakeRefresh(redraw);
  useEffect(() => watchAiSessions(vaults, redraw), [vaults, redraw, tick]);
  const now = Date.now();
  return vaults.flatMap((vault) => {
    const session = aiSessionState(vault, now);
    return session ? [{ vault, session }] : [];
  });
}

/** The timed AI session running or ending on `vault`, or null. */
export function useAiSession(vault: Vault | null | undefined): AiSession | null {
  const one = useMemo(() => (vault ? [vault] : []), [vault]);
  return useAiSessions(one)[0]?.session ?? null;
}

/** The time left until `until`, as `4:32`: the only part redrawn each second, and only until then. */
export function AiCountdown({ until }: { until: number }) {
  const [tick, redraw] = useReducer((n: number) => n + 1, 0);
  useWakeRefresh(redraw);
  useEffect(() => startCountdown(until, redraw), [until, redraw, tick]);
  return <>{formatRemainingCountdown(until - Date.now())}</>;
}

/** "Read · 4:32 left", or "Read · Ending…" once it's past its end on this device's clock. */
export function AiSessionStatus({ session }: { session: AiSession }) {
  return (
    <>
      {AI_ACCESS_LABEL[session.access]} ·{' '}
      {session.phase === 'active' ? (
        <>
          <AiCountdown until={session.until} /> left
        </>
      ) : (
        'Ending…'
      )}
    </>
  );
}

/**
 * Opens, extends and ends timed AI sessions. Keeps only the session's fields from the server's answer on the stored
 * space (pending edits stay), then syncs.
 */
export function useAiSessionActions() {
  const { repo, engine } = useServices();
  const toast = useToast();
  const [busy, setBusy] = useState(false);
  const busyRef = useRef(false);
  const run = async (vaultId: string, call: () => Promise<Vault>, done: string): Promise<boolean> => {
    if (busyRef.current) return false;
    busyRef.current = true;
    setBusy(true);
    try {
      await repo.setTempAiLocal(vaultId, await call());
      void engine.sync();
      toast(done);
      return true;
    } catch (err) {
      toast(err instanceof SyncOffline ? AI_SESSION_OFFLINE : AI_SESSION_FAILED);
      return false;
    } finally {
      busyRef.current = false;
      setBusy(false);
    }
  };
  return {
    busy,
    start: (vaultId: string, access: TempAiAccess, minutes: AiSessionMinutes) =>
      run(vaultId, () => startAiSession(vaultId, access, minutes), `Temporary AI access (${AI_ACCESS_LABEL[access]}) opened for ${minutes} min`),
    extend: (vaultId: string, access: TempAiAccess, minutes: AiSessionMinutes) =>
      run(vaultId, () => startAiSession(vaultId, access, minutes, true), `Added ${minutes} min to temporary AI access`),
    revoke: (vaultId: string) => run(vaultId, () => revokeAiSession(vaultId), 'Temporary AI access revoked'),
  };
}

/** A manual "Lock now" also ends the space's timed AI session, if one's running; warns if offline so the user knows. */
export function useEndAiSessionOnLock() {
  const { repo, engine } = useServices();
  const toast = useToast();
  return (vault: Vault) => {
    if (!aiSessionState(vault)) return;
    void revokeAiSession(vault.id)
      .then((v) => repo.setTempAiLocal(vault.id, v))
      .then(() => engine.sync())
      .catch(() => {
        toast("Space locked, but temporary AI access couldn't be revoked offline. Unlock and revoke once online.");
      });
  };
}

/** Pill in a space's header while a timed AI session runs on it, with its countdown and "+5 min / +15 min / Revoke now". */
export function AiSessionBadge({ vault }: { vault: Vault }) {
  const session = useAiSession(vault);
  const popover = usePopover<HTMLSpanElement>();
  const { extend, revoke, busy } = useAiSessionActions();
  if (!session) return null;
  const label = AI_ACCESS_LABEL[session.access];
  return (
    <span ref={popover.root} className="ai-session-pill-wrap">
      <button
        type="button"
        className="ai-session-pill"
        aria-haspopup="menu"
        aria-expanded={!!popover.open}
        aria-label={`Temporary AI access (${label})`}
        title={`Temporary AI access (${label}) · click to add time or revoke`}
        onClick={popover.toggle}
      >
        <Icon name="clock" size={14} />
        <span>AI {session.phase === 'active' ? <AiCountdown until={session.until} /> : 'Ending…'}</span>
      </button>
      {popover.open && (
        <div className="style-menu ai-session-menu" role="menu" style={popover.fixedStyle(220, true)}>
          <div className="ai-session-menu__head">
            <strong>Temporary AI access</strong>
            <span className="prose-note">
              <AiSessionStatus session={session} />
            </span>
          </div>
          <div className="style-menu__group pick-menu__list">
            {AI_SESSION_EXTENSIONS.map((m) => (
              <button
                key={m}
                type="button"
                role="menuitem"
                disabled={busy}
                onClick={() => {
                  popover.close();
                  void extend(vault.id, session.access, m);
                }}
              >
                <span className="pick-menu__name">+{m} min</span>
              </button>
            ))}
            <button
              type="button"
              role="menuitem"
              className="menu-item--danger"
              disabled={busy}
              onClick={() => {
                popover.close();
                void revoke(vault.id);
              }}
            >
              <span className="pick-menu__name">Revoke now</span>
            </button>
          </div>
        </div>
      )}
    </span>
  );
}

const TEMP_NOTE: Partial<Record<Vault['ai_access'], string>> = {
  off: 'Keep permanent AI access off (safe if you share your AI subscription) and open a short timed window only while you’re asking your AI app about this space.',
  read: 'Permanent access stays Read. Open a short Read and write window only while your AI app needs to change things here.',
};

/**
 * A space's timed AI session in its settings: the running one with "+5 min / +15 min / Revoke now" (whatever the
 * permanent access), or, where it would add access, the controls to open one.
 */
export function TempAiSessionControls({ vault }: { vault: Vault }) {
  const session = useAiSession(vault);
  const { start, extend, revoke, busy } = useAiSessionActions();
  const options = aiSessionAccessOptions(vault);
  const [picked, setPicked] = useState<TempAiAccess>('write');
  const access = options.includes(picked) ? picked : options[0];

  if (session) {
    return (
      <div className="ai-session-strip vault-gap">
        <div className="setting-value-row">
          <span className="setting-value-row__label">
            <strong>{session.phase === 'active' ? 'Temporary AI session active' : 'Temporary AI session ending'}</strong>
            <span className="prose-note">
              <AiSessionStatus session={session} />
            </span>
          </span>
          <div className="lock-panel__row">
            {AI_SESSION_EXTENSIONS.map((m) => (
              <button key={m} type="button" className="btn" disabled={busy} onClick={() => void extend(vault.id, session.access, m)}>
                +{m} min
              </button>
            ))}
            <button type="button" className="btn btn--danger" disabled={busy} onClick={() => void revoke(vault.id)}>
              Revoke now
            </button>
          </div>
        </div>
      </div>
    );
  }
  if (!canOpenAiSession(vault) || !access) return null;
  return (
    <div className="ai-session-strip vault-gap">
      <div className="ai-session-strip__head">
        <span className="field-row__label">Temporary AI session</span>
        {options.length > 1 && (
          <div className="segmented segmented--compact" role="group" aria-label="Temporary AI access level">
            {options.map((o) => (
              <button key={o} type="button" aria-pressed={access === o} disabled={busy} onClick={() => setPicked(o)}>
                {AI_ACCESS_LABEL[o]}
              </button>
            ))}
          </div>
        )}
      </div>
      <div className="ai-session-strip__pills" role="group" aria-label="Temporary AI duration">
        {AI_SESSION_DURATIONS.map((m, idx) => (
          <button
            key={m}
            type="button"
            className="btn ai-session-strip__pill"
            disabled={busy}
            aria-label={`Allow AI for ${m} min`}
            onClick={() => void start(vault.id, access, m)}
          >
            {idx === 0 ? `Allow ${m} min` : `${m} min`}
          </button>
        ))}
      </div>
      <p className="prose-note">{TEMP_NOTE[vault.ai_access]}</p>
    </div>
  );
}

/** Settings → AI apps: every timed AI session running on a space of one's own that isn't locked, with Revoke. */
export function ActiveAiSessions({ vaults, locked }: { vaults: readonly Vault[]; locked: ReadonlySet<string> }) {
  const candidates = useMemo(() => aiSessionListVaults(vaults, locked), [vaults, locked]);
  const sessions = useAiSessions(candidates);
  const { revoke, busy } = useAiSessionActions();
  if (!sessions.length) return null;
  return (
    <div className="ai-vaults vault-gap">
      <p className="prose-note">Active temporary AI sessions</p>
      <div className="list">
        {sessions.map(({ vault: v, session }) => (
          <div key={v.id} className="row ai-vault-row">
            <span className="row__body">
              <span className="row__title">{v.name}</span>
              <span className="row__preview">
                <AiSessionStatus session={session} />
              </span>
            </span>
            <button type="button" className="btn btn--danger" disabled={busy} onClick={() => void revoke(v.id)}>
              Revoke
            </button>
          </div>
        ))}
      </div>
    </div>
  );
}
