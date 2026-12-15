import { useSyncExternalStore } from 'react';
import { registerSW } from 'virtual:pwa-register';
import { flushActiveTelegramStorage } from '../telegram/status';
import { APP_VERSION } from './reportDetails';

const UPDATE_EVERY_MS = 30 * 60_000;
const INSTALL_WAIT_MS = 15_000;
const CONTROLLER_WAIT_MS = 3_000;
const FLUSH_WAIT_MS = 1_500;

export type AppUpdateStep = 'idle' | 'checking' | 'available' | 'up-to-date' | 'unsupported' | 'offline' | 'error';

export interface AppUpdateState {
  step: AppUpdateStep;
  message: string | null;
}

/** Minimal surface of `ServiceWorker` / `ServiceWorkerRegistration` needed for update checks and tests. */
export interface SwWorkerLike {
  state: string;
  addEventListener: (type: 'statechange', listener: () => void) => void;
  removeEventListener: (type: 'statechange', listener: () => void) => void;
  postMessage: (msg: unknown) => void;
}

export interface SwRegistrationLike {
  installing: SwWorkerLike | null;
  waiting: SwWorkerLike | null;
  update: () => Promise<unknown>;
}

let state: AppUpdateState = { step: 'idle', message: null };
let registered: SwRegistrationLike | undefined;
const listeners = new Set<() => void>();

function setState(next: AppUpdateState) {
  if (state.step === next.step && state.message === next.message) return;
  state = next;
  for (const fn of listeners) fn();
}

function subscribe(fn: () => void): () => void {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

export function useAppUpdate(): AppUpdateState {
  return useSyncExternalStore(subscribe, () => state, () => state);
}

/** Waits until an installing service worker leaves the `installing` state (or `timeoutMs` elapses). */
export function waitForInstalling(worker: SwWorkerLike | null | undefined, timeoutMs = INSTALL_WAIT_MS): Promise<void> {
  if (!worker || worker.state !== 'installing') return Promise.resolve();
  return new Promise<void>((done) => {
    let finished = false;
    const finish = () => {
      if (finished) return;
      finished = true;
      globalThis.clearTimeout(timer);
      worker.removeEventListener('statechange', settled);
      done();
    };
    const settled = () => {
      if (worker.state !== 'installing') finish();
    };
    const timer = globalThis.setTimeout(finish, timeoutMs);
    worker.addEventListener('statechange', settled);
    settled();
  });
}

/**
 * Checks a service worker registration for a newer build and returns the resulting UI state.
 * Pure against injected registration/environment so it can be unit-tested in Node.
 */
export async function resolveUpdateCheck(opts: {
  online: boolean;
  version: string;
  registration: SwRegistrationLike | undefined;
  installWaitMs?: number;
}): Promise<AppUpdateState> {
  if (!opts.online) {
    return { step: 'offline', message: 'Connect to the internet to check for updates.' };
  }
  const reg = opts.registration;
  if (!reg) {
    return {
      step: 'unsupported',
      message:
        opts.version === 'dev'
          ? 'Development build — reload the page to pick up changes.'
          : 'Updates load automatically when you refresh the page.',
    };
  }
  if (reg.waiting) {
    return { step: 'available', message: 'A new version is ready.' };
  }
  try {
    await reg.update();
    if (reg.installing) {
      await waitForInstalling(reg.installing, opts.installWaitMs);
    }
    if (reg.waiting) {
      return { step: 'available', message: 'A new version is ready.' };
    }
    return { step: 'up-to-date', message: "You're on the latest version." };
  } catch {
    return { step: 'error', message: "Couldn't check for updates. Try again." };
  }
}

/**
 * Takes the newest version in one go: flushes Telegram storage, waits for any installing worker,
 * tells the waiting worker to skip waiting, and reloads once it takes control.
 */
export async function applyAppUpdate(opts?: {
  registration?: SwRegistrationLike;
  flush?: () => Promise<void>;
  reload?: () => void;
  onControllerChange?: (cb: () => void) => void;
}): Promise<void> {
  const flush = opts?.flush ?? flushActiveTelegramStorage;
  const doReloadFn = opts?.reload ?? (() => location.reload());
  const reg = opts?.registration ?? registered ?? (await navigator.serviceWorker?.getRegistration().catch(() => undefined));

  // Flush any buffered @mtcute IndexedDB state (e.g. dc_main) before the service worker reloads the page.
  await Promise.race([flush(), new Promise<void>((done) => globalThis.setTimeout(done, FLUSH_WAIT_MS))]);
  if (reg?.installing) {
    await waitForInstalling(reg.installing);
  }
  const waiting = reg?.waiting;
  if (waiting) {
    let reloaded = false;
    const doReload = () => {
      if (reloaded) return;
      reloaded = true;
      doReloadFn();
    };
    if (opts?.onControllerChange) {
      opts.onControllerChange(doReload);
    } else {
      navigator.serviceWorker?.addEventListener('controllerchange', doReload, { once: true });
    }
    waiting.postMessage({ type: 'SKIP_WAITING' });
    globalThis.setTimeout(doReload, CONTROLLER_WAIT_MS);
  } else {
    doReloadFn();
  }
}

/** Manually checks for a newer web build (called from Settings → App version). */
export async function checkForAppUpdates(): Promise<AppUpdateState> {
  if (state.step === 'checking') return state;
  setState({ step: 'checking', message: null });
  const reg = registered ?? (typeof navigator !== 'undefined' ? await navigator.serviceWorker?.getRegistration().catch(() => undefined) : undefined);
  const next = await resolveUpdateCheck({
    online: typeof navigator === 'undefined' ? true : navigator.onLine,
    version: APP_VERSION,
    registration: reg,
  });
  setState(next);
  return next;
}

/**
 * Registers the PWA service worker, polls for updates every 30 minutes and on tab focus,
 * and notifies `onAvailable` when a new build is ready to activate.
 */
export function startAppUpdates(onAvailable: () => void): () => void {
  let active = true;
  let pollTimer: number | undefined;
  let stopVisibility: (() => void) | undefined;

  registerSW({
    onNeedRefresh: () => {
      if (!active) return;
      setState({ step: 'available', message: 'A new version is ready.' });
      onAvailable();
    },
    // The browser looks for a new version only when the app is opened, so an open tab or the installed app ran an
    // old one for days, fixes and all, never offering Reload. It looks every half hour, and on coming back to it.
    onRegisteredSW: (_url, registration) => {
      if (!active) return;
      registered = registration;
      if (!registration) return;
      if (registration.waiting) {
        setState({ step: 'available', message: 'A new version is ready.' });
      }
      const look = () => {
        if (document.visibilityState === 'visible' && navigator.onLine && !registration.installing) {
          void registration.update().catch(() => undefined);
        }
      };
      pollTimer = window.setInterval(look, UPDATE_EVERY_MS);
      document.addEventListener('visibilitychange', look);
      stopVisibility = () => document.removeEventListener('visibilitychange', look);
    },
  });

  return () => {
    active = false;
    if (pollTimer !== undefined) window.clearInterval(pollTimer);
    stopVisibility?.();
  };
}
