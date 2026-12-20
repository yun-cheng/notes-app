import { useCallback, useEffect, useRef, useState } from 'react';
import { useBackToClose } from './backStack';
import { createPortal } from 'react-dom';
import { Link } from 'react-router';
import {
  describeNotify,
  deviceTimeZone,
  isMutedNow,
  mutedUntilLabel,
  parseVaultNotify,
  MUTE_DURATIONS,
  THROTTLE_OPTIONS,
  type NotifyMode,
  type QuietSchedule,
  type VaultNotify,
  effectiveNotify,
  NOTIFY_MODES,
} from '../domain/notifications';
import type { Vault } from '../domain/types';
import { useCards } from '../state/CardsContext';
import { SettingToggle } from './DisplaySection';
import { Icon } from './Icon';
import { useToast } from './Toast';
import { useBackdropClose } from './useBackdrop';
import { useDialogFocus } from './useDialogFocus';
import { useNotifyDefault } from '../state/notifyDefault';

const DAY_LABELS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'] as const;

/**
 * Settings as the server keeps them (`parseVaultNotify`), without a mute that has run out, and with a time zone only
 * alongside quiet hours: null when they're the default.
 */
function normalizeNotify(next: VaultNotify): VaultNotify | null {
  const { mutedUntil, timeZone, ...rest } = next;
  return (
    parseVaultNotify({
      ...rest,
      ...(mutedUntil && mutedUntil > Date.now() ? { mutedUntil } : {}),
      ...(rest.quiet ? { timeZone: timeZone || deviceTimeZone() } : {}),
    }) ?? null
  );
}

/**
 * Per-member notification settings for a shared vault: on/off/replies-only, temporary mute,
 * throttle cooldown, and scheduled quiet hours. Saved offline-first and synced to the server.
 */
export function VaultNotifyEditor({ vault, showSettingsLink = true }: { vault: Vault; showSettingsLink?: boolean }) {
  const { repo, engine } = useCards();
  const toast = useToast();
  const [now, setNow] = useState(() => Date.now());
  const tz = deviceTimeZone();
  const current: VaultNotify = vault.notify ?? {};
  // Track the latest optimistic notify state in a ref so rapid consecutive clicks (e.g. toggling two quiet days) merge instead of overwriting.
  // Only resync when `vault.id` or `vault.notify` changes so `setNow(...)` re-renders never clobber an in-flight optimistic write.
  const latestRef = useRef<VaultNotify>(current);
  useEffect(() => {
    latestRef.current = vault.notify ?? {};
  }, [vault.id, vault.notify]);
  // A space follows the account's default (Settings, Notifications) until it's given its own (since 2026-12-05).
  const fallback = useNotifyDefault();
  const own = current.mode;
  const mode: NotifyMode = own ?? fallback;
  const encrypted = !!vault.encryption;
  const tempMuted = !!(current.mutedUntil && current.mutedUntil > now);
  const quiet = current.quiet ?? null;

  // Refresh the "muted until" check while the panel stays open.
  useEffect(() => {
    if (!tempMuted) return;
    const id = window.setInterval(() => setNow(Date.now()), 30_000);
    return () => window.clearInterval(id);
  }, [tempMuted]);

  const update = (patch: Partial<VaultNotify>, message?: string) => {
    const merged: VaultNotify = { ...latestRef.current, ...patch };
    const normalized = normalizeNotify(merged);
    latestRef.current = normalized ?? {};
    setNow(Date.now());
    void repo
      .updateVaultLocal(vault.id, { notify: normalized })
      .then(() => {
        void engine.sync();
        if (message) toast(message);
      })
      .catch(() => toast("That change couldn't be saved."));
  };

  const setMode = (nextMode: NotifyMode | undefined) => {
    update({ mode: nextMode, ...(nextMode === 'off' ? { mutedUntil: null } : {}) });
  };

  const muteFor = (ms: number, label: string) => {
    update({ mutedUntil: Date.now() + ms }, `Muted for ${label}`);
  };

  const unmute = () => {
    update({ mutedUntil: null }, 'Notifications unmuted');
  };

  const toggleQuiet = (on: boolean) => {
    if (!on) return update({ quiet: null, timeZone: null });
    update({ quiet: { start: '22:00', end: '08:00' }, timeZone: tz });
  };

  const changeQuiet = (patch: Partial<QuietSchedule>) => {
    const base: QuietSchedule = latestRef.current.quiet ?? { start: '22:00', end: '08:00' };
    update({ quiet: { ...base, ...patch }, timeZone: tz });
  };

  const toggleDay = (day: number) => {
    const latestQuiet = latestRef.current.quiet;
    if (!latestQuiet) return;
    const set = new Set(latestQuiet.days ?? []);
    if (set.has(day)) set.delete(day);
    else set.add(day);
    changeQuiet({ days: set.size > 0 && set.size < 7 ? [...set].sort((a, b) => a - b) : undefined });
  };

  const modes: { value: NotifyMode | undefined; label: string; disabled?: boolean }[] = [
    { value: undefined, label: `Default (${NOTIFY_MODES[fallback]})` },
    { value: 'all', label: 'All messages' },
    { value: 'replies', label: 'Replies to me', disabled: encrypted },
    { value: 'off', label: 'Off' },
  ];

  return (
    <div className="notify-editor">
      <div className="notify-group">
        <div className="notify-group__label">Notify for</div>
        <div className="notify-pills" role="radiogroup" aria-label="Notification mode">
          {modes.map((m) => (
            <button
              key={m.value ?? 'default'}
              type="button"
              role="radio"
              aria-checked={own === m.value}
              disabled={m.disabled}
              className={`notify-pill${own === m.value ? ' is-active' : ''}`}
              onClick={() => setMode(m.value)}
            >
              {m.label}
            </button>
          ))}
        </div>
        <p className="prose-note">
          {own ? 'This space’s own, whatever the default.' : 'As your default for shared spaces.'} <Link to="/settings/notifications">Change the default</Link>
        </p>
        {encrypted && (
          <p className="prose-note">End-to-end encrypted spaces notify as “New encrypted message”, so replies-only isn’t available on the server.</p>
        )}
      </div>

      {mode !== 'off' && (
        <>
          <div className="notify-group">
            <div className="notify-group__label">Silence temporarily</div>
            {tempMuted && current.mutedUntil ? (
              <div className="notify-muted-row">
                <span className="prose-note">Muted until {mutedUntilLabel(current.mutedUntil, now)}</span>
                <button type="button" className="btn btn--quiet" onClick={unmute}>
                  Unmute
                </button>
              </div>
            ) : null}
            <div className="notify-pills">
              {MUTE_DURATIONS.map((d) => (
                <button key={d.label} type="button" className="notify-pill" onClick={() => muteFor(d.ms, d.label)}>
                  {d.label}
                </button>
              ))}
            </div>
          </div>

          <label className="field-row">
            <span className="field-row__label">Throttle</span>
            <select
              aria-label="Notification throttle"
              value={current.throttleSeconds ?? 0}
              onChange={(e) => update({ throttleSeconds: Number(e.target.value) || undefined })}
            >
              {THROTTLE_OPTIONS.map((o) => (
                <option key={o.seconds} value={o.seconds}>
                  {o.label}
                </option>
              ))}
            </select>
          </label>

          <div className="notify-group">
            <SettingToggle label="Scheduled quiet hours" checked={!!quiet} onChange={toggleQuiet} />
            {quiet && (
              <div className="notify-quiet">
                <div className="notify-time-row">
                  <label className="notify-time-field">
                    <span>From</span>
                    <input
                      type="time"
                      aria-label="Quiet hours start"
                      value={quiet.start}
                      onChange={(e) => e.target.value && changeQuiet({ start: e.target.value })}
                    />
                  </label>
                  <label className="notify-time-field">
                    <span>To</span>
                    <input
                      type="time"
                      aria-label="Quiet hours end"
                      value={quiet.end}
                      onChange={(e) => e.target.value && changeQuiet({ end: e.target.value })}
                    />
                  </label>
                </div>
                <div className="notify-days" role="group" aria-label="Quiet hours days">
                  {DAY_LABELS.map((label, day) => {
                    const active = !quiet.days?.length || quiet.days.includes(day);
                    const explicit = !!quiet.days?.includes(day);
                    return (
                      <button
                        key={label}
                        type="button"
                        aria-pressed={explicit}
                        className={`notify-pill notify-pill--day${explicit ? ' is-active' : active ? ' is-all' : ''}`}
                        onClick={() => toggleDay(day)}
                      >
                        {label}
                      </button>
                    );
                  })}
                </div>
                <p className="prose-note">
                  {quiet.days?.length ? 'Selected days only' : 'Every day'} · {current.timeZone || tz}
                </p>
              </div>
            )}
          </div>
        </>
      )}

      {showSettingsLink && (
        <p className="prose-note">
          Browser push notifications are turned on per device in <Link to="/settings/notifications">Settings, Notifications</Link>.
        </p>
      )}
    </div>
  );
}

/** Bell button in a shared vault's header that opens per-vault notification controls. */
export function VaultNotifyButton({
  vault,
  open: controlledOpen,
  onOpenChange,
}: {
  vault: Vault;
  open?: boolean;
  onOpenChange?: (next: boolean) => void;
}) {
  const [localOpen, setLocalOpen] = useState(false);
  const dialogRef = useRef<HTMLDivElement>(null);
  const isControlled = controlledOpen !== undefined;
  const open = isControlled ? controlledOpen : localOpen;
  const setOpen = useCallback(
    (next: boolean) => {
      if (!isControlled) setLocalOpen(next);
      onOpenChange?.(next);
    },
    [isControlled, onOpenChange],
  );
  const backdrop = useBackdropClose(() => setOpen(false));
  useBackToClose(() => setOpen(false), open);
  useDialogFocus(dialogRef, open);
  const now = Date.now();
  const tz = deviceTimeZone();
  const fallback = useNotifyDefault();
  const silenced = isMutedNow(effectiveNotify(vault.notify, fallback), now, tz);
  const summary = describeNotify(effectiveNotify(vault.notify, fallback), now, tz);

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      e.preventDefault();
      e.stopImmediatePropagation();
      setOpen(false);
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [open, setOpen]);

  return (
    <>
      <button
        type="button"
        className={`icon-btn vault-notify-btn${silenced ? ' is-muted' : ''}`}
        aria-label={`Notifications: ${summary}`}
        title={`Notifications: ${summary}`}
        onClick={() => setOpen(true)}
      >
        <Icon name={silenced ? 'bellOff' : 'bell'} />
      </button>
      {/* On the page itself, not in the title bar that opens it, whose own layer kept the sidebar and the rail above it. */}
      {open &&
        createPortal(
          <div className="dialog-backdrop" {...backdrop}>
            <div className="dialog notify-dialog" role="dialog" aria-modal="true" aria-label={`Notifications for ${vault.name}`} tabIndex={-1} ref={dialogRef}>
              <div className="dialog__head">
                <h2>Notifications · {vault.name}</h2>
                <button type="button" className="icon-btn" aria-label="Close" onClick={() => setOpen(false)}>
                  <Icon name="close" size={18} />
                </button>
              </div>
              <VaultNotifyEditor vault={vault} />
            </div>
          </div>,
          document.body,
        )}
    </>
  );
}
