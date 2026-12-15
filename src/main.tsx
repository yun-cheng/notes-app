import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { BrowserRouter } from 'react-router';
import { App } from './ui/App';
import { CrashScreen } from './ui/CrashScreen';
import './ui/styles.css';
import { startTrail } from './state/trail';
import { startClientTelemetry } from './state/telemetry';
import { startReportKeys } from './ui/reportKeys';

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
    try {
      if ('serviceWorker' in navigator) {
        const reg = await navigator.serviceWorker.getRegistration();
        if (reg?.waiting) {
          reg.waiting.postMessage({ type: 'SKIP_WAITING' });
        }
      }
    } catch {
      // Fall through to reload.
    }
    location.reload();
  })();
});

startTrail();
startClientTelemetry();
startReportKeys();

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <CrashScreen>
      <BrowserRouter>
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
