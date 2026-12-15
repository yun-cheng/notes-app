import { useEffect, useState } from 'react';
import { Link } from 'react-router';
import {
  activeAiSession,
  AI_SESSION_DURATIONS,
  formatRemainingCountdown,
  type AiSessionMinutes,
  type TempAiAccess,
} from '../domain/privacyTiers';
import type { AiAccess, AiAccessSetting, Vault } from '../domain/types';
import { useCards, useServices } from '../state/CardsContext';
import { revokeAiSession, startAiSession, type VaultChanges } from '../sync/http';
import { Icon } from './Icon';
import { usePopover } from './usePopover';
import { useToast } from './Toast';

export function useVaultSaver() {
  const { repo, engine } = useCards();
  const toast = useToast();
  return async (vaultId: string, changes: VaultChanges, done?: string): Promise<boolean> => {
    try {
      await repo.updateVaultLocal(vaultId, changes);
      void engine.sync();
      if (done) toast(done);
      return true;
    } catch {
      toast("That change couldn't be saved.");
      return false;
    }
  };
}

/** Ticks every second only while `active` is true so countdown badges stay live with zero idle overhead. */
export function useLiveNow(active: boolean): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!active) return;
    setNow(Date.now());
    const id = window.setInterval(() => setNow(Date.now()), 1_000);
    return () => window.clearInterval(id);
  }, [active]);
  return now;
}

/** Starts or revokes a server-enforced timed temporary MCP/AI session on an owner's non-encrypted space. */
export function useAiSession() {
  const { repo, engine } = useServices();
  const toast = useToast();
  const [busy, setBusy] = useState(false);

  const start = async (vaultId: string, access: TempAiAccess, minutes: AiSessionMinutes): Promise<boolean> => {
    setBusy(true);
    try {
      const updated = await startAiSession(vaultId, access, minutes);
      await repo.replaceVaultLocal(updated);
      void engine.sync();
      toast(`Temporary AI access (${AI_ACCESS_LABEL[access]}) opened for ${minutes} min`);
      return true;
    } catch {
      toast("Temporary AI access couldn't be started. Connect to the internet and try again.");
      return false;
    } finally {
      setBusy(false);
    }
  };

  const revoke = async (vaultId: string): Promise<boolean> => {
    setBusy(true);
    try {
      const updated = await revokeAiSession(vaultId);
      await repo.replaceVaultLocal(updated);
      void engine.sync();
      toast('Temporary AI access revoked');
      return true;
    } catch {
      toast("Temporary AI access couldn't be revoked.");
      return false;
    } finally {
      setBusy(false);
    }
  };

  return { start, revoke, busy };
}

/** Live countdown pill shown in a space header while a timed MCP/AI session is active. */
export function AiSessionBadge({ vault }: { vault: Vault }) {
  const owner = (vault.role ?? 'owner') === 'owner';
  const hasCandidate = owner && !vault.encryption && !!vault.ai_temp_access && !!vault.ai_access_until;
  const now = useLiveNow(hasCandidate);
  const session = hasCandidate ? activeAiSession(vault, now) : null;
  const popover = usePopover<HTMLSpanElement>();
  const { start, revoke, busy } = useAiSession();

  if (!session) return null;
  const countdown = formatRemainingCountdown(session.remainingMs);
  return (
    <span ref={popover.root} className="ai-session-pill-wrap">
      <button
        type="button"
        className="ai-session-pill"
        aria-haspopup="menu"
        aria-expanded={!!popover.open}
        aria-label={`Temporary AI access (${AI_ACCESS_LABEL[session.access]}), ${countdown} left`}
        title={`Temporary AI access (${AI_ACCESS_LABEL[session.access]}) · click to extend or revoke`}
        onClick={popover.toggle}
      >
        <Icon name="clock" size={14} />
        <span>AI {countdown}</span>
      </button>
      {popover.open && (
        <div className="style-menu ai-session-menu" role="menu">
          <div className="ai-session-menu__head">
            <strong>Temporary AI access</strong>
            <span className="prose-note">
              {AI_ACCESS_LABEL[session.access]} · {countdown} left
            </span>
          </div>
          <div className="style-menu__group pick-menu__list">
            <button
              type="button"
              role="menuitem"
              disabled={busy}
              onClick={() => {
                popover.close();
                void start(vault.id, session.access, 5);
              }}
            >
              <span className="pick-menu__name">Reset to 5 min</span>
            </button>
            <button
              type="button"
              role="menuitem"
              disabled={busy}
              onClick={() => {
                popover.close();
                void start(vault.id, session.access, 15);
              }}
            >
              <span className="pick-menu__name">Extend to 15 min</span>
            </button>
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

export const AI_ACCESS_LABEL: Record<AiAccess, string> = { off: 'Off', read: 'Read', write: 'Read and write' };

const AI_HINT: Record<AiAccess, string> = {
  off: 'AI apps see nothing in this space.',
  read: 'Connected AI apps can search and read this space.',
  write: 'Connected AI apps can also add and edit cards here. Every change is kept in history and can be undone.',
};

/** What connected AI apps may do in a non-encrypted vault. Screen-Locked vaults default to off and support timed sessions. */
export function AiAccessField({ vault, defaultAccess, compact }: { vault: Vault; defaultAccess?: AiAccess; compact?: boolean }) {
  const save = useVaultSaver();
  const isPrivate = vault.lock === 'pin';
  const value: AiAccessSetting = isPrivate ? vault.ai_access : (vault.ai_access_override ?? 'default');
  const defaultLabel = defaultAccess ? `Default (${AI_ACCESS_LABEL[defaultAccess]})` : value === 'default' ? `Default (${AI_ACCESS_LABEL[vault.ai_access]})` : 'Default';
  const set = (next: AiAccessSetting) => void save(vault.id, { ai_access: isPrivate && next === 'off' ? 'default' : next });

  const hasTempCandidate = !compact && !vault.encryption && !!vault.ai_temp_access && !!vault.ai_access_until;
  const now = useLiveNow(hasTempCandidate);
  const session = hasTempCandidate ? activeAiSession(vault, now) : null;
  const { start, revoke, busy } = useAiSession();
  const [tempAccess, setTempAccess] = useState<TempAiAccess>('read');
  const [tempMinutes, setTempMinutes] = useState<AiSessionMinutes>(5);

  if (compact) {
    const sub = isPrivate ? (vault.ai_access !== 'off' ? 'Screen-Locked · Custom' : 'Screen-Locked') : value !== 'default' ? 'Custom' : null;
    return (
      <div className="row ai-vault-row">
        <span className="row__body">
          <span className="row__title">{vault.name}</span>
          {sub && <span className="row__preview">{sub}</span>}
        </span>
        <select value={value} aria-label={`AI access for ${vault.name}`} onChange={(e) => set(e.target.value as AiAccessSetting)}>
          {isPrivate ? (
            <>
              <option value="off">Off (default)</option>
              <option value="read">Read</option>
              <option value="write">Read and write</option>
            </>
          ) : (
            <>
              <option value="default">{defaultLabel}</option>
              <option value="off">Off</option>
              <option value="read">Read</option>
              <option value="write">Read and write</option>
            </>
          )}
        </select>
      </div>
    );
  }
  const canOpenTemp = !vault.encryption && vault.ai_access !== 'write';
  return (
    <div className="ai-field">
      <label className="field-row">
        AI access
        <select value={value} aria-label={`AI access for ${vault.name}`} onChange={(e) => set(e.target.value as AiAccessSetting)}>
          {isPrivate ? (
            <>
              <option value="off">Off (default)</option>
              <option value="read">Read</option>
              <option value="write">Read and write</option>
            </>
          ) : (
            <>
              <option value="default">{defaultLabel}</option>
              <option value="off">Off</option>
              <option value="read">Read</option>
              <option value="write">Read and write</option>
            </>
          )}
        </select>
      </label>
      <p className="prose-note">
        {isPrivate
          ? `Screen-Locked spaces default to off and don’t follow your account default. ${AI_HINT[vault.ai_access]}`
          : value === 'default'
            ? `As your default for open spaces. ${AI_HINT[vault.ai_access]}`
            : `This space’s own, whatever the default. ${AI_HINT[vault.ai_access]}`}{' '}
        {!isPrivate && <Link to="/settings/privacy">Change the default</Link>}
      </p>

      {canOpenTemp && (
        <div className="ai-session-bar vault-gap">
          {session ? (
            <div className="setting-value-row">
              <span className="setting-value-row__label">
                <strong>Temporary AI session active</strong>
                <span className="prose-note">
                  {AI_ACCESS_LABEL[session.access]} · {formatRemainingCountdown(session.remainingMs)} remaining
                </span>
              </span>
              <div className="lock-panel__row">
                <button type="button" className="btn" disabled={busy} onClick={() => void start(vault.id, session.access, 5)}>
                  Reset 5 min
                </button>
                <button type="button" className="btn btn--danger" disabled={busy} onClick={() => void revoke(vault.id)}>
                  Revoke now
                </button>
              </div>
            </div>
          ) : (
            <>
              <div className="ai-session-bar__controls">
                <span className="field-row__label">Temporary AI session</span>
                <select aria-label="Temporary AI access level" value={tempAccess} onChange={(e) => setTempAccess(e.target.value as TempAiAccess)}>
                  {vault.ai_access === 'off' && <option value="read">Read</option>}
                  <option value="write">Read and write</option>
                </select>
                <select
                  aria-label="Temporary AI duration"
                  value={tempMinutes}
                  onChange={(e) => setTempMinutes(Number(e.target.value) as AiSessionMinutes)}
                >
                  {AI_SESSION_DURATIONS.map((m) => (
                    <option key={m} value={m}>
                      {m} min
                    </option>
                  ))}
                </select>
                <button
                  type="button"
                  className="btn"
                  disabled={busy}
                  onClick={() => void start(vault.id, vault.ai_access === 'read' ? 'write' : tempAccess, tempMinutes)}
                >
                  Allow for {tempMinutes} min
                </button>
              </div>
              <p className="prose-note">
                Keep permanent AI access off (safe if you share your AI subscription) and open a short timed window only while you’re asking Claude about this space.
              </p>
            </>
          )}
        </div>
      )}
    </div>
  );
}
