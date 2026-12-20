// Lightweight bridge content script injected on Notes web app origins.
// Relays strictly validated, allowlisted Dcard sync commands between the Notes web app and background.js
// without ever exposing stored bridge tokens back to page scripts.
(() => {
  const CHANNEL = 'notes-feed-bridge';
  const ALLOWED_ACTIONS = new Set([
    'PING',
    'CONFIGURE_DCARD',
    'SYNC_DCARD_CONFIG',
    'SYNC_DCARD_BOARDS',
    'SYNC_DCARD_POST',
    'SYNC_DCARD_POSTS_BATCH',
    'FETCH_DCARD_TOPIC',
  ]);

  window.addEventListener('message', (event) => {
    if (event.source !== window) return;
    const msg = event.data;
    if (!msg || typeof msg !== 'object') return;
    if (msg.channel !== CHANNEL || msg.direction !== 'web-to-ext') return;
    const requestId = typeof msg.requestId === 'string' && msg.requestId.length <= 64 ? msg.requestId : '';
    const action = typeof msg.action === 'string' ? msg.action : '';
    if (!requestId || !ALLOWED_ACTIONS.has(action)) return;

    const reply = (payload) => {
      window.postMessage(
        {
          channel: CHANNEL,
          direction: 'ext-to-web',
          requestId,
          ...payload,
        },
        window.location.origin,
      );
    };

    try {
      chrome.runtime.sendMessage(
        {
          type: 'NOTES_WEB_BRIDGE',
          action,
          payload: msg.payload && typeof msg.payload === 'object' ? msg.payload : {},
        },
        (res) => {
          if (chrome.runtime.lastError) {
            reply({ ok: false, error: chrome.runtime.lastError.message || 'Extension unavailable.' });
            return;
          }
          reply(res && typeof res === 'object' ? res : { ok: false, error: 'Empty extension response.' });
        },
      );
    } catch (err) {
      reply({ ok: false, error: err instanceof Error ? err.message : 'Extension bridge error.' });
    }
  });
})();
