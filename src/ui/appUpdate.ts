import { useSyncExternalStore } from 'react';
import { registerSW } from 'virtual:pwa-register';
import { flushActiveTelegramStorage } from '../telegram/status';
import { APP_VERSION } from './reportDetails';

const UPDATE_EVERY_MS = 30 * 60_000;
const INSTALL_WAIT_MS = 15_000;
const CONTROLLER_WAIT_MS = 3_000;
const FLUSH_WAIT_MS = 1_500;

export type AppUpdateStep = 'idle' | 'checking' | 'downloading' | 'available' | 'applying' | 'up-to-date' | 'unsupported' | 'offline' | 'error';

export interface AppUpdateState {
  step: AppUpdateStep;
  message: string | null;
}

const AVAILABLE: AppUpdateState = { step: 'available', message: 'A new version is ready.' };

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
let swInitialized = false;
let applying = false;
let activeOnAvailable: (() => void) | null = null;
const listeners = new Set<() => void>();

function setState(next: AppUpdateState) {
  if (state.step === next.step && state.message === next.message) return;
  state = next;
  for (const fn of listeners) fn();
}

function subscribe(fn: () => void): () => void {
  listeners.add(fn);
  return () => {
    listeners.delete(fn);
  };
}

const getSnapshot = () => state;

export function useAppUpdate(): AppUpdateState {
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}

async function getRegistration(): Promise<SwRegistrationLike | undefined> {
  if (registered) return registered;
  if (typeof navigator === 'undefined') return undefined;
  try {
    return await navigator.serviceWorker?.getRegistration();
  } catch {
    return undefined;
  }
}

/** Waits until an installing service worker leaves the `installing` state (or `timeoutMs` elapses). */
function waitForInstalling(worker: SwWorkerLike | null | undefined, timeoutMs = INSTALL_WAIT_MS): Promise<void> {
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
  });
}

/** Runs `fn` capped at `timeoutMs`, swallowing errors and clearing the timeout once settled. */
async function settleWithin(fn: () => Promise<void>, timeoutMs: number): Promise<void> {
  let timer: ReturnType<typeof globalThis.setTimeout> | undefined;
  try {
    await Promise.race([
      Promise.resolve().then(fn).catch(() => undefined),
      new Promise<void>((done) => {
        timer = globalThis.setTimeout(done, timeoutMs);
      }),
    ]);
  } finally {
    if (timer !== undefined) globalThis.clearTimeout(timer);
  }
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
  const reg = opts.registration;
  // An already-downloaded update can be applied immediately even while offline.
  if (reg?.waiting) return AVAILABLE;
  if (!opts.online) {
    return { step: 'offline', message: 'Connect to the internet to check for updates.' };
  }
  if (!reg) {
    return {
      step: 'unsupported',
      message:
        opts.version === 'dev'
          ? 'Development build — reload the page to pick up changes.'
          : 'Updates load automatically when you refresh the page.',
    };
  }
  try {
    await reg.update();
    const installing = reg.installing;
    await waitForInstalling(installing, opts.installWaitMs);
    if (reg.waiting) return AVAILABLE;
    if (installing?.state === 'installing' || reg.installing) {
      return { step: 'downloading', message: 'Update is still downloading. Try again in a moment.' };
    }
    if (installing?.state === 'redundant') {
      return { step: 'error', message: "Couldn't install the update. Try again." };
    }
    return { step: 'up-to-date', message: "You're on the latest version." };
  } catch {
    return { step: 'error', message: "Couldn't check for updates. Try again." };
  }
}

/**
 * Activates the newest build cleanly and reloads the page.
 * Keeps `applying = true` until `reload` actually fires (via `controllerchange` or the fallback timer)
 * so rapid clicks cannot dispatch duplicate `SKIP_WAITING` messages or reloads.
 */
export async function applyAppUpdate({
  registration,
  flush = flushActiveTelegramStorage,
  reload = () => location.reload(),
  onControllerChange,
  controllerWaitMs = CONTROLLER_WAIT_MS,
}: {
  registration?: SwRegistrationLike;
  flush?: () => Promise<void>;
  reload?: () => void;
  onControllerChange?: (cb: () => void) => void;
  controllerWaitMs?: number;
} = {}): Promise<void> {
  if (applying) return;
  applying = true;
  setState({ step: 'applying', message: 'Updating…' });

  let cleanupControllerChange: (() => void) | undefined;
  let fallbackTimer: ReturnType<typeof globalThis.setTimeout> | undefined;
  let reloaded = false;
  const triggerReload = () => {
    if (reloaded) return;
    reloaded = true;
    if (fallbackTimer !== undefined) globalThis.clearTimeout(fallbackTimer);
    cleanupControllerChange?.();
    applying = false;
    reload();
  };

  try {
    const reg = registration ?? (await getRegistration());
    // Flush any buffered @mtcute IndexedDB state (e.g. dc_main) before the service worker reloads the page.
    await settleWithin(flush, FLUSH_WAIT_MS);
    // On back-to-back deploys, wait for any still-installing worker before activating `waiting` so we jump straight
    // to the newest build instead of reloading onto an intermediate one and evicting the newer precache.
    await waitForInstalling(reg?.installing);
    const waiting = reg?.waiting;
    if (waiting) {
      if (onControllerChange) {
        onControllerChange(triggerReload);
      } else {
        navigator.serviceWorker?.addEventListener('controllerchange', triggerReload, { once: true });
        cleanupControllerChange = () => navigator.serviceWorker?.removeEventListener('controllerchange', triggerReload);
      }
      waiting.postMessage({ type: 'SKIP_WAITING' });
      // `applying` stays true until `triggerReload` fires via `controllerchange` or this fallback timer.
      fallbackTimer = globalThis.setTimeout(triggerReload, controllerWaitMs);
    } else {
      triggerReload();
    }
  } catch {
    triggerReload();
  }
}

/** Manually checks for a newer web build (called from Settings → App version). */
export async function checkForAppUpdates(): Promise<void> {
  if (state.step === 'checking' || state.step === 'applying') return;
  setState({ step: 'checking', message: null });
  const reg = await getRegistration();
  setState(
    await resolveUpdateCheck({
      online: typeof navigator === 'undefined' ? true : navigator.onLine,
      version: APP_VERSION,
      registration: reg,
    }),
  );
}

/** Fetches the newest version and opens it, for someone who can't wait to be told of it. */
export async function updateNow(): Promise<void> {
  await checkForAppUpdates();
  await applyAppUpdate();
}

/**
 * Registers the PWA service worker once, polls for updates every 30 minutes and on tab focus,
 * and notifies `onAvailable` when a new build is ready to activate.
 */
export function startAppUpdates(onAvailable: () => void): () => void {
  activeOnAvailable = onAvailable;

  const look = () => {
    if (document.visibilityState === 'visible' && navigator.onLine && registered && !registered.installing) {
      void registered.update().catch(() => undefined);
    }
  };

  if (!swInitialized) {
    swInitialized = true;
    registerSW({
      onNeedRefresh: () => {
        setState(AVAILABLE);
        activeOnAvailable?.();
      },
      onRegisteredSW: (_url, registration) => {
        registered = registration;
        if (registration?.waiting) setState(AVAILABLE);
      },
    });
  }

  // Browsers only check for a new service worker on navigation, so long-lived tabs or installed PWAs would
  // otherwise run an old build for days. Poll every half hour and whenever the tab becomes visible again.
  const pollTimer = window.setInterval(look, UPDATE_EVERY_MS);
  document.addEventListener('visibilitychange', look);

  return () => {
    if (activeOnAvailable === onAvailable) activeOnAvailable = null;
    window.clearInterval(pollTimer);
    document.removeEventListener('visibilitychange', look);
  };
}
