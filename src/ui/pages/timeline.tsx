import { useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type KeyboardEvent as ReactKeyboardEvent, type PointerEvent as ReactPointerEvent } from 'react';
import { Link, useSearchParams } from 'react-router';
import { permissions } from '../../domain/access';
import { endPatch, placeIn, todoSpan, type Span } from '../../domain/calendar';
import { displayTitle } from '../../domain/content';
import { addDays, formatDate, formatDay, formatRange, isDateKey, parseDateKey, relativeDayInSentence } from '../../domain/dates';
import { count } from '../../domain/plural';
import { isNarrowed } from '../../domain/stream';
import { useCards, useServices, useToday } from '../../state/CardsContext';
import { Empty, Page } from '../components';
import { composing } from '../composing';
import { firstDayOfWeek } from '../DatesDialog';
import { colorClass } from '../EntryStyle';
import { FilterBar, LayoutMenu, SpaceMenuFor, useJournalFilter, useSpaceTitle } from '../FilterPanel';
import { datedParams, datedPath } from '../paths';
import { useMediaQuery } from '../useMediaQuery';
import { useUndo } from '../useUndo';
import { usePermissions, useViewOnly } from '../viewOnly';
import { dateNav, useDatedTodos, useMoveTodo, useOpenCard } from './calendar';
import { usePageSearch } from '../PageSearch';

type TimelineZoom = 'compact' | 'standard' | 'wide';
/** How wide a day is, in pixels, at each zoom level. */
const ZOOM_WIDTHS: Record<TimelineZoom, number> = { compact: 24, standard: 34, wide: 48 };
const ZOOM_OPTIONS: readonly { id: TimelineZoom; label: string }[] = [
  { id: 'compact', label: 'Compact' },
  { id: 'standard', label: 'Standard' },
  { id: 'wide', label: 'Wide' },
];
/** Only label bars at least this wide so inline titles don't truncate mid-word; shorter bars are named by their row. */
const MIN_BAR_LABEL_PX = 150;
/** How many days the timeline shows, and how far the arrows move it. */
const LENGTH = 56;
const STEP = 14;

/** The first day of the week a date is in. */
function weekOf(day: string): string {
  const offset = (parseDateKey(day).getDay() - firstDayOfWeek() + 7) % 7;
  return addDays(day, -offset);
}

type Handle = 'move' | 'start' | 'end';

interface Drag {
  id: string;
  handle: Handle;
  days: number;
}

/** A phone's width, where the range label drops cross-year digits to fit. Keep in sync with the `.timeline` rules in styles.css. */
const NARROW_TIMELINE = '(max-width: 639px)';

/**
 * Todos as bars on a run of weeks: one row each, from its start date to its due date, or a short bar on the day it
 * has. A bar is dragged to move both dates, or by an end to change one; with the keyboard, the arrow keys move it a
 * day and Shift with them moves its due date. Its name opens it. The arrows in the title bar move two weeks at a
 * time, and the address keeps where it starts (`?from=2026-11-16`).
 */
export function TimelinePage() {
  const narrow = useMediaQuery(NARROW_TIMELINE);
  const { index, repo } = useCards();
  const { latest } = useServices();
  const today = useToday();
  const may = usePermissions();
  const viewOnly = useViewOnly();
  const viewOnlyRef = useRef(viewOnly);
  viewOnlyRef.current = viewOnly;
  const { said } = useUndo();
  const move = useMoveTodo();
  const open = useOpenCard();
  const filter = useJournalFilter();
  // Search, as the journal's: the todos with the words typed (since 2026-12-05).
  const search = usePageSearch({ placeholder: 'Search todos' });
  const [showDone, setShowDone] = useState(false);
  const [zoom, setZoom] = useState<TimelineZoom>('standard');
  const dayWidth = ZOOM_WIDTHS[zoom];
  const all = useDatedTodos(filter, search.found);
  const [params, setParams] = useSearchParams();
  const param = params.get('from');
  const from = param && isDateKey(param) ? param : addDays(weekOf(today), -7);
  const days = useMemo(() => Array.from({ length: LENGTH }, (_, i) => addDays(from, i)), [from]);
  const dayCells = useMemo(
    () =>
      days.map((d) => {
        const date = parseDateKey(d);
        return {
          key: d,
          monthKey: d.slice(0, 7),
          dayNum: date.getDate(),
          monthLabel: formatDate(date, { month: 'short' }),
          weekday: formatDate(date, { weekday: 'narrow' }),
          weekend: date.getDay() === 0 || date.getDay() === 6,
        };
      }),
    [days],
  );
  // Group contiguous days by month so each month's abbreviation sticks visibly at the left edge when scrolling.
  const monthRuns = useMemo(() => {
    const runs: { key: string; label: string; cells: typeof dayCells }[] = [];
    for (const cell of dayCells) {
      const last = runs.at(-1);
      if (last && last.key === cell.monthKey) last.cells.push(cell);
      else runs.push({ key: cell.monthKey, label: cell.monthLabel, cells: [cell] });
    }
    return runs;
  }, [dayCells]);
  const todayIndex = useMemo(() => days.indexOf(today), [days, today]);
  const placed = useMemo(
    () =>
      all.flatMap((span) => {
        const place = placeIn(days, span);
        return place ? [{ span, ...place }] : [];
      }),
    [all, days],
  );
  const doneCount = useMemo(() => placed.filter((r) => r.span.card.status === 'done').length, [placed]);
  const includeDone = showDone || filter.status === 'done';
  const rows = useMemo(() => (includeDone ? placed : placed.filter((r) => r.span.card.status !== 'done')), [placed, includeDone]);
  // Other weeks keep the filter.
  const go = (day: string) => setParams(datedParams(filter, { from: day }), { replace: true });
  const nav = dateNav({
    label: formatRange(days[0], days[days.length - 1], today, { compact: narrow }),
    earlier: 'Two weeks earlier',
    later: 'Two weeks later',
    onEarlier: () => go(addDays(from, -STEP)),
    onLater: () => go(addDays(from, STEP)),
    onToday: () => go(addDays(weekOf(today), -7)),
    extra: (
      <div className="timeline__controls">
        <div className="segmented timeline__zoom" role="group" aria-label="Timeline zoom">
          {ZOOM_OPTIONS.map((opt) => (
            <button key={opt.id} type="button" aria-pressed={zoom === opt.id} onClick={() => setZoom(opt.id)}>
              {opt.label}
            </button>
          ))}
        </div>
        {filter.status !== 'done' && doneCount > 0 && (
          <button
            type="button"
            className={`btn btn--quiet timeline__done-toggle${showDone ? ' is-active' : ''}`}
            aria-pressed={showDone}
            onClick={() => setShowDone((v) => !v)}
          >
            {showDone ? `Hide done (${doneCount})` : `Show done (${doneCount})`}
          </button>
        )}
      </div>
    ),
  });
  const [drag, setDrag] = useState<Drag | null>(null);
  const scroller = useRef<HTMLDivElement>(null);
  const stopDragRef = useRef<(() => void) | null>(null);
  useEffect(() => () => stopDragRef.current?.(), []);

  // Opened or zoomed, keep today in sight (up to a week in from the left on wide screens, ~1/3 across on mobile).
  useLayoutEffect(() => {
    const el = scroller.current;
    if (!el || todayIndex < 0 || !el.clientWidth) return;
    const cornerW = el.querySelector<HTMLElement>('.timeline__corner')?.offsetWidth || (narrow ? 156 : 240); // fallback matching --names in styles.css
    const visibleDays = Math.max(1, (el.clientWidth - cornerW) / dayWidth);
    const leadDays = Math.min(7, Math.floor(visibleDays / 3));
    el.scrollLeft = Math.max(0, (todayIndex - leadDays) * dayWidth);
  }, [from, dayWidth, todayIndex, narrow]);

  const change = (span: Span, handle: Handle, n: number) => {
    if (!n || viewOnlyRef.current) return;
    const { index: liveIndex, vaults: liveVaults, locked: liveLocked, shared: liveShared } = latest();
    const current = liveIndex.byId.get(span.card.id);
    if (!current || current.type !== 'todo' || current.deleted || liveLocked.has(current.vaultId)) return;
    if (!permissions(current, liveVaults, liveShared).edit) return;
    if (handle === 'move') return move(current.id, n);
    const liveSpan = todoSpan(current);
    if (!liveSpan) return;
    const patch = endPatch(liveSpan, handle, n);
    const startUnchanged = patch.start === undefined || (current.start ?? null) === patch.start;
    const dueUnchanged = patch.due === undefined || current.due === patch.due;
    if (startUnchanged && dueUnchanged) return;
    const action = repo.action();
    void repo.update(current.id, patch);
    const what = handle === 'start' ? (patch.start ? `Starts ${relativeDayInSentence(patch.start, today)}` : 'No start date') : `Due ${relativeDayInSentence(patch.due!, today)}`;
    said(`${what}: ${displayTitle(current)}`, action);
  };

  const startDrag = (e: ReactPointerEvent, span: Span, handle: Handle) => {
    if (e.button !== 0 || !may(span.card).edit) return;
    e.preventDefault();
    e.stopPropagation();
    const x0 = e.clientX;
    let moved = false;
    const cleanup = () => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      window.removeEventListener('pointercancel', onUp);
      window.removeEventListener('blur', cleanup);
      window.removeEventListener('keydown', onEsc, true);
      stopDragRef.current = null;
      setDrag(null);
    };
    const onEsc = (ev: KeyboardEvent) => {
      if (ev.key !== 'Escape' || composing(ev)) return;
      ev.preventDefault();
      ev.stopImmediatePropagation();
      cleanup();
    };
    const onMove = (ev: PointerEvent) => {
      if (ev.pointerId !== e.pointerId) return;
      if (Math.abs(ev.clientX - x0) > 3) moved = true;
      const nextDays = Math.round((ev.clientX - x0) / dayWidth);
      setDrag((prev) => (prev?.id === span.card.id && prev.handle === handle && prev.days === nextDays ? prev : { id: span.card.id, handle, days: nextDays }));
    };
    const onUp = (ev: PointerEvent) => {
      if (ev.pointerId !== e.pointerId) return;
      cleanup();
      const n = Math.round((ev.clientX - x0) / dayWidth);
      if (ev.type === 'pointerup' && moved) change(span, handle, n);
      else if (ev.type === 'pointerup' && handle === 'move') open(span.card);
    };
    stopDragRef.current?.();
    stopDragRef.current = cleanup;
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
    window.addEventListener('pointercancel', onUp);
    window.addEventListener('blur', cleanup);
    window.addEventListener('keydown', onEsc, true);
  };

  const onKey = (e: ReactKeyboardEvent, span: Span) => {
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      return open(span.card);
    }
    const step = e.key === 'ArrowLeft' ? -1 : e.key === 'ArrowRight' ? 1 : 0;
    if (!step || !may(span.card).edit) return;
    e.preventDefault();
    change(span, e.shiftKey ? 'end' : 'move', step);
  };

  // Keeps the bar being dragged in step if the todo changes meanwhile (sync).
  useEffect(() => {
    if (drag && !index.byId.has(drag.id)) stopDragRef.current?.();
  }, [index, drag]);

  return (
    <Page
      className="page--wide"
      title={useSpaceTitle(filter, 'Timeline')}
      actions={
        <>
          {search.button}
          <SpaceMenuFor filter={filter} />
        </>
      }
      search={search.field}
      below={
        <>
          <FilterBar filter={filter} end={<LayoutMenu filter={filter} />} />
        </>
      }
    >
      {nav.row}
      <div ref={scroller} className="timeline" style={{ '--day': `${dayWidth}px` } as CSSProperties}>
        <div className="timeline__inner" style={{ width: `calc(var(--names) + ${LENGTH * dayWidth}px)` }}>
          <div className="timeline__head" aria-hidden="true">
            <span className="timeline__corner" />
            {monthRuns.map((run) => (
              <span key={run.key} className="timeline__month-group" style={{ width: run.cells.length * dayWidth }}>
                <span className="timeline__month">{run.label}</span>
                <span className="timeline__month-days">
                  {run.cells.map((cell) => (
                    <span key={cell.key} className={`timeline__day${cell.weekend ? ' is-weekend' : ''}${cell.key === today ? ' is-today' : ''}`}>
                      <span className="timeline__wd">{cell.weekday}</span>
                      <span className="timeline__day-num">{cell.dayNum}</span>
                    </span>
                  ))}
                </span>
              </span>
            ))}
          </div>
          <div className="timeline__body">
            <div className="timeline__grid" aria-hidden="true">
              {dayCells.map((cell) => (
                <span key={cell.key} className={cell.weekend ? 'timeline__col is-weekend' : 'timeline__col'} />
              ))}
            </div>
            {todayIndex >= 0 && <span className="timeline__now" style={{ left: `calc(var(--names) + ${(todayIndex + 0.5) * dayWidth}px)` }} />}
            {rows.map(({ span, at, length }) => {
              const todo = span.card;
              const title = displayTitle(todo);
              const range = (sep: string) => (span.from === span.to ? formatDay(span.to) : `${formatDay(span.from)}${sep}${formatDay(span.to)}`);
              const dateRange = range(' – ');
              const ariaDateRange = range(' to ');
              const dragging = drag?.id === todo.id ? drag : null;
              // While dragged, the bar shows where it would go.
              let left = at;
              let width = length;
              if (dragging?.handle === 'move') left += dragging.days;
              if (dragging?.handle === 'start') {
                const n = Math.min(dragging.days, length - 1);
                left += n;
                width -= n;
              }
              if (dragging?.handle === 'end') width = Math.max(1, width + dragging.days);
              const movable = may(todo).edit;
              const showLabel = width * dayWidth >= MIN_BAR_LABEL_PX;
              const cls = ['timeline__bar', colorClass(todo).trim(), todo.status === 'done' && 'is-done', todo.status === 'open' && todo.waiting && 'is-waiting', dragging && 'is-dragging', span.from < days[0] && 'is-cut-start', span.to > days[days.length - 1] && 'is-cut-end']
                .filter(Boolean)
                .join(' ');
              return (
                <div key={todo.id} className="timeline__row">
                  <button type="button" className={`timeline__name${todo.status === 'done' ? ' is-done' : ''}`} onClick={() => open(todo)}>
                    <span
                      className={`timeline__status${todo.status === 'done' ? ' is-done' : todo.waiting ? ' is-waiting' : ''}`}
                      aria-hidden="true"
                    />
                    <span className="timeline__name-text">{title}</span>
                  </button>
                  <div
                    className={cls}
                    role="button"
                    tabIndex={0}
                    aria-label={`${title}: ${ariaDateRange}${movable ? '. Arrow keys move it, Shift with them its due date' : ''}`}
                    title={`${title} · ${dateRange}`}
                    style={{ left: `calc(var(--names) + ${left * dayWidth + 2}px)`, width: `${width * dayWidth - 4}px` }}
                    onClick={!movable ? () => open(todo) : undefined}
                    onPointerDown={(e) => startDrag(e, span, 'move')}
                    onKeyDown={(e) => onKey(e, span)}
                  >
                    {movable && <span className="timeline__end timeline__end--start" onPointerDown={(e) => startDrag(e, span, 'start')} />}
                    {showLabel && <span className="timeline__label">{title}</span>}
                    {movable && <span className="timeline__end timeline__end--end" onPointerDown={(e) => startDrag(e, span, 'end')} />}
                  </div>
                </div>
              );
            })}
          </div>
        </div>
      </div>
      {rows.length === 0 &&
        (!includeDone && doneCount > 0 ? (
          <Empty>
            All {count(doneCount, 'dated todo')} in these weeks {doneCount === 1 ? 'is' : 'are'} done.{' '}
            <button type="button" className="link-btn" onClick={() => setShowDone(true)}>
              Show done
            </button>
          </Empty>
        ) : isNarrowed(filter) ? (
          <Empty>
            No todos in these weeks match the filters. <Link replace to={datedPath('/timeline', {}, params)}>Show all</Link>
          </Empty>
        ) : (
          <Empty>No todos with dates in these weeks. Give a todo a due date, and a start date for one that takes days.</Empty>
        ))}
    </Page>
  );
}
