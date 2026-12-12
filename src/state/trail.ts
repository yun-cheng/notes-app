import type { TrailStep } from '../domain/reports';

/**
 * What happened lately in this tab (pages opened, presses, requests that failed, errors), kept in memory only, to go
 * with a report when someone sends one. Never what's in the notes: pages lose their search words, presses are named by
 * what was pressed and not by what it says, and errors lose anything they quote.
 */

const KEEP = 60;
const steps: (Omit<TrailStep, 'ago'> & { at: number })[] = [];

export function note(kind: TrailStep['kind'], what: string, at = Date.now()) {
  // Said twice in a row (an error caught, then logged) is once.
  if (!what || (steps.at(-1)?.what === what && steps.at(-1)?.kind === kind)) return;
  // A request tried again and again keeps only its latest, so it can't push out everything else.
  const before = kind === 'request' ? steps.findIndex((s) => s.kind === kind && s.what === what) : -1;
  if (before >= 0) steps.splice(before, 1);
  steps.push({ at, kind, what: what.slice(0, 900) });
  if (steps.length > KEEP) steps.shift();
}

export const trail = (now = Date.now()): TrailStep[] => steps.map(({ at, kind, what }) => ({ ago: Math.max(0, Math.round((now - at) / 1000)), kind, what }));

/** An ID by its first letters: enough to see it's the same one again. */
const short = (id: string) => (id.length > 12 ? `${id.slice(0, 8)}…` : id);
const IDS = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi;
/** What a page's address may say: which filter, never the words looked for. */
const PLAIN = new Set(['type', 'status', 'has', 'when', 'tag', 'vault', 'sort', 'board', 'archived', 'template', 'across', 'settings', 'view']);

/** A page's address without search words, or the key in a public/invite link. */
export function plainPage(pathname: string, search = ''): string {
  if (/^\/s\//.test(pathname)) return '/s/…';
  if (/^\/join\//.test(pathname)) return '/join/…';
  const query = [...new URLSearchParams(search)].map(([k, v]) => `${k}=${PLAIN.has(k) ? short(v) : '…'}`);
  return pathname.split('/').map(short).join('/') + (query.length ? `?${query.join('&')}` : '');
}

/** A request's address: which one, never its query or invite token. */
export const plainRequest = (path: string) => {
  const clean = path.split('?')[0];
  if (/^\/join\//.test(clean)) return '/join/…';
  return clean.split('/').map(short).join('/');
};

/** An error's words without what they quote (a JSON error quotes the note it was reading), addresses' queries or emails. */
const plainWords = (words: string) =>
  words
    .replace(/["“][^\n]*["”]/g, '"…"')
    .replace(/\?\S+/g, '?…')
    .replace(/[^\s@]+@[^\s@]+\.[^\s@]+/g, '…@…')
    .replace(IDS, short);

/** An error in short: its name and words, and where in the code it came from. */
export function plainError(error: unknown): string {
  if (!(error instanceof Error)) return typeof error === 'string' ? plainWords(error).slice(0, 300) : '';
  const origin = typeof location === 'undefined' ? '' : location.origin;
  const at = (error.stack ?? '')
    .split('\n')
    .filter((l) => /:\d+:\d+\)?$/.test(l))
    .slice(0, 6)
    .map((l) => l.trim().replaceAll(origin, '').replace(/\?[^:)]*/g, ''));
  return [`${error.name}: ${plainWords(error.message).slice(0, 300)}`, ...at].join('\n');
}

/** What was pressed, as the code names it: `button.sync-badge`. A button without a name of its own goes by what it's in. */
function pressed(target: EventTarget | null): string {
  const el = target instanceof Element ? target.closest('button, a, summary, select, input, textarea, [role="button"], [contenteditable="true"]') : null;
  if (!el || el.closest('.report')) return '';
  const name = (e: Element) => e.tagName.toLowerCase() + [...e.classList].map((c) => `.${c}`).join('');
  return el.classList.length || !el.parentElement ? name(el) : `${name(el.parentElement)} > ${name(el)}`;
}

let started = false;

/** Starts keeping it, once, as the app opens. */
export function startTrail() {
  if (started) return;
  started = true;
  document.addEventListener('click', (e) => note('press', pressed(e.target)), true);
  document.addEventListener(
    'keydown',
    (e) => {
      if ((e.metaKey || e.ctrlKey) && !e.repeat && e.key.length === 1) note('press', `keys ${e.metaKey ? '⌘' : 'Ctrl '}${e.shiftKey ? '⇧' : ''}${e.key.toUpperCase()}`);
    },
    true,
  );
  window.addEventListener('error', (e) => {
    // The browser's own note that it laid something out twice: nothing went wrong.
    if (!/ResizeObserver loop/.test(e.message)) note('error', plainError(e.error ?? e.message));
  });
  window.addEventListener('unhandledrejection', (e) => note('error', plainError(e.reason)));
  // What the app catches and logs. Only words and errors: anything else handed to it could hold a note.
  const log = console.error;
  console.error = (...args: unknown[]) => {
    log(...args);
    const error = args.find((a) => a instanceof Error);
    const words = typeof args[0] === 'string' ? plainWords(args[0]).slice(0, 200) : '';
    note('error', [words, plainError(error)].filter(Boolean).join(': '));
  };
}
