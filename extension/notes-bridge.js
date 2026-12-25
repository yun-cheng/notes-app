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

  // Opt-in Developer link-domain tracker: when enabled in the extension popup, records ONLY the hostname
  // of trusted external link clicks inside a non-encrypted Dcard Space so unsupported media hosts can be spotted.
  let devTrackDcardLinks = false;
  try {
    chrome.storage?.local?.get?.(['devTrackDcardLinks'], (data) => {
      void chrome.runtime?.lastError;
      devTrackDcardLinks = data?.devTrackDcardLinks === true;
    });
    chrome.storage?.onChanged?.addListener?.((changes, area) => {
      if (area === 'local' && changes.devTrackDcardLinks) {
        devTrackDcardLinks = changes.devTrackDcardLinks.newValue === true;
      }
    });
  } catch {
    // ignore storage errors
  }

  function handleDcardLinkClick(ev) {
    if (!devTrackDcardLinks) return;
    if (!ev.isTrusted) return;
    if (ev.type === 'auxclick' && ev.button !== 1) return;
    const anchor = ev.target && typeof ev.target.closest === 'function' ? ev.target.closest('a[href]') : null;
    if (!anchor || !anchor.closest('[data-dcard-link-scope="1"]')) return;
    const rawHref = (anchor.getAttribute('href') || '').trim();
    if (!rawHref || /^(?:javascript|about|blob|data|mailto|tel):/i.test(rawHref)) return;
    let parsed;
    try {
      parsed = new URL(rawHref, location.href);
    } catch {
      return;
    }
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return;
    if (parsed.origin === location.origin) return;
    const host = parsed.hostname.toLowerCase().replace(/\.+$/, '');
    if (!host || host === 'dcard.tw' || host.endsWith('.dcard.tw')) return;
    if (typeof chrome === 'undefined' || !chrome?.runtime?.id) return;
    try {
      chrome.runtime.sendMessage({ type: 'NOTES_DEV_RECORD_DCARD_LINK_HOST', host }, () => {
        void chrome.runtime.lastError;
      });
    } catch {
      // ignore
    }
  }

  document.addEventListener('click', handleDcardLinkClick, true);
  document.addEventListener('auxclick', handleDcardLinkClick, true);
})();
