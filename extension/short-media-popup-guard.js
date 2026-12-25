/**
 * MAIN-world popup/popunder guard injected ONLY on allowlisted short-media hosts
 * (`lurl.cc`, `myppt.cc`, `ppt.cc`, `meee.com.tw`, `duk.tw`, `risu.io`, `drrop.cc`, `oktw.cc`).
 *
 * Blocks ad/popunder `window.open(...)` calls, `<form target="_blank">` ad submits, and
 * invisible/synthetic `<a target="_blank">` ad click-hijacks while preserving same-host-family
 * navigation, direct HTTPS media files, and trusted destinations.
 */
(() => {
  if (window.__notesShortMediaPopupGuardInstalled) return;
  window.__notesShortMediaPopupGuardInstalled = true;

  const NativeURL = globalThis.URL;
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
  const TRUSTED_ROOTS = ['dcard.tw', 'ptt.cc', 'youtube.com', 'youtu.be', 'notes-app.yuncheng-dev.workers.dev'];
  const DIRECT_MEDIA_PATH_RE = /\.(?:mp4|webm|m3u8|mov|m4v|mp3|m4a|ogg|wav|jpe?g|png|webp|gif|avif|bmp|heic|heif)$/i;
  const DESTRUCTIVE_PATH_RE =
    /(?:^|\/)(?:d|del|delete|remove|destroy|revoke|manage|admin|edit|report|abuse|logout)(?:\/|$)/i;
  const DESTRUCTIVE_QUERY_RE =
    /(?:^|[?&])(?:action|mode|op|cmd)=(?:d|del|delete|remove|destroy|revoke|manage|admin|edit)\b|(?:^|[?&])(?:delete|del|remove|destroy|revoke|manage)=/i;

  function normHost(hostname) {
    return String(hostname || '')
      .toLowerCase()
      .replace(/\.+$/, '');
  }

  function isLocalhost(hostname) {
    const h = normHost(hostname);
    return h === 'localhost' || h === '127.0.0.1' || h === '::1' || h === '[::1]';
  }

  function rootDomainOf(hostname) {
    const h = normHost(hostname);
    for (const root of SHORT_MEDIA_ROOTS) {
      if (h === root || h.endsWith(`.${root}`)) return root;
    }
    return null;
  }

  function isTrustedHost(hostname) {
    const h = normHost(hostname);
    if (isLocalhost(h)) return true;
    return TRUSTED_ROOTS.some((root) => h === root || h.endsWith(`.${root}`));
  }

  function isDestructiveShortMedia(u) {
    if (!rootDomainOf(u.hostname)) return false;
    if (DESTRUCTIVE_PATH_RE.test(u.pathname)) return true;
    try {
      const dec = decodeURIComponent(u.pathname);
      if (dec !== u.pathname && DESTRUCTIVE_PATH_RE.test(dec)) return true;
    } catch {
      // ignore malformed percent-encoding
    }
    return DESTRUCTIVE_QUERY_RE.test(u.search);
  }

  function isSafePopupTarget(rawUrl, baseHref) {
    if (rawUrl === undefined || rawUrl === null) return false;
    const trimmed = String(rawUrl).trim();
    // Block empty, about:blank*, blob: trampolines, javascript:, and data: popup targets.
    if (!trimmed || /^(?:about|blob|javascript|data):/i.test(trimmed)) return false;
    let u;
    try {
      u = new NativeURL(trimmed, baseHref);
    } catch {
      return false;
    }
    if (u.protocol !== 'https:' && !(u.protocol === 'http:' && isLocalhost(u.hostname))) return false;
    if (isDestructiveShortMedia(u)) return false;
    if (rootDomainOf(u.hostname)) return true;
    if (isTrustedHost(u.hostname)) return true;
    if (u.protocol === 'https:' && DIRECT_MEDIA_PATH_RE.test(u.pathname)) return true;
    return false;
  }

  function effectiveNewTabTarget(rawTarget) {
    const baseTarget = document.querySelector?.('base[target]')?.getAttribute('target') || '';
    const t = String(rawTarget || baseTarget || '')
      .trim()
      .toLowerCase();
    return !!t && t !== '_self' && t !== '_top' && t !== '_parent';
  }

  // Expose pure helper for unit tests.
  try {
    Object.defineProperty(window, '__notesIsSafeShortMediaPopupUrl', {
      value: (rawUrl, baseHref = location.href) => isSafePopupTarget(rawUrl, baseHref),
      configurable: true,
    });
  } catch {
    // ignore
  }

  // 1. Block off-origin / about:blank / blob: / destructive popups via window.open AND Window.prototype.open.
  const protoOpen =
    typeof globalThis.Window === 'function' && typeof globalThis.Window.prototype?.open === 'function'
      ? globalThis.Window.prototype.open
      : null;
  const nativeOpen = typeof window.open === 'function' ? window.open : protoOpen;
  if (nativeOpen) {
    const guardedOpen = function notesGuardedOpen(url, target, features) {
      if (!isSafePopupTarget(url, location.href)) {
        return null;
      }
      return nativeOpen.call(this === undefined ? window : this, url, target, features);
    };
    try {
      Object.defineProperty(window, 'open', {
        value: guardedOpen,
        writable: false,
        configurable: false,
      });
    } catch {
      try {
        window.open = guardedOpen;
      } catch {
        // ignore
      }
    }
    if (protoOpen) {
      try {
        Object.defineProperty(globalThis.Window.prototype, 'open', {
          value: guardedOpen,
          writable: false,
          configurable: false,
        });
      } catch {
        // ignore if Window.prototype.open is non-configurable
      }
    }
  }

  // 2. Block synthetic or invisible-overlay `<a target="_blank">` ad click hijacks (respecting <base target>).
  function hasMeaningfulMediaChild(anchor) {
    if (typeof anchor.querySelectorAll !== 'function') return false;
    for (const el of anchor.querySelectorAll('img, video')) {
      const rect = typeof el.getBoundingClientRect === 'function' ? el.getBoundingClientRect() : null;
      if (!rect || (rect.width > 4 && rect.height > 4)) return true;
    }
    return false;
  }

  function isAdOverlayAnchor(anchor) {
    if (!anchor || anchor.tagName !== 'A') return false;
    const text = (anchor.textContent || '').trim();
    const hasMedia = hasMeaningfulMediaChild(anchor);
    if (!text && !hasMedia) return true;
    try {
      const cs = typeof getComputedStyle === 'function' ? getComputedStyle(anchor) : null;
      if (cs) {
        if (cs.visibility === 'hidden' || cs.display === 'none' || parseFloat(cs.opacity) < 0.05) return true;
        if ((cs.position === 'fixed' || cs.position === 'absolute') && !text) return true;
        const rect = typeof anchor.getBoundingClientRect === 'function' ? anchor.getBoundingClientRect() : null;
        if (
          rect &&
          (cs.position === 'fixed' || cs.position === 'absolute') &&
          rect.width >= window.innerWidth * 0.7 &&
          rect.height >= window.innerHeight * 0.5 &&
          !hasMedia
        ) {
          return true;
        }
      }
    } catch {
      // ignore
    }
    return false;
  }

  document.addEventListener(
    'click',
    (ev) => {
      const target = ev.target && ev.target.closest ? ev.target.closest('a[href]') : null;
      if (!target) return;
      if (effectiveNewTabTarget(target.getAttribute('target'))) {
        const href = (target.getAttribute('href') || '').trim();
        if (!isSafePopupTarget(href, location.href)) {
          if (!ev.isTrusted || isAdOverlayAnchor(target)) {
            ev.preventDefault();
            ev.stopImmediatePropagation();
          }
        }
      }
    },
    true,
  );

  // 3. Block `<form target="_blank">` ad popunder submissions (both DOM submit event and programmatic form.submit()).
  function isBlockedFormPopup(form) {
    if (!form || form.tagName !== 'FORM') return false;
    if (!effectiveNewTabTarget(form.getAttribute?.('target'))) return false;
    const action = (form.getAttribute?.('action') || location.href).trim();
    return !isSafePopupTarget(action, location.href);
  }

  document.addEventListener(
    'submit',
    (ev) => {
      if (isBlockedFormPopup(ev.target)) {
        ev.preventDefault();
        ev.stopImmediatePropagation();
      }
    },
    true,
  );

  if (typeof globalThis.HTMLFormElement === 'function' && typeof globalThis.HTMLFormElement.prototype?.submit === 'function') {
    const nativeFormSubmit = globalThis.HTMLFormElement.prototype.submit;
    try {
      Object.defineProperty(globalThis.HTMLFormElement.prototype, 'submit', {
        value: function notesGuardedFormSubmit() {
          if (isBlockedFormPopup(this)) return;
          return nativeFormSubmit.call(this);
        },
        writable: false,
        configurable: false,
      });
    } catch {
      // ignore
    }
  }
})();
