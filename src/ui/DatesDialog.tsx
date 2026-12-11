import { useEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react';
import { getDisplayPrefs } from './displayPrefs';
import { useBackToClose } from './backStack';
import { createPortal } from 'react-dom';
import { addDays, addMonths, formatMonth, monthGrid, monthKey, parseDateKey, relativeDay, toDateKey } from '../domain/dates';
import { daysWhen, spanRange, spanSide, WHEN_LABEL, whenLabel, whenRange, type SpanSide, type SpanUnit, type When } from '../domain/stream';
import { useCards, useToday } from '../state/CardsContext';
import { Icon } from './Icon';
import { useBackdropClose } from './useBackdrop';
import { useDialogFocus } from './useDialogFocus';

/** The first day of the week where the person is: 0 for Sunday, 1 for Monday. */
export function firstDayOfWeek(): number {
  // As set in Settings, Appearance, else as the browser's language has it.
  const set = getDisplayPrefs().weekStart;
  if (set !== 'auto') return set === 'monday' ? 1 : 0;
  try {
    const locale = new Intl.Locale(navigator.language) as Intl.Locale & {
      getWeekInfo?: () => { firstDay: number };
      weekInfo?: { firstDay: number };
    };
    const info = locale.getWeekInfo?.() ?? locale.weekInfo;
    if (info) return info.firstDay % 7;
  } catch {
    // Older browsers: fall through to Sunday.
  }
  return 0;
}

const STEPS: Record<string, number> = { ArrowLeft: -1, ArrowRight: 1, ArrowUp: -7, ArrowDown: 7 };

type View = 'days' | 'months' | 'years';
/** Years on a page of the year picker: four rows of three. */
const YEARS_SHOWN = 12;

const UNITS: SpanUnit[] = ['day', 'week', 'month', 'year'];
const SIDE_LABEL: Record<SpanSide, string> = { starting: 'starting', ending: 'ending', around: 'either side of' };
const MAX_COUNT = 99;

/** "today", or "Nov 9", with the year when it's another: short, to fit the length's sentence on one line. */
function shortDay(day: string, today: string): string {
  if (day === today) return 'today';
  const opts: Intl.DateTimeFormatOptions = { month: 'short', day: 'numeric' };
  if (day.slice(0, 4) !== today.slice(0, 4)) opts.year = 'numeric';
  return parseDateKey(day).toLocaleDateString(undefined, opts);
}

/** The quick choices, each shown at once: Any date, which takes the dates off, then the presets. */
const QUICK: { when: When | undefined; label: string }[] = [
  { when: undefined, label: 'Any date' },
  ...Object.entries(WHEN_LABEL).map(([when, label]) => ({ when, label })),
];

/**
 * The date filter: when entries were written. Beside the month on a computer, above it on a phone, the quick choices
 * (Any date, Today, Yesterday, Past 7 days… Last year) show at once, as a filter's menu does, the one in use ticked
 * (`current`) until days are picked here. In the month, the first press picks a day and the next the other end of a
 * range, in either direction, and Apply shows it; one day is a press and Apply. Opened at one day (from a day's
 * heading, or a day already picked), a press picks the range's other end; a press after a range starts a new one.
 * Set a length… under the month measures a length from the day picked instead, as "2 weeks ending Nov 9".
 */
export function DatesDialog({
  when,
  current,
  onPick,
  onClose,
}: {
  when?: When;
  /** The dates the page shows now, if any: the quick choice that matches is marked, or Any date. */
  current?: When;
  onPick: (when: When | undefined) => void;
  onClose: () => void;
}) {
  useBackToClose(onClose);
  const { index } = useCards();
  const today = useToday();
  const picked = when && !WHEN_LABEL[when] ? whenRange(when, today) : null;
  const [start, setStart] = useState<string | null>(picked?.[0] ?? null);
  // One day opens as the start, so the next press makes a range from it; Show still shows just that day.
  const [end, setEnd] = useState<string | null>(picked && picked[0] !== picked[1] ? picked[1] : null);
  const [hover, setHover] = useState<string | null>(null);
  const [month, setMonth] = useState(monthKey(picked?.[1] ?? today));
  const [focusDay, setFocusDay] = useState<string | null>(null);
  // The month's title opens its year's months, and the year's title a page of years, to get far quickly.
  const [view, setView] = useState<View>('days');
  const grid = useMemo(() => monthGrid(month, firstDayOfWeek()), [month]);
  const gridRef = useRef<HTMLDivElement>(null);

  // A dot marks the days something was written on, as a hint of where to look; and the months and years holding them.
  const written = useMemo(() => new Set(index.live.filter((c) => c.type !== 'tag').map((c) => toDateKey(new Date(c.createdAt)))), [index]);
  const writtenIn = useMemo(() => new Set([...written].flatMap((d) => [d.slice(0, 7), d.slice(0, 4)])), [written]);

  useEffect(() => {
    const onKey = (e: globalThis.KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      e.preventDefault();
      e.stopImmediatePropagation();
      // In the months or years, Escape steps back toward the days; there, it closes.
      if (view === 'years') setView('months');
      else if (view === 'months') setView('days');
      else onClose();
    };
    // Before other Escape handlers, so this closes only the dialog, not a sheet under it.
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [onClose, view]);

  // The quick choice in use is in sight as it opens, on a phone's row that scrolls too.
  const quickRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    quickRef.current?.querySelector('.is-on')?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  }, []);

  // A day moved to by the arrow keys, perhaps in the next month, takes focus once it's drawn.
  useEffect(() => {
    if (focusDay) gridRef.current?.querySelector<HTMLButtonElement>(`[data-day="${focusDay}"]`)?.focus();
  }, [focusDay, month]);

  // A length measured from the picked day, like "2 weeks ending Nov 9", once any of its fields is changed. Until the side
  // is chosen, it starts on the day, or ends there when starting would run past today.
  const [count, setCount] = useState(1);
  const [unit, setUnit] = useState<SpanUnit>('week');
  const [side, setSide] = useState<SpanSide | null>(null);
  // The length row: shown once asked for, and then it's what's picked, so it never says one thing while another shows.
  const [spanning, setSpanning] = useState(false);
  const span = start ? { count, unit, side: side ?? spanSide(start, count, unit, today) } : null;
  const spanned = spanning && span && start ? spanRange(start, span) : null;

  const choose = (day: string) => {
    // With a span on, a press moves the day it's measured from.
    if (!start || end || spanning) {
      setStart(day);
      setEnd(null);
    } else {
      setEnd(day);
    }
  };

  const onGridKey = (e: KeyboardEvent<HTMLDivElement>) => {
    const step = STEPS[e.key];
    const from = (e.target as HTMLElement).dataset.day;
    if (!step || !from) return;
    e.preventDefault();
    const next = addDays(from, step);
    if (monthKey(next) !== month) setMonth(monthKey(next));
    setFocusDay(next);
  };

  // While the second end is being chosen, the range follows the pointer.
  const other = end ?? hover ?? start;
  // With nothing picked here yet, the days the page shows now are marked, so a quick choice shows what it covers.
  const [lo, hi] = spanned ?? (start && other ? (start <= other ? [start, other] : [other, start]) : current ? whenRange(current, today) : [null, null]);
  const chosen = spanned ? daysWhen(...spanned) : start ? daysWhen(start, end ?? start) : null;
  // What Apply would show, or what to do next.
  const summary =
    spanned || (start && end)
      ? whenLabel(chosen!, today)
      : start
        ? `${relativeDay(start, today)} · pick a last day, or Apply`
        : 'Pick a day or a range';
  const picking = !!start || spanning;
  const openLength = () => {
    if (!start) setStart(today);
    setEnd(null);
    setSpanning(true);
  };
  const changeSpan = (change: () => void) => {
    change();
    setEnd(null);
    setSpanning(true);
  };

  const year = Number(month.slice(0, 4));
  const firstYear = year - (year % YEARS_SHOWN);
  const head =
    view === 'days'
      ? { title: formatMonth(month), up: 'Choose a month', step: 1, unit: 'month' }
      : view === 'months'
        ? { title: String(year), up: 'Choose a year', step: 12, unit: 'year' }
        : { title: `${firstYear} – ${firstYear + YEARS_SHOWN - 1}`, up: null, step: 12 * YEARS_SHOWN, unit: 'years' };
  // A month or year is marked when the days picked reach into it.
  const touches = (from: string, to: string) => lo !== null && hi !== null && lo <= to && hi >= from;
  const thisMonth = monthKey(today);

  const dialogRef = useRef<HTMLDivElement>(null);
  const backdrop = useBackdropClose(onClose);
  useDialogFocus(dialogRef);

  return createPortal(
    <div className="dialog-backdrop" {...backdrop}>
      <div ref={dialogRef} tabIndex={-1} className="dialog dates-dialog" role="dialog" aria-modal="true" aria-labelledby="dates-title">
        <div className="dates__top">
          <h2 id="dates-title">Date</h2>
          <button type="button" className="icon-btn" aria-label="Close" onClick={onClose}>
            <Icon name="close" size={18} />
          </button>
        </div>
        <div className="dates__body">
          <div className="dates__quick" role="group" aria-label="Quick choices" ref={quickRef}>
            {QUICK.map((q) => {
              // Ticked while it's what the page shows and nothing else is being picked here.
              const on = !picking && current === q.when;
              return (
                <button key={q.label} type="button" className={on ? 'is-on' : undefined} aria-pressed={on} onClick={() => (current === q.when ? onClose() : onPick(q.when))}>
                  <span>{q.label}</span>
                  {on && <Icon name="check" size={14} />}
                </button>
              );
            })}
          </div>
          <div className="dates__month">
            <div className="dialog__head">
              <h2>
                {head.up ? (
                  <button type="button" className="dates__title" aria-label={`${head.title}. ${head.up}`} title={head.up} onClick={() => setView(view === 'days' ? 'months' : 'years')}>
                    {head.title}
                    <Icon name="down" size={16} />
                  </button>
                ) : (
                  head.title
                )}
              </h2>
              <button type="button" className="icon-btn" aria-label={`Previous ${head.unit}`} onClick={() => setMonth(addMonths(month, -head.step))}>
                <Icon name="left" />
              </button>
              <button type="button" className="icon-btn" aria-label={`Next ${head.unit}`} onClick={() => setMonth(addMonths(month, head.step))}>
                <Icon name="right" />
              </button>
            </div>
            {view === 'months' && (
              <div className="dates-pick" role="group" aria-label={`Months of ${year}`}>
                {Array.from({ length: 12 }, (_, i) => {
                  const key = `${year}-${String(i + 1).padStart(2, '0')}`;
                  const cls = ['dates-pick__item', key === thisMonth && 'is-today', key === month && 'is-current', touches(`${key}-01`, `${key}-31`) && 'in-range']
                    .filter(Boolean)
                    .join(' ');
                  return (
                    <button
                      key={key}
                      type="button"
                      className={cls}
                      aria-label={`${formatMonth(key)}${writtenIn.has(key) ? ', has entries' : ''}`}
                      onClick={() => {
                        setMonth(key);
                        setView('days');
                      }}
                    >
                      {parseDateKey(`${key}-01`).toLocaleDateString(undefined, { month: 'short' })}
                      {writtenIn.has(key) && <span className="dates__dot" />}
                    </button>
                  );
                })}
              </div>
            )}
            {view === 'years' && (
              <div className="dates-pick" role="group" aria-label="Years">
                {Array.from({ length: YEARS_SHOWN }, (_, i) => {
                  const y = String(firstYear + i);
                  const cls = ['dates-pick__item', y === today.slice(0, 4) && 'is-today', y === String(year) && 'is-current', touches(`${y}-01-01`, `${y}-12-31`) && 'in-range']
                    .filter(Boolean)
                    .join(' ');
                  return (
                    <button
                      key={y}
                      type="button"
                      className={cls}
                      aria-label={`${y}${writtenIn.has(y) ? ', has entries' : ''}`}
                      onClick={() => {
                        setMonth(`${y}${month.slice(4)}`);
                        setView('months');
                      }}
                    >
                      {y}
                      {writtenIn.has(y) && <span className="dates__dot" />}
                    </button>
                  );
                })}
              </div>
            )}
            <div className="dates" hidden={view !== 'days'} role="grid" aria-label={formatMonth(month)} ref={gridRef} onKeyDown={onGridKey} onMouseLeave={() => setHover(null)}>
              {grid.slice(0, 7).map((d) => (
                <div className="dates__weekday" key={d} role="columnheader">
                  {parseDateKey(d).toLocaleDateString(undefined, { weekday: 'narrow' })}
                </div>
              ))}
              {grid.map((d) => {
                const inRange = lo !== null && hi !== null && d >= lo && d <= hi;
                const cls = [
                  'dates__day',
                  monthKey(d) !== month && 'is-outside',
                  d === today && 'is-today',
                  inRange && 'in-range',
                  d === lo && 'is-start',
                  d === hi && 'is-end',
                  // The day a length is measured from, ringed inside the range.
                  spanned && d === start && 'is-anchor',
                ]
                  .filter(Boolean)
                  .join(' ');
                return (
                  <button
                    key={d}
                    type="button"
                    className={cls}
                    data-day={d}
                    aria-pressed={inRange}
                    aria-label={`${parseDateKey(d).toLocaleDateString(undefined, { weekday: 'long', month: 'long', day: 'numeric' })}${written.has(d) ? ', has entries' : ''}`}
                    // Only the day with focus, or the picked one, is a Tab stop; the arrow keys move between days.
                    tabIndex={d === (focusDay ?? start ?? today) ? 0 : -1}
                    onClick={() => choose(d)}
                    onMouseEnter={() => setHover(d)}
                  >
                    <span className="dates__num">{Number(d.slice(8))}</span>
                    {written.has(d) && <span className="dates__dot" />}
                  </button>
                );
              })}
            </div>
            {view === 'days' && !spanning && (
              <button type="button" className="dates__length" onClick={openLength}>
                Set a length…
              </button>
            )}
            {start && span && view === 'days' && spanning && (
              // Reads as a sentence: "2 weeks ending Nov 9". Changing any part sets the days from the picked one.
              <div className="dates__span is-on" role="group" aria-label="Length from the picked day">
                <span className="dates__count">
                  <button type="button" className="icon-btn" aria-label="Fewer" disabled={count <= 1} onClick={() => changeSpan(() => setCount(Math.max(1, count - 1)))}>
                    −
                  </button>
                  <input
                    type="number"
                    inputMode="numeric"
                    min={1}
                    max={MAX_COUNT}
                    aria-label="How many"
                    // Selected on focus, so typing replaces the number.
                    onFocus={(e) => e.target.select()}
                    value={count}
                    onChange={(e) => {
                      const n = Math.round(Number(e.target.value));
                      if (n >= 1) changeSpan(() => setCount(Math.min(MAX_COUNT, n)));
                    }}
                  />
                  <button type="button" className="icon-btn" aria-label="More" disabled={count >= MAX_COUNT} onClick={() => changeSpan(() => setCount(Math.min(MAX_COUNT, count + 1)))}>
                    +
                  </button>
                </span>
                <select aria-label="Unit" value={unit} onChange={(e) => changeSpan(() => setUnit(e.target.value as SpanUnit))}>
                  {UNITS.map((u) => (
                    <option key={u} value={u}>
                      {count === 1 ? u : `${u}s`}
                    </option>
                  ))}
                </select>
                <select aria-label="Which side of the day" value={span.side} onChange={(e) => changeSpan(() => setSide(e.target.value as SpanSide))}>
                  {(Object.keys(SIDE_LABEL) as SpanSide[]).map((s) => (
                    <option key={s} value={s}>
                      {SIDE_LABEL[s]}
                    </option>
                  ))}
                </select>
                <span className="dates__anchor">{shortDay(start, today)}</span>
                <button type="button" className="icon-btn" aria-label="No length: pick the days" title="Pick the days instead" onClick={() => setSpanning(false)}>
                  <Icon name="close" size={14} />
                </button>
              </div>
            )}
          </div>
        </div>
        <div className="note-sheet__bar dates__foot">
          <p className="dates__summary" aria-live="polite">
            {summary}
          </p>
          <button type="button" className="btn" onClick={onClose}>
            Cancel
          </button>
          <button type="button" className="btn btn--primary" disabled={!chosen} onClick={() => chosen && onPick(chosen)}>
            Apply
          </button>
        </div>
      </div>
    </div>,
    document.body,
  );
}
