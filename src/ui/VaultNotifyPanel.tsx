import { useEffect, useState } from 'react';
import { createPortal } from 'react-dom';
import { Link } from 'react-router';
import {
  describeNotify,
  isMutedNow,
  MUTE_DURATIONS,
  THROTTLE_OPTIONS,
  type NotifyMode,
  type QuietSchedule,
  type VaultNotify,
} from '../domain/notifications';
import type { Vault } from '../domain/types';
import { useCards } from '../state/CardsContext';
import { Icon } from './Icon';
import { useToast } from './Toast';
import { useBackdropClose } from './useBackdrop';

const DAY_LABELS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'] as const;

function localTimeZone(): string {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
  } catch {
    return 'UTC';
  }
}

function normalizeNotify(next: VaultNotify): VaultNotify | null {
  const mode = next.mode ?? 'all';
  const throttle = next.throttleSeconds && next.throttleSeconds > 0 ? next.throttleSeconds : undefined;
  const mutedUntil = next.mutedUntil && next.mutedUntil > Date.now() ? next.mutedUntil : undefined;
  const quiet = next.quiet
    ? {
        start: next.quiet.start,
        end: next.quiet.end,
        ...(next.quiet.days?.length && next.quiet.days.length < 7 ? { days: [...new Set(next.quiet.days)].sort((a, b) => a - b) } : {}),
      }
    : undefined;
  const timeZone = quiet ? next.timeZone || localTimeZone() : undefined;
  if (mode === 'all' && !throttle && !mutedUntil && !quiet) return null;
  return {
    ...(mode !== 'all' ? { mode } : {}),
    ...(throttle ? { throttleSeconds: throttle } : {}),
    ...(mutedUntil ? { mutedUntil } : {}),
    ...(quiet ? { quiet, timeZone } : {}),
  };
}

function formatUntil(ms: number): string {
  const d = new Date(ms);
  const now = new Date();
  const sameDay = d.toDateString() === now.toDateString();
  return sameDay
    ? d.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })
    : d.toLocaleString([], { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
}

/**
 * Per-member notification settings for a shared vault: on/off/replies-only, temporary mute,
 * throttle cooldown, and scheduled quiet hours. Saved offline-first and synced to the server.
 */
export function VaultNotifyEditor({ vault, showSettingsLink = true }: { vault: Vault; showSettingsLink?: boolean }) {
  const { repo, engine } = useCards();
  const toast = useToast();
  const [now, setNow] = useState(() => Date.now());
  const tz = localTimeZone();
  const current: VaultNotify = vault.notify ?? {};
  const mode: NotifyMode = current.mode ?? 'all';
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
    const merged: VaultNotify = { ...current, ...patch };
    const normalized = normalizeNotify(merged);
    setNow(Date.now());
    void repo
      .updateVaultLocal(vault.id, { notify: normalized })
      .then(() => {
        void engine.sync();
        if (message) toast(message);
      })
      .catch(() => toast("That change couldn't be saved."));
  };

  const setMode = (nextMode: NotifyMode) => {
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
    const base: QuietSchedule = quiet ?? { start: '22:00', end: '08:00' };
    update({ quiet: { ...base, ...patch }, timeZone: tz });
  };

  const toggleDay = (day: number) => {
    if (!quiet) return;
    const set = new Set(quiet.days ?? []);
    if (set.has(day)) set.delete(day);
    else set.add(day);
    changeQuiet({ days: set.size > 0 && set.size < 7 ? [...set].sort((a, b) => a - b) : undefined });
  };

  const modes: { value: NotifyMode; label: string; disabled?: boolean }[] = [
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
              key={m.value}
              type="button"
              role="radio"
              aria-checked={mode === m.value}
              disabled={m.disabled}
              className={`notify-pill${mode === m.value ? ' is-active' : ''}`}
              onClick={() => setMode(m.value)}
            >
              {m.label}
            </button>
          ))}
        </div>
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
                <span className="prose-note">Muted until {formatUntil(current.mutedUntil)}</span>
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
            <label className="check-row">
              <input type="checkbox" checked={!!quiet} onChange={(e) => toggleQuiet(e.target.checked)} />
              <span>Scheduled quiet hours</span>
            </label>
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
          Browser push notifications are turned on per device in <Link to="/settings">Backup &amp; settings</Link>.
        </p>
      )}
    </div>
  );
}

/** Bell button in a shared vault's header that opens per-vault notification controls. */
export function VaultNotifyButton({ vault }: { vault: Vault }) {
  const [open, setOpen] = useState(false);
  const backdrop = useBackdropClose(() => setOpen(false));
  const now = Date.now();
  const tz = localTimeZone();
  const silenced = isMutedNow(vault.notify, now, tz);
  const summary = describeNotify(vault.notify, now, tz);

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
  }, [open]);

  return (
    <>
      <button
        type="button"
        className={`icon-btn${silenced ? ' is-muted' : ''}`}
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
            <div className="dialog notify-dialog" role="dialog" aria-modal="true" aria-label={`Notifications for ${vault.name}`}>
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
