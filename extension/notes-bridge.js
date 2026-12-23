// Lightweight bridge content script injected on trusted Notes web app origins.
// Relays strictly validated, allowlisted Dcard sync commands between the Notes web app and background.js
// without ever exposing stored bridge tokens back to page scripts.
(() => {
  if (globalThis.__notesFeedBridgeLoaded) return;
  // Never run inside iframes or opaque ("null") origins.
  if (window.top !== window) return;
  const pageOrigin = typeof window.location?.origin === 'string' ? window.location.origin : '';
  if (!pageOrigin || pageOrigin === 'null') return;
  globalThis.__notesFeedBridgeLoaded = true;

  const CHANNEL = 'notes-feed-bridge';
  const ALLOWED_ACTIONS = new Set([
    'PING',
    'CONFIGURE_DCARD',
    'SYNC_DCARD_CONFIG',
    'SYNC_DCARD_BOARDS',
    'SYNC_DCARD_POST',
    'SYNC_DCARD_POST_COMMENTS',
    'SYNC_DCARD_POSTS_BATCH',
    'FETCH_DCARD_TOPIC',
    'FETCH_DCARD_SUBCOMMENTS',
    'GET_DCARD_FETCH_LOG',
    'CLEAR_DCARD_FETCH_LOG',
    'OPEN_SHORT_MEDIA_WITH_DATE',
  ]);

  function forwardToBackground(action, payload, sendReply) {
    if (typeof chrome === 'undefined' || !chrome?.runtime?.id) {
      sendReply({ ok: false, error: 'Extension was reloaded — refresh this tab to reconnect.' });
      return;
    }
    try {
      chrome.runtime.sendMessage(
        {
          type: 'NOTES_WEB_BRIDGE',
          action,
          payload: payload && typeof payload === 'object' ? payload : {},
        },
        (res) => {
          if (chrome.runtime.lastError) {
            sendReply({ ok: false, error: chrome.runtime.lastError.message || 'Extension unavailable.' });
            return;
          }
          sendReply(res && typeof res === 'object' ? res : { ok: false, error: 'Empty extension response.' });
        },
      );
    } catch (err) {
      sendReply({ ok: false, error: err instanceof Error ? err.message : 'Extension bridge error.' });
    }
  }

  window.addEventListener('message', (event) => {
    if (window.top !== window) return;
    if (event.source !== window) return;
    const currentOrigin = typeof window.location?.origin === 'string' ? window.location.origin : '';
    if (!currentOrigin || currentOrigin === 'null' || event.origin !== currentOrigin) return;
    const msg = event.data;
    if (!msg || typeof msg !== 'object') return;
    if (msg.channel !== CHANNEL || msg.direction !== 'web-to-ext') return;
    const requestId = typeof msg.requestId === 'string' && msg.requestId.length <= 64 ? msg.requestId : '';
    const action = typeof msg.action === 'string' ? msg.action : '';
    if (!requestId) return;

    // Scoped one-time MessageChannel pairing handshake so bearer tokens never traverse the page window message bus.
    if (action === 'PAIR_PORT' && Array.isArray(event.ports) && event.ports[0]) {
      const port = event.ports[0];
      let handled = false;
      const closeTimer = setTimeout(() => {
        if (!handled) {
          handled = true;
          try {
            port.close();
          } catch {
            // ignore
          }
        }
      }, 5000);
      port.onmessage = (portEvent) => {
        if (handled) return;
        handled = true;
        clearTimeout(closeTimer);
        const pm = portEvent.data;
        if (!pm || typeof pm !== 'object' || pm.action !== 'CONFIGURE_DCARD' || pm.requestId !== requestId) {
          try {
            port.postMessage({ ok: false, error: 'Invalid pairing handshake payload.' });
            port.close();
          } catch {
            // ignore
          }
          return;
        }
        forwardToBackground('CONFIGURE_DCARD', pm.payload, (replyPayload) => {
          try {
            port.postMessage({ channel: CHANNEL, direction: 'ext-to-web', requestId, ...replyPayload });
          } finally {
            try {
              port.close();
            } catch {
              // ignore
            }
          }
        });
      };
      try {
        port.start?.();
        port.postMessage({ channel: CHANNEL, direction: 'ext-to-web', requestId, ready: true });
      } catch {
        clearTimeout(closeTimer);
      }
      return;
    }

    if (!ALLOWED_ACTIONS.has(action)) return;

    const reply = (payload) => {
      window.postMessage(
        {
          channel: CHANNEL,
          direction: 'ext-to-web',
          requestId,
          ...(action === 'PING' ? { supportsPairingPort: true } : {}),
          ...payload,
        },
        currentOrigin,
      );
    };

    forwardToBackground(action, msg.payload, reply);
  });
})();
