import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { BrowserRouter } from 'react-router';
import { App } from './ui/App';
import { CrashScreen } from './ui/CrashScreen';
import './ui/styles.css';
import { startTrail } from './state/trail';
import { startClientTelemetry } from './state/telemetry';
import { startReportKeys } from './ui/reportKeys';
import { installEarlyBackStackPopGuard } from './ui/backStack';

const PRELOAD_RECOVER_KEY = 'notes-app:preload-recover';
const PRELOAD_COOLDOWN_MS = 60_000;

// When a lazy-loaded route chunk vanishes after a new deploy while the tab stayed open, reload cleanly once
// (activating any waiting service worker first) instead of failing with a chunk load error.
window.addEventListener('vite:preloadError', (event) => {
  let last = 0;
  try {
    last = Number(sessionStorage.getItem(PRELOAD_RECOVER_KEY) || 0);
  } catch {
    // Ignore restricted storage.
  }
  if (last && Date.now() - last < PRELOAD_COOLDOWN_MS) return;
  event.preventDefault();
  try {
    sessionStorage.setItem(PRELOAD_RECOVER_KEY, String(Date.now()));
  } catch {
    // Ignore restricted storage.
  }
  void (async () => {
    let reloaded = false;
    const doReload = () => {
      if (reloaded) return;
      reloaded = true;
      location.reload();
    };
    try {
      if ('serviceWorker' in navigator) {
        const reg = await navigator.serviceWorker.getRegistration();
        if (reg?.waiting) {
          navigator.serviceWorker.addEventListener('controllerchange', doReload, { once: true });
          reg.waiting.postMessage({ type: 'SKIP_WAITING' });
          window.setTimeout(doReload, 3_000);
          return;
        }
      }
    } catch {
      // Fall through to reload.
    }
    doReload();
  })();
});

startTrail();
startClientTelemetry();
startReportKeys();
// Register the Space-scoped popstate guard before BrowserRouter attaches its own listener on window.
installEarlyBackStackPopGuard();

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <CrashScreen>
      {/* Keep route updates synchronous with window.history so rapid space switching never commits a stale intermediate transition. */}
      <BrowserRouter useTransitions={false}>
        <App />
      </BrowserRouter>
    </CrashScreen>
  </StrictMode>,
);

(window as Window & { __NOTES_BOOTED__?: boolean }).__NOTES_BOOTED__ = true;
try {
  sessionStorage.removeItem('notes-app:boot-recover');
} catch {
  // Ignore restricted storage.
}
