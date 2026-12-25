/**
 * ISOLATED-world click observer registered alongside `short-media-popup-guard.js` on the 8
 * allowlisted short-media hosts.
 *
 * Uses Blink's unforgeable `ev.isTrusted === true` to notify `background.js` when the user
 * intentionally clicks a visible, non-overlay `<a target="_blank" href="https://...">` link
 * so Layer 2's ad-popup closer lets legitimate user-clicked links open while still closing
 * popunders, synthetic clicks, and invisible ad overlays.
 */
(() => {
  if (window.__notesShortMediaClickBridgeInstalled) return;
  window.__notesShortMediaClickBridgeInstalled = true;

  const DESTRUCTIVE_PATH_RE =
    /(?:^|\/)(?:d|del|delete|remove|destroy|revoke|manage|admin|edit|report|abuse|logout)(?:\/|$)/i;
  const DESTRUCTIVE_QUERY_RE =
    /(?:^|[?&])(?:action|mode|op|cmd)=(?:d|del|delete|remove|destroy|revoke|manage|admin|edit)\b|(?:^|[?&])(?:delete|del|remove|destroy|revoke|manage)=/i;
  const SHORT_MEDIA_ROOTS = [
    'lurl.cc',
    'myppt.cc',
    'ppt.cc',
    'meee.com.tw',
    'duk.tw',
    'risu.io',
    'drrop.cc',
    'oktw.cc',
    'liurl.cc',
    'urlo.cc',
  ];

  function isShortMediaHost(hostname) {
    const h = String(hostname || '')
      .toLowerCase()
      .replace(/\.+$/, '');
    return SHORT_MEDIA_ROOTS.some((r) => h === r || h.endsWith(`.${r}`));
  }

  function hasMeaningfulMediaChild(anchor) {
    for (const el of anchor.querySelectorAll('img, video')) {
      const rect = el.getBoundingClientRect ? el.getBoundingClientRect() : null;
      if (!rect || (rect.width > 4 && rect.height > 4)) return true;
    }
    return false;
  }

  function isAdOverlayAnchor(anchor) {
    if (!anchor || anchor.tagName !== 'A') return true;
    const text = (anchor.textContent || '').trim();
    const hasMedia = hasMeaningfulMediaChild(anchor);
    if (!text && !hasMedia) return true;
    try {
      const cs = getComputedStyle(anchor);
      if (cs.visibility === 'hidden' || cs.display === 'none' || parseFloat(cs.opacity) < 0.05) return true;
      if ((cs.position === 'fixed' || cs.position === 'absolute') && !text) return true;
      const rect = anchor.getBoundingClientRect();
      if (
        (cs.position === 'fixed' || cs.position === 'absolute') &&
        rect.width >= window.innerWidth * 0.7 &&
        rect.height >= window.innerHeight * 0.5 &&
        !hasMedia
      ) {
        return true;
      }
    } catch {
      // ignore
    }
    return false;
  }

  function handleUserClick(ev) {
    if (!ev.isTrusted) return;
    const anchor = ev.target && ev.target.closest ? ev.target.closest('a[href]') : null;
    if (!anchor || isAdOverlayAnchor(anchor)) return;
    const baseTarget = document.querySelector('base[target]')?.getAttribute('target') || '';
    const tAttr = (anchor.getAttribute('target') || baseTarget || '').trim().toLowerCase();
    const opensNewTab =
      ev.metaKey ||
      ev.ctrlKey ||
      ev.button === 1 ||
      (!!tAttr && tAttr !== '_self' && tAttr !== '_top' && tAttr !== '_parent');
    if (!opensNewTab) return;
    const rawHref = (anchor.getAttribute('href') || '').trim();
    if (!rawHref || /^(?:javascript|about|blob|data):/i.test(rawHref)) return;
    let resolved;
    try {
      resolved = new URL(rawHref, location.href);
    } catch {
      return;
    }
    if (resolved.protocol !== 'https:') return;
    if (
      isShortMediaHost(resolved.hostname) &&
      (DESTRUCTIVE_PATH_RE.test(resolved.pathname) || DESTRUCTIVE_QUERY_RE.test(resolved.search))
    ) {
      return;
    }
    try {
      chrome.runtime.sendMessage({ type: 'NOTES_SHORT_MEDIA_ALLOW_CHILD', url: resolved.href }, () => {
        void chrome.runtime.lastError;
      });
    } catch {
      // ignore
    }
  }

  document.addEventListener('click', handleUserClick, true);
  document.addEventListener('auxclick', handleUserClick, true);
})();
