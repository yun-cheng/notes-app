import { useEffect, useMemo, useState } from 'react';
import {
  buildReminderPresets,
  parseLocalDateTime,
  toLocalDateInput,
  toLocalTimeInput,
} from '../domain/entryReminders';
import type { EntryReminderScope } from '../sync/protocol';
import { Icon } from './Icon';

export interface ReminderPickerResult {
  at: number;
  scope: EntryReminderScope;
  remind?: boolean;
}

/**
 * Telegram-style reminder / schedule date-time picker: quick presets (20m, 1h, 3h, Tonight, Tomorrow, Next Monday),
 * custom date + time inputs, optional `Only me` / `Everyone` scope toggle in shared spaces, and Clear action.
 */
export function ReminderPicker({
  mode = 'remind',
  initialAt,
  initialScope = 'me',
  initialRemind = true,
  canRemindEveryone = false,
  submitLabel,
  note,
  onPick,
  onClear,
}: {
  mode?: 'remind' | 'schedule';
  initialAt?: number;
  initialScope?: EntryReminderScope;
  initialRemind?: boolean;
  canRemindEveryone?: boolean;
  submitLabel?: string;
  note?: string;
  onPick: (result: ReminderPickerResult) => Promise<void> | void;
  onClear?: () => Promise<void> | void;
}) {
  // Refresh preset timestamps every 30s while open so "In 20 minutes" never goes stale.
  const [minuteTick, setMinuteTick] = useState(() => Math.floor(Date.now() / 30_000));
  useEffect(() => {
    const id = window.setInterval(() => setMinuteTick(Math.floor(Date.now() / 30_000)), 30_000);
    return () => window.clearInterval(id);
  }, []);
  const presets = useMemo(() => buildReminderPresets(Date.now()), [minuteTick]);

  const defaultAt = initialAt && initialAt > Date.now() ? initialAt : Date.now() + 60 * 60_000;
  const [dateStr, setDateStr] = useState(() => toLocalDateInput(defaultAt));
  const [timeStr, setTimeStr] = useState(() => toLocalTimeInput(defaultAt));
  const [scope, setScope] = useState<EntryReminderScope>(canRemindEveryone ? initialScope : 'me');
  const [remindOnSend, setRemindOnSend] = useState(initialRemind);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const commit = async (at: number) => {
    if (busy) return;
    if (at <= Date.now() - 30_000) {
      setError('Pick a time in the future.');
      return;
    }
    setError(null);
    setBusy(true);
    try {
      await onPick({
        at,
        scope: canRemindEveryone ? scope : 'me',
        ...(mode === 'schedule' ? { remind: remindOnSend } : {}),
      });
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Couldn’t save reminder.');
    } finally {
      setBusy(false);
    }
  };

  const commitPreset = (presetId: string, fallbackAt: number) => {
    // Recompute freshly on click so relative offsets stay exact even right before the 30s tick.
    const fresh = buildReminderPresets(Date.now()).find((p) => p.id === presetId)?.at ?? fallbackAt;
    void commit(fresh);
  };

  const submitCustom = () => {
    const parsed = parseLocalDateTime(dateStr, timeStr);
    if (!parsed) {
      setError('Enter a valid date and time.');
      return;
    }
    void commit(parsed);
  };

  const handleClear = async () => {
    if (!onClear || busy) return;
    setError(null);
    setBusy(true);
    try {
      await onClear();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Couldn’t clear reminder.');
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="rem-picker">
      {canRemindEveryone && (mode === 'remind' || remindOnSend) && (
        <div className="rem-picker__scope" role="group" aria-label="Who to remind">
          <button
            type="button"
            className={`rem-picker__scope-btn${scope === 'me' ? ' is-active' : ''}`}
            aria-pressed={scope === 'me'}
            disabled={busy}
            onClick={() => setScope('me')}
          >
            Only me
          </button>
          <button
            type="button"
            className={`rem-picker__scope-btn${scope === 'everyone' ? ' is-active' : ''}`}
            aria-pressed={scope === 'everyone'}
            disabled={busy}
            onClick={() => setScope('everyone')}
          >
            Everyone
          </button>
        </div>
      )}

      {mode === 'schedule' && (
        <label className="rem-picker__check">
          <input
            type="checkbox"
            checked={remindOnSend}
            disabled={busy}
            onChange={(e) => setRemindOnSend(e.target.checked)}
          />
          <span>Notify when sent</span>
        </label>
      )}

      <div className="rem-picker__presets">
        {presets.map((p) => (
          <button
            key={p.id}
            type="button"
            className="rem-picker__preset"
            disabled={busy}
            onClick={() => commitPreset(p.id, p.at)}
          >
            <span>{p.label}</span>
            <span className="rem-picker__hint">{p.hint}</span>
          </button>
        ))}
      </div>

      <div
        className="rem-picker__custom"
        onKeyDown={(e) => {
          if (e.key === 'Enter') {
            e.preventDefault();
            e.stopPropagation();
            submitCustom();
          }
        }}
      >
        <span className="rem-picker__custom-label">Pick date &amp; time</span>
        <div className="rem-picker__inputs">
          <input
            type="date"
            aria-label="Reminder date"
            value={dateStr}
            min={toLocalDateInput(Date.now())}
            disabled={busy}
            onChange={(e) => {
              setDateStr(e.target.value);
              setError(null);
            }}
          />
          <input
            type="time"
            aria-label="Reminder time"
            value={timeStr}
            disabled={busy}
            onChange={(e) => {
              setTimeStr(e.target.value);
              setError(null);
            }}
          />
        </div>
        {error && <p className="rem-picker__error">{error}</p>}
        <div className="rem-picker__actions">
          <button type="button" className="btn btn--primary rem-picker__submit" disabled={busy} onClick={submitCustom}>
            <Icon name={mode === 'schedule' ? 'clock' : 'bell'} size={14} />
            <span>{submitLabel ?? (mode === 'schedule' ? 'Schedule' : 'Set reminder')}</span>
          </button>
          {onClear && (
            <button type="button" className="btn rem-picker__clear" disabled={busy} onClick={() => void handleClear()}>
              Clear
            </button>
          )}
        </div>
        {note && <p className="rem-picker__note">{note}</p>}
      </div>
    </div>
  );
}
