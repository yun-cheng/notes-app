const extractors = globalThis.NotesFeedExtractors || {};
const DEFAULT_PUSH_URL = extractors.DEFAULT_PUSH_URL || 'https://notes-app.yuncheng-dev.workers.dev/api/feeds/push';
const SHORT_MEDIA_ROOT_HOSTS = Array.isArray(extractors.SHORT_MEDIA_ROOT_HOSTS)
  ? extractors.SHORT_MEDIA_ROOT_HOSTS
  : ['lurl.cc', 'myppt.cc', 'ppt.cc', 'meee.com.tw', 'duk.tw', 'risu.io', 'drrop.cc', 'oktw.cc', 'liurl.cc', 'urlo.cc'];
const PLATFORMS = ['instagram', 'threads', 'x', 'facebook', 'dcard'];
const LABELS = { instagram: 'Instagram', threads: 'Threads', x: 'X', facebook: 'Facebook', dcard: 'Dcard' };
const TABS = ['logs', 'features', 'settings'];
const LOG_KINDS = new Set(['all', 'board', 'post', 'comments', 'topic']);
const LOG_ENTRY_KINDS = new Set(['board', 'post', 'comments', 'topic']);
const LOG_STATUSES = new Set(['ok', 'rate_limited', 'verify', 'error', 'skipped']);
const DCARD_VERIFY_TTL_MS = 30 * 60_000;

const $ = (id) => document.getElementById(id);

let activeTabId = null;
let activePlatform = null;
let activeSection = 'logs';
let activeLogKind = 'all';
let cachedLogs = [];
let fetchLogSeq = 0;
let inFlightLogLoads = 0;
let isSyncingTab = false;
let tabScanSeq = 0;
let cachedDevHosts = [];
let devTrackEnabled = false;
let devHostsSeq = 0;
let storageRefreshSeq = 0;
let currentNotesSettingsUrl = 'https://notes-app.yuncheng-dev.workers.dev/vaults/spaces';

function detectPlatform(url) {
  return typeof extractors.detectPlatformFromUrl === 'function' ? extractors.detectPlatformFromUrl(url) : null;
}

function isSupportedShortMediaHost(hostname) {
  const h = String(hostname || '')
    .trim()
    .toLowerCase()
    .replace(/\.+$/, '');
  if (!h) return false;
  return SHORT_MEDIA_ROOT_HOSTS.some((root) => h === root || h.endsWith(`.${root}`));
}

function isLocalhostHost(hostname) {
  const h = String(hostname || '').toLowerCase();
  return h === 'localhost' || h === '127.0.0.1' || h === '[::1]' || h === '::1';
}

function validatePushUrl(raw) {
  try {
    const parsed = new URL(String(raw || '').trim());
    if (parsed.username || parsed.password) return null;
    if (parsed.protocol === 'https:') return parsed;
    if (parsed.protocol === 'http:' && isLocalhostHost(parsed.hostname)) return parsed;
    return null;
  } catch {
    return null;
  }
}

function originOf(url) {
  const parsed = validatePushUrl(url);
  return parsed ? parsed.origin : new URL(DEFAULT_PUSH_URL).origin;
}

function isDcardVerifyActive(dcardStats) {
  if (!dcardStats?.needsVerification) return false;
  const at = typeof dcardStats.needsVerificationAt === 'number' ? dcardStats.needsVerificationAt : 0;
  if (at > 0 && Date.now() - at > DCARD_VERIFY_TTL_MS) return false;
  return true;
}

function showStatus(el, text, isErr = false) {
  if (!el) return;
  el.textContent = text;
  el.classList.toggle('is-err', isErr);
  el.hidden = !text;
}

function formatLogKindLabel(kind) {
  if (kind === 'board') return 'Board';
  if (kind === 'post') return 'Post';
  if (kind === 'comments') return 'Comments';
  if (kind === 'topic') return 'Topic';
  return 'Post';
}

function formatLogSourceLabel(source) {
  switch (source) {
    case 'passive':
      return 'Passive';
    case 'passive-only':
      return 'Passive only';
    case 'spa-passive':
    case 'spa-click':
      return 'SPA click';
    case 'board-sync':
      return 'Board sync';
    case 'auto':
      return 'Auto';
    case 'api':
      return 'Extension';
    case 'dom':
      return 'DOM';
    case 'push':
      return 'Bridge';
    case 'refetch':
      return 'Refetch';
    default:
      return source || 'Extension';
  }
}

function formatLogStatusLabel(status) {
  if (status === 'rate_limited') return 'Rate limited';
  if (status === 'verify') return 'Verify';
  if (status === 'error') return 'Error';
  if (status === 'skipped') return 'Skipped';
  return 'OK';
}

function formatLogTime(at) {
  if (typeof at !== 'number' || !Number.isFinite(at) || at <= 0) return '';
  try {
    return new Date(at).toLocaleTimeString(undefined, {
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hour12: false,
    });
  } catch {
    return '';
  }
}

function setActiveSection(nextTab, { focusTab = false } = {}) {
  if (!TABS.includes(nextTab)) return;
  activeSection = nextTab;
  for (const name of TABS) {
    const isSel = name === nextTab;
    const btn = $(`tab-${name}`);
    const panel = $(`panel-${name}`);
    if (btn) {
      btn.classList.toggle('is-active', isSel);
      btn.setAttribute('aria-selected', isSel ? 'true' : 'false');
      btn.tabIndex = isSel ? 0 : -1;
      if (isSel && focusTab) btn.focus();
    }
    if (panel) {
      panel.hidden = !isSel;
    }
  }
  if (nextTab === 'logs') {
    void loadFetchLogs();
  } else if (nextTab === 'features') {
    void loadDevLinkHosts();
  }
}

function setLogFilter(kind) {
  activeLogKind = LOG_KINDS.has(kind) ? kind : 'all';
  const pills = document.querySelectorAll('[data-log-kind]');
  for (const pill of pills) {
    const isSel = pill.getAttribute('data-log-kind') === activeLogKind;
    pill.classList.toggle('is-active', isSel);
    pill.setAttribute('aria-pressed', isSel ? 'true' : 'false');
  }
  renderFetchLogs();
}

function renderFetchLogs() {
  const listEl = $('fetchLogList');
  const emptyEl = $('fetchLogEmpty');
  const clearBtn = $('clearLogsBtn');
  if (!listEl || !emptyEl) return;

  const validLogs = cachedLogs.filter((entry) => entry && typeof entry === 'object');
  if (clearBtn) {
    clearBtn.hidden = validLogs.length === 0;
  }

  const visible =
    activeLogKind === 'all' ? validLogs : validLogs.filter((entry) => entry.kind === activeLogKind);

  listEl.textContent = '';
  if (visible.length === 0) {
    listEl.hidden = true;
    emptyEl.hidden = false;
    emptyEl.textContent =
      activeLogKind === 'all'
        ? 'No fetch activity yet. Browse Dcard or sync from your Space settings in Notes to see live logs here.'
        : `No ${activeLogKind} fetch logs recorded yet.`;
    return;
  }

  emptyEl.hidden = true;
  listEl.hidden = false;

  for (const entry of visible) {
    const li = document.createElement('li');
    const status = LOG_STATUSES.has(entry.status) ? entry.status : 'ok';
    const kind = LOG_ENTRY_KINDS.has(entry.kind) ? entry.kind : 'post';
    li.className = `log-item is-${status}`;

    const top = document.createElement('div');
    top.className = 'log-item__top';

    const kindSpan = document.createElement('span');
    kindSpan.className = `log-item__kind log-item__kind--${kind}`;
    kindSpan.textContent = formatLogKindLabel(kind);
    top.appendChild(kindSpan);

    const targetSpan = document.createElement('span');
    targetSpan.className = 'log-item__target';
    targetSpan.textContent = String(entry.target || 'Dcard');
    targetSpan.title = String(entry.target || 'Dcard');
    top.appendChild(targetSpan);

    const statusSpan = document.createElement('span');
    statusSpan.className = `log-item__status is-${status}`;
    statusSpan.textContent = formatLogStatusLabel(status);
    top.appendChild(statusSpan);

    li.appendChild(top);

    const meta = document.createElement('div');
    meta.className = 'log-item__meta';

    const srcSpan = document.createElement('span');
    srcSpan.textContent = formatLogSourceLabel(entry.source);
    meta.appendChild(srcSpan);

    const summaryBits = [];
    if (entry.imported > 0) summaryBits.push(`+${entry.imported} new`);
    if (entry.updated > 0) summaryBits.push(`${entry.updated} updated`);
    if (!summaryBits.length && entry.count > 0) {
      summaryBits.push(
        kind === 'comments'
          ? `${entry.count} ${entry.count === 1 ? 'comment' : 'comments'}`
          : `${entry.count} ${entry.count === 1 ? 'item' : 'items'}`,
      );
    }
    if (summaryBits.length > 0) {
      const cntSpan = document.createElement('span');
      cntSpan.className = 'log-item__counts';
      cntSpan.textContent = `· ${summaryBits.join(', ')}`;
      meta.appendChild(cntSpan);
    }

    if (entry.message) {
      const msgSpan = document.createElement('span');
      msgSpan.className = 'log-item__msg';
      msgSpan.textContent = `· ${entry.message}`;
      msgSpan.title = String(entry.message);
      meta.appendChild(msgSpan);
    }

    const timeStr = formatLogTime(entry.at);
    if (timeStr) {
      const timeEl = document.createElement('time');
      timeEl.className = 'log-item__time';
      timeEl.textContent = timeStr;
      try {
        timeEl.dateTime = new Date(entry.at).toISOString();
        timeEl.title = new Date(entry.at).toLocaleString();
      } catch {
        // ignore invalid timestamp
      }
      meta.appendChild(timeEl);
    }

    li.appendChild(meta);
    listEl.appendChild(li);
  }
}

async function loadFetchLogs() {
  const seq = ++fetchLogSeq;
  inFlightLogLoads++;
  const refreshBtn = $('refreshLogsBtn');
  if (refreshBtn) refreshBtn.disabled = true;

  const fallbackFromStorage = async () => {
    const data = await chrome.storage.local.get(['dcardFetchLog', 'dcardConfig']);
    const list = Array.isArray(data.dcardFetchLog) ? data.dcardFetchLog : [];
    const vaultId = data.dcardConfig?.vaultId || '';
    return list
      .filter((e) => e && typeof e === 'object' && (vaultId ? e.vaultId === vaultId : !e.vaultId))
      .slice(0, 100);
  };

  try {
    const logs = await new Promise((resolve) => {
      try {
        chrome.runtime.sendMessage({ type: 'NOTES_DCARD_GET_FETCH_LOG', limit: 100 }, (res) => {
          if (chrome.runtime.lastError || !res?.ok || !Array.isArray(res.logs)) {
            void fallbackFromStorage().then(resolve).catch(() => resolve([]));
            return;
          }
          resolve(res.logs);
        });
      } catch {
        void fallbackFromStorage().then(resolve).catch(() => resolve([]));
      }
    });
    if (seq !== fetchLogSeq) return;
    cachedLogs = logs;
    renderFetchLogs();
  } finally {
    inFlightLogLoads = Math.max(0, inFlightLogLoads - 1);
    if (refreshBtn) {
      refreshBtn.disabled = inFlightLogLoads > 0;
    }
  }
}

function renderDevLinkHosts() {
  const checkEl = $('devTrackLinksCheck');
  const badgeEl = $('devTrackLinksBadge');
  const wrapEl = $('devLinkListWrap');
  const summaryEl = $('devLinkSummary');
  const listEl = $('devLinkList');
  const copyBtn = $('copyDevLinksBtn');
  if (!checkEl || !badgeEl || !wrapEl || !listEl) return;

  checkEl.checked = devTrackEnabled;

  const valid = cachedDevHosts.filter((item) => item && typeof item === 'object' && typeof item.host === 'string');
  const sorted = [...valid].sort((a, b) => {
    const aSup = isSupportedShortMediaHost(a.host) ? 1 : 0;
    const bSup = isSupportedShortMediaHost(b.host) ? 1 : 0;
    if (aSup !== bSup) return aSup - bSup;
    const countDiff = (b.count || 0) - (a.count || 0);
    if (countDiff !== 0) return countDiff;
    return (b.lastAt || 0) - (a.lastAt || 0);
  });
  const unsupportedCount = sorted.filter((item) => !isSupportedShortMediaHost(item.host)).length;

  badgeEl.classList.remove('is-live', 'is-warn');
  if (!devTrackEnabled) {
    badgeEl.textContent = sorted.length > 0 ? `${sorted.length} saved` : 'Off';
  } else if (unsupportedCount > 0) {
    badgeEl.textContent = `${unsupportedCount} new`;
    badgeEl.classList.add('is-warn');
  } else {
    badgeEl.textContent = 'Tracking';
    badgeEl.classList.add('is-live');
  }

  if (sorted.length === 0) {
    wrapEl.hidden = true;
    listEl.textContent = '';
    return;
  }

  wrapEl.hidden = false;
  if (summaryEl) {
    summaryEl.textContent =
      unsupportedCount > 0
        ? `${unsupportedCount} unsupported · ${sorted.length} total`
        : `${sorted.length} ${sorted.length === 1 ? 'domain' : 'domains'} opened`;
  }
  if (copyBtn) {
    copyBtn.textContent = unsupportedCount > 0 ? 'Copy unsupported' : 'Copy list';
  }

  listEl.textContent = '';
  for (const item of sorted.slice(0, 30)) {
    const li = document.createElement('li');
    li.className = 'dev-link-item';

    const hostSpan = document.createElement('span');
    hostSpan.className = 'dev-link-item__host';
    hostSpan.textContent = item.host;
    hostSpan.title = item.host;
    li.appendChild(hostSpan);

    const supported = isSupportedShortMediaHost(item.host);
    const tagSpan = document.createElement('span');
    tagSpan.className = `dev-link-item__tag ${supported ? 'is-supported' : 'is-new'}`;
    tagSpan.textContent = supported ? 'Supported' : 'New';
    li.appendChild(tagSpan);

    const countSpan = document.createElement('span');
    countSpan.className = 'dev-link-item__count';
    countSpan.textContent = `${Math.max(1, Number(item.count) || 1)}×`;
    li.appendChild(countSpan);

    listEl.appendChild(li);
  }
}

async function loadDevLinkHosts() {
  const seq = ++devHostsSeq;
  const fallbackFromStorage = async () => {
    const data = await chrome.storage.local.get(['devTrackDcardLinks', 'devDcardLinkHosts']);
    return {
      enabled: data.devTrackDcardLinks === true,
      hosts: Array.isArray(data.devDcardLinkHosts) ? data.devDcardLinkHosts : [],
    };
  };

  const result = await new Promise((resolve) => {
    try {
      chrome.runtime.sendMessage({ type: 'NOTES_DEV_GET_DCARD_LINK_HOSTS' }, (res) => {
        if (chrome.runtime.lastError || !res?.ok || !Array.isArray(res.hosts)) {
          void fallbackFromStorage().then(resolve).catch(() => resolve({ enabled: false, hosts: [] }));
          return;
        }
        resolve({ enabled: res.enabled === true, hosts: res.hosts });
      });
    } catch {
      void fallbackFromStorage().then(resolve).catch(() => resolve({ enabled: false, hosts: [] }));
    }
  });
  if (seq !== devHostsSeq) return;
  devTrackEnabled = result.enabled === true;
  cachedDevHosts = result.hosts;
  renderDevLinkHosts();
}

function renderStats(stats) {
  const footer = $('statsFooter');
  if (!footer) return;
  const key = activePlatform || (stats?.dcard?.lastSyncedAt ? 'dcard' : null);
  if (!key) {
    footer.textContent = '';
    return;
  }
  const st = stats?.[key];
  if (!st?.lastSyncedAt) {
    footer.textContent = '';
    return;
  }
  const mins = Math.max(0, Math.floor((Date.now() - st.lastSyncedAt) / 60000));
  const ago = mins < 1 ? 'just now' : `${mins}m ago`;
  const rlUntil = key === 'dcard' && typeof st.rateLimitedUntil === 'number' ? st.rateLimitedUntil : 0;
  const activeRl = rlUntil > Date.now();
  let note = '';
  if (activeRl) {
    const leftMins = Math.max(1, Math.ceil((rlUntil - Date.now()) / 60_000));
    note = ` · Rate-limited (~${leftMins}m)`;
  } else if (key === 'dcard' && isDcardVerifyActive(st)) {
    note = ' · Needs verification';
  }
  footer.textContent = `Last ${LABELS[key]} sync: ${ago} · ${st.totalImported || 0} imported${note}`;
}

function refreshDcardConnectionUI(pushUrl, tokens, dcardConfig, stats) {
  const hasDcardToken = !!(tokens.dcard || '').trim();
  const badge = $('dcardBgBadge');
  const titleEl = $('dcardSpaceTitle');
  const openBtn = $('openNotesBtn');
  const headerNotesBtn = $('headerNotesBtn');
  const settingsBadge = $('settingsDcardBadge');
  const settingsSummary = $('settingsDcardSummary');
  const openSettingsBtn = $('openNotesSettingsBtn');
  const resetWrap = $('resetDcardWrap');
  const alertBar = $('dcardAlertBar');
  const alertText = $('dcardAlertText');

  const baseOrigin = originOf(dcardConfig?.pushUrl || pushUrl || DEFAULT_PUSH_URL);
  currentNotesSettingsUrl =
    hasDcardToken && dcardConfig?.vaultId
      ? `${baseOrigin}/vault/${encodeURIComponent(dcardConfig.vaultId)}/feeds`
      : `${baseOrigin}/vaults/spaces`;

  const dcardStats = stats?.dcard || {};
  const rlUntil = typeof dcardStats.rateLimitedUntil === 'number' ? dcardStats.rateLimitedUntil : 0;
  const activeRl = rlUntil > Date.now();
  const needsVerify = isDcardVerifyActive(dcardStats);

  if (badge) {
    badge.classList.remove('is-live', 'is-warn');
    if (!hasDcardToken) {
      badge.textContent = 'Not connected';
    } else if (activeRl) {
      badge.textContent = 'Rate limited';
      badge.classList.add('is-warn');
    } else if (needsVerify) {
      badge.textContent = 'Verify';
      badge.classList.add('is-warn');
    } else {
      badge.textContent = 'Connected';
      badge.classList.add('is-live');
    }
  }

  if (settingsBadge) {
    settingsBadge.textContent = hasDcardToken ? 'Connected' : 'Not connected';
    settingsBadge.classList.toggle('is-live', hasDcardToken);
  }
  if (resetWrap) {
    resetWrap.hidden = !hasDcardToken;
  }

  if (!hasDcardToken) {
    if (titleEl) {
      titleEl.textContent = 'Dcard';
      titleEl.title = '';
    }
    if (openBtn) {
      openBtn.textContent = 'Connect in Notes ↗';
      openBtn.classList.add('btn--primary');
    }
    if (openSettingsBtn) {
      openSettingsBtn.textContent = 'Open Notes Spaces ↗';
      openSettingsBtn.title = 'Open Notes Spaces';
    }
    if (settingsSummary) {
      settingsSummary.textContent =
        'Open your Dcard Space in Notes to connect automatically — boards, schedule, and sync controls all live in Notes.';
    }
  } else {
    const spaceName = dcardConfig?.spaceName || 'Dcard Space';
    if (titleEl) {
      titleEl.textContent = spaceName;
      titleEl.title = spaceName;
    }
    if (openBtn) {
      openBtn.textContent = 'Settings in Notes ↗';
      openBtn.classList.remove('btn--primary');
    }
    if (openSettingsBtn) {
      const label = `Open ${spaceName} settings ↗`;
      openSettingsBtn.textContent = label;
      openSettingsBtn.title = label;
    }
    if (settingsSummary) {
      settingsSummary.textContent =
        'Boards, sync schedule, and manual sync controls are managed in your Notes Space settings.';
    }
  }

  if (headerNotesBtn) {
    headerNotesBtn.title = hasDcardToken ? 'Open Dcard Space settings in Notes' : 'Open Notes Spaces';
  }

  if (alertBar && alertText) {
    if (hasDcardToken && activeRl) {
      const leftMins = Math.max(1, Math.ceil((rlUntil - Date.now()) / 60_000));
      alertText.textContent = `Dcard rate-limited (429) — auto-sync paused ~${leftMins}m. Normal browsing still captures passively.`;
      alertBar.hidden = false;
    } else if (hasDcardToken && needsVerify) {
      alertText.textContent = 'Dcard requested Cloudflare verification. Open a Dcard tab once to verify.';
      alertBar.hidden = false;
    } else {
      alertBar.hidden = true;
    }
  }
}

function refreshTabUI(pushUrl, tokens, autoCapture, stats, dcardConfig, { scanPreview = true } = {}) {
  const badge = $('platformBadge');
  const featureBadge = $('tabFeatureBadge');
  const status = $('tabStatus');
  const syncBtn = $('syncBtn');
  const autoWrap = $('autoWrap');
  const autoCheck = $('autoCheck');

  refreshDcardConnectionUI(pushUrl, tokens, dcardConfig, stats);

  if (!activePlatform) {
    tabScanSeq++;
    badge.textContent = 'Ready';
    badge.classList.remove('is-live');
    if (featureBadge) {
      featureBadge.textContent = 'Idle';
      featureBadge.classList.remove('is-live');
    }
    syncBtn.disabled = true;
    autoWrap.hidden = true;
    autoCheck.checked = false;
    status.textContent = 'Open Instagram, Threads, X, Facebook, or Dcard to sync visible posts from the current tab.';
    renderStats(stats);
    return;
  }

  badge.textContent = LABELS[activePlatform];
  badge.classList.add('is-live');
  if (featureBadge) {
    featureBadge.textContent = LABELS[activePlatform];
    featureBadge.classList.add('is-live');
  }
  const hasToken = !!(tokens[activePlatform] || '').trim();
  if (!hasToken) {
    tabScanSeq++;
    syncBtn.disabled = true;
    autoWrap.hidden = true;
    autoCheck.checked = false;
    status.textContent =
      activePlatform === 'dcard'
        ? 'Connect your Dcard Space in Notes to enable syncing.'
        : `Add a ${LABELS[activePlatform]} bridge token in the Settings tab to sync this page.`;
  } else {
    syncBtn.disabled = isSyncingTab;
    autoWrap.hidden = false;
    autoCheck.checked = !!autoCapture[activePlatform];
    if (scanPreview && activeTabId !== null) {
      const scanSeq = ++tabScanSeq;
      const scannedPlatform = activePlatform;
      chrome.tabs.sendMessage(activeTabId, { type: 'NOTES_SCAN_PREVIEW' }, (res) => {
        if (scanSeq !== tabScanSeq) return;
        if (chrome.runtime.lastError || !res) {
          status.textContent = `Ready on ${LABELS[scannedPlatform]}. Reload the tab once if this is your first sync.`;
          return;
        }
        status.textContent = `Found ${res.count} visible ${res.count === 1 ? 'post' : 'posts'} on ${LABELS[scannedPlatform]}.`;
      });
    }
  }
  renderStats(stats);
}

function refreshShortMediaUI(autoUnlock, blockPopups, stats) {
  const unlockEl = $('shortMediaAutoUnlockCheck');
  const blockEl = $('shortMediaBlockPopupsCheck');
  const badge = $('shortMediaBadge');
  if (!unlockEl || !blockEl || !badge) return;
  const unlockOn = autoUnlock !== false;
  const blockOn = blockPopups !== false;
  unlockEl.checked = unlockOn;
  blockEl.checked = blockOn;
  const blockedCount = Number(stats?.shortMediaPopupsBlocked) || 0;
  if (!unlockOn && !blockOn) {
    badge.textContent = 'Paused';
    badge.classList.remove('is-live');
  } else if (blockOn && blockedCount > 0) {
    badge.textContent = `${blockedCount} blocked`;
    badge.classList.add('is-live');
  } else {
    badge.textContent = 'Active';
    badge.classList.add('is-live');
  }
}

async function refreshAllFromStorage({ scanPreview = false } = {}) {
  const seq = ++storageRefreshSeq;
  const data = await chrome.storage.local.get([
    'pushUrl',
    'tokens',
    'autoCapture',
    'stats',
    'dcardConfig',
    'shortMediaAutoUnlock',
    'shortMediaBlockAdPopups',
  ]);
  if (seq !== storageRefreshSeq) return;
  refreshTabUI(
    data.pushUrl || DEFAULT_PUSH_URL,
    data.tokens || {},
    data.autoCapture || {},
    data.stats || {},
    data.dcardConfig || {},
    { scanPreview },
  );
  refreshShortMediaUI(data.shortMediaAutoUnlock, data.shortMediaBlockAdPopups, data.stats || {});
}

async function init() {
  const verEl = $('versionFooter');
  if (verEl) {
    const manifestVer = chrome.runtime?.getManifest?.()?.version;
    verEl.textContent = manifestVer ? `v${manifestVer}` : '';
  }

  const data = await chrome.storage.local.get([
    'pushUrl',
    'tokens',
    'autoCapture',
    'stats',
    'dcardConfig',
    'shortMediaAutoUnlock',
    'shortMediaBlockAdPopups',
    'devTrackDcardLinks',
    'devDcardLinkHosts',
  ]);
  const pushUrl = data.pushUrl || DEFAULT_PUSH_URL;
  const tokens = data.tokens || {};
  const autoCapture = data.autoCapture || {};
  const stats = data.stats || {};
  const dcardConfig = data.dcardConfig || {};

  $('pushUrl').value = pushUrl;
  for (const p of PLATFORMS) {
    const input = $(`tok-${p}`);
    if (input) input.value = tokens[p] || '';
  }

  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  activeTabId = tab?.id ?? null;
  activePlatform = detectPlatform(tab?.url);

  devTrackEnabled = data.devTrackDcardLinks === true;
  cachedDevHosts = Array.isArray(data.devDcardLinkHosts) ? data.devDcardLinkHosts : [];

  refreshTabUI(pushUrl, tokens, autoCapture, stats, dcardConfig, { scanPreview: true });
  refreshShortMediaUI(data.shortMediaAutoUnlock, data.shortMediaBlockAdPopups, stats);
  renderDevLinkHosts();
  setActiveSection('logs');

  // Top tab navigation + ARIA keyboard controls (ArrowLeft/Right/Home/End).
  for (const name of TABS) {
    const btn = $(`tab-${name}`);
    if (!btn) continue;
    btn.addEventListener('click', () => setActiveSection(name));
    btn.addEventListener('keydown', (e) => {
      const idx = TABS.indexOf(name);
      if (e.key === 'ArrowRight') {
        e.preventDefault();
        setActiveSection(TABS[(idx + 1) % TABS.length], { focusTab: true });
      } else if (e.key === 'ArrowLeft') {
        e.preventDefault();
        setActiveSection(TABS[(idx - 1 + TABS.length) % TABS.length], { focusTab: true });
      } else if (e.key === 'Home') {
        e.preventDefault();
        setActiveSection(TABS[0], { focusTab: true });
      } else if (e.key === 'End') {
        e.preventDefault();
        setActiveSection(TABS[TABS.length - 1], { focusTab: true });
      }
    });
  }

  // Clicking the platform pill jumps straight to Features -> Current tab capture.
  $('platformBadge')?.addEventListener('click', () => {
    setActiveSection('features');
  });

  // Fetch log filter pills + Refresh / Clear actions.
  for (const pill of document.querySelectorAll('[data-log-kind]')) {
    pill.addEventListener('click', () => {
      setLogFilter(pill.getAttribute('data-log-kind') || 'all');
    });
  }

  $('refreshLogsBtn')?.addEventListener('click', () => {
    void loadFetchLogs();
  });

  $('clearLogsBtn')?.addEventListener('click', async () => {
    const clearBtn = $('clearLogsBtn');
    const seq = ++fetchLogSeq;
    if (clearBtn) clearBtn.disabled = true;
    try {
      const ok = await new Promise((resolve) => {
        try {
          chrome.runtime.sendMessage({ type: 'NOTES_DCARD_CLEAR_FETCH_LOG' }, (res) => {
            if (chrome.runtime.lastError || !res?.ok) {
              resolve(false);
              return;
            }
            resolve(true);
          });
        } catch {
          resolve(false);
        }
      });
      if (!ok) {
        const latest = await chrome.storage.local.get(['dcardFetchLog', 'dcardConfig']);
        const vaultId = latest.dcardConfig?.vaultId || '';
        const list = Array.isArray(latest.dcardFetchLog) ? latest.dcardFetchLog : [];
        const kept = list.filter((e) => e && (vaultId ? e.vaultId !== vaultId : Boolean(e.vaultId)));
        await chrome.storage.local.set({ dcardFetchLog: kept });
      }
      if (seq === fetchLogSeq) {
        cachedLogs = [];
        renderFetchLogs();
      }
    } finally {
      if (clearBtn) clearBtn.disabled = false;
    }
  });

  const openNotesSettings = () => {
    void chrome.tabs.create({ url: currentNotesSettingsUrl }).catch(() => undefined);
  };
  $('headerNotesBtn')?.addEventListener('click', openNotesSettings);
  $('openNotesBtn')?.addEventListener('click', openNotesSettings);
  $('openNotesSettingsBtn')?.addEventListener('click', openNotesSettings);

  $('openDcardVerifyBtn')?.addEventListener('click', () => {
    void chrome.tabs.create({ url: 'https://www.dcard.tw/f' }).catch(() => undefined);
  });

  $('shortMediaAutoUnlockCheck')?.addEventListener('change', async () => {
    const enabled = $('shortMediaAutoUnlockCheck').checked;
    await chrome.storage.local.set({ shortMediaAutoUnlock: enabled });
    const latest = await chrome.storage.local.get(['shortMediaBlockAdPopups', 'stats']);
    refreshShortMediaUI(enabled, latest.shortMediaBlockAdPopups, latest.stats || {});
    showStatus(
      $('shortMediaStatus'),
      enabled ? 'Auto date-password unlock enabled for any tab.' : 'Auto date-password unlock paused.',
    );
  });

  $('shortMediaBlockPopupsCheck')?.addEventListener('change', async () => {
    const enabled = $('shortMediaBlockPopupsCheck').checked;
    await chrome.storage.local.set({ shortMediaBlockAdPopups: enabled });
    chrome.runtime.sendMessage({ type: 'NOTES_SYNC_SHORT_MEDIA_PREFS' }, () => {
      void chrome.runtime.lastError;
    });
    const latest = await chrome.storage.local.get(['shortMediaAutoUnlock', 'stats']);
    refreshShortMediaUI(latest.shortMediaAutoUnlock, enabled, latest.stats || {});
    showStatus(
      $('shortMediaStatus'),
      enabled ? 'Ad popup blocking enabled on image & video sites.' : 'Ad popup blocking paused.',
    );
  });

  $('devTrackLinksCheck')?.addEventListener('change', async () => {
    const enabled = $('devTrackLinksCheck').checked;
    devTrackEnabled = enabled;
    await chrome.storage.local.set({ devTrackDcardLinks: enabled });
    renderDevLinkHosts();
    showStatus(
      $('devLinkStatus'),
      enabled
        ? 'Tracking external link domains opened from Dcard Space (hostnames only).'
        : 'Dcard link domain tracking paused.',
    );
  });

  $('copyDevLinksBtn')?.addEventListener('click', async () => {
    const valid = cachedDevHosts.filter((item) => item && typeof item.host === 'string');
    const unsupported = valid
      .filter((item) => !isSupportedShortMediaHost(item.host))
      .sort((a, b) => (b.count || 0) - (a.count || 0));
    const list = unsupported.length > 0 ? unsupported : [...valid].sort((a, b) => (b.count || 0) - (a.count || 0));
    if (!list.length) return;
    const prefix = unsupported.length > 0 ? 'Unsupported Dcard link domains: ' : 'Opened Dcard link domains: ';
    const summary = prefix + list.map((item) => `${item.host} (${Math.max(1, Number(item.count) || 1)})`).join(', ');
    try {
      await navigator.clipboard.writeText(summary);
      showStatus($('devLinkStatus'), 'Copied domain summary to clipboard.');
    } catch {
      showStatus($('devLinkStatus'), summary);
    }
  });

  $('clearDevLinksBtn')?.addEventListener('click', async () => {
    const clearBtn = $('clearDevLinksBtn');
    const seq = ++devHostsSeq;
    if (clearBtn) clearBtn.disabled = true;
    try {
      const ok = await new Promise((resolve) => {
        try {
          chrome.runtime.sendMessage({ type: 'NOTES_DEV_CLEAR_DCARD_LINK_HOSTS' }, (res) => {
            if (chrome.runtime.lastError || !res?.ok) {
              resolve(false);
              return;
            }
            resolve(true);
          });
        } catch {
          resolve(false);
        }
      });
      if (!ok) {
        await chrome.storage.local.set({ devDcardLinkHosts: [] });
      }
      if (seq === devHostsSeq) {
        cachedDevHosts = [];
        renderDevLinkHosts();
        showStatus($('devLinkStatus'), 'Cleared tracked domains.');
      }
    } finally {
      if (clearBtn) clearBtn.disabled = false;
    }
  });

  $('autoCheck')?.addEventListener('change', async () => {
    if (!activePlatform) return;
    const cur = (await chrome.storage.local.get(['autoCapture'])).autoCapture || {};
    cur[activePlatform] = $('autoCheck').checked;
    await chrome.storage.local.set({ autoCapture: cur });
    showStatus($('resultMsg'), $('autoCheck').checked ? 'Auto-capture enabled for this site.' : 'Auto-capture paused.');
  });

  $('syncBtn')?.addEventListener('click', () => {
    if (activeTabId === null || !activePlatform || isSyncingTab) return;
    const syncBtn = $('syncBtn');
    isSyncingTab = true;
    syncBtn.disabled = true;
    syncBtn.textContent = 'Syncing…';
    showStatus($('resultMsg'), '');
    chrome.tabs.sendMessage(activeTabId, { type: 'NOTES_SYNC_NOW' }, async (res) => {
      isSyncingTab = false;
      syncBtn.textContent = 'Sync visible posts';
      const latest = await chrome.storage.local.get(['tokens', 'stats']);
      const hasToken = !!(latest.tokens?.[activePlatform] || '').trim();
      syncBtn.disabled = !activePlatform || !hasToken;
      renderStats(latest.stats || {});
      if (chrome.runtime.lastError) {
        showStatus($('resultMsg'), 'Reload this tab once so the extension can read its posts.', true);
        return;
      }
      if (!res || res.error) {
        showStatus($('resultMsg'), res?.error || 'Sync failed.', true);
        return;
      }
      if (res.found === 0) {
        showStatus($('resultMsg'), 'No visible posts found on screen yet — scroll slightly and try again.');
        return;
      }
      const parts = [`Imported ${res.imported || 0} new`];
      if (res.updated > 0) parts.push(`${res.updated} updated`);
      parts.push(`${res.skipped || 0} already synced`);
      showStatus($('resultMsg'), `${parts.join(' · ')}.`);
    });
  });

  $('resetDcardPairingBtn')?.addEventListener('click', async () => {
    const existing = await chrome.storage.local.get(['pushUrl', 'tokens', 'autoCapture', 'stats', 'dcardConfig']);
    const nextTokens = { ...(existing.tokens || {}) };
    delete nextTokens.dcard;
    const nextDcardConfig = {
      ...(existing.dcardConfig || {}),
      vaultId: null,
      spaceName: null,
      pushUrl: null,
      autoSyncMinutes: 0,
    };
    await chrome.storage.local.set({ tokens: nextTokens, dcardConfig: nextDcardConfig });
    const dcardTokEl = $('tok-dcard');
    if (dcardTokEl) dcardTokEl.value = '';
    chrome.runtime.sendMessage({ type: 'NOTES_DCARD_UPDATE_ALARM', autoSyncMinutes: 0 }, () => {
      void chrome.runtime.lastError;
    });
    chrome.runtime.sendMessage({ type: 'NOTES_SYNC_CUSTOM_BRIDGE_ORIGIN' }, () => {
      void chrome.runtime.lastError;
    });
    refreshTabUI(
      existing.pushUrl || DEFAULT_PUSH_URL,
      nextTokens,
      existing.autoCapture || {},
      existing.stats || {},
      nextDcardConfig,
      { scanPreview: true },
    );
    showStatus($('dcardSettingsMsg'), 'Dcard pairing cleared. You can now pair from any Notes Space.');
    void loadFetchLogs();
  });

  $('settingsForm')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const nextPushUrl = $('pushUrl').value.trim();
    const parsedPush = validatePushUrl(nextPushUrl);
    if (!parsedPush) {
      showStatus($('saveMsg'), 'Push URL must use HTTPS (HTTP is only allowed for localhost / 127.0.0.1 / ::1).', true);
      return;
    }
    const originPattern = `${parsedPush.origin}/*`;

    const nextTokens = {};
    for (const p of PLATFORMS) {
      const val = ($(`tok-${p}`)?.value || '').trim();
      if (val) nextTokens[p] = val;
    }

    const existing = await chrome.storage.local.get(['tokens', 'pushUrl', 'dcardConfig']);
    const dcardChanged =
      (existing.tokens?.dcard || '') !== (nextTokens.dcard || '') || (existing.pushUrl || '') !== parsedPush.href;
    const nextDcardConfig = dcardChanged
      ? { ...(existing.dcardConfig || {}), vaultId: null, spaceName: null, pushUrl: null }
      : existing.dcardConfig;
    const savePromise = chrome.storage.local.set({
      pushUrl: parsedPush.href,
      tokens: nextTokens,
      ...(nextDcardConfig ? { dcardConfig: nextDcardConfig } : {}),
    });

    let permWarning = '';
    if (originPattern && !originPattern.startsWith('https://notes-app.yuncheng-dev.workers.dev/')) {
      try {
        const already = await chrome.permissions.contains({ origins: [originPattern] });
        if (!already) {
          const granted = await chrome.permissions.request({ origins: [originPattern] });
          if (!granted) {
            permWarning = ' Settings saved, but host permission was declined — grant it to sync with this custom URL.';
          }
        }
      } catch (err) {
        permWarning = ` Settings saved, but could not request host permission (${err instanceof Error ? err.message : 'denied'}).`;
      }
    }

    await savePromise;
    chrome.runtime.sendMessage({ type: 'NOTES_SYNC_CUSTOM_BRIDGE_ORIGIN' }, () => {
      void chrome.runtime.lastError;
    });
    const latest = await chrome.storage.local.get(['autoCapture', 'stats', 'dcardConfig']);
    refreshTabUI(parsedPush.href, nextTokens, latest.autoCapture || {}, latest.stats || {}, latest.dcardConfig || {}, {
      scanPreview: true,
    });
    if (dcardChanged) void loadFetchLogs();
    if (permWarning) {
      showStatus($('saveMsg'), permWarning.trim(), true);
    } else {
      showStatus($('saveMsg'), 'Settings saved.');
    }
  });

  // Live updates while popup stays open (logs, tracked domains, stats, and toggles stay in sync).
  chrome.storage.onChanged?.addListener((changes, area) => {
    if (area !== 'local') return;
    if ((changes.dcardFetchLog || changes.dcardConfig) && activeSection === 'logs') {
      void loadFetchLogs();
    }
    if (changes.devDcardLinkHosts || changes.devTrackDcardLinks) {
      void loadDevLinkHosts();
    }
    const tokenOrConfigChanged = Boolean(changes.tokens || changes.pushUrl);
    if (
      changes.stats ||
      changes.dcardConfig ||
      changes.tokens ||
      changes.pushUrl ||
      changes.autoCapture ||
      changes.shortMediaAutoUnlock ||
      changes.shortMediaBlockAdPopups
    ) {
      void refreshAllFromStorage({ scanPreview: tokenOrConfigChanged });
    }
  });
}

void init().catch(() => undefined);
