const extractors = globalThis.NotesFeedExtractors || {};
const DEFAULT_PUSH_URL = extractors.DEFAULT_PUSH_URL || 'https://notes-app.yuncheng-dev.workers.dev/api/feeds/push';
const DEFAULT_DCARD_BOARDS = ['trending', 'tech_job', 'stock'];
const PLATFORMS = ['instagram', 'threads', 'x', 'facebook', 'dcard'];
const LABELS = { instagram: 'Instagram', threads: 'Threads', x: 'X', facebook: 'Facebook', dcard: 'Dcard' };

const $ = (id) => document.getElementById(id);

let activeTabId = null;
let activePlatform = null;

function detectPlatform(url) {
  return typeof extractors.detectPlatformFromUrl === 'function' ? extractors.detectPlatformFromUrl(url) : null;
}

function showStatus(el, text, isErr = false) {
  el.textContent = text;
  el.classList.toggle('is-err', isErr);
  el.hidden = !text;
}

function parseBoardInput(raw) {
  const out = [];
  const seen = new Set();
  for (const part of String(raw || '').split(/[,，\s]+/)) {
    const clean = part.trim().replace(/^\/?f\//i, '').replace(/\/+$/, '').toLowerCase();
    if (!/^[a-z0-9_]{1,40}$/.test(clean) || seen.has(clean)) continue;
    seen.add(clean);
    out.push(clean);
    if (out.length >= 8) break;
  }
  return out;
}

function renderStats(stats) {
  const footer = $('statsFooter');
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
  const errNote = st.lastError ? ` · Error: ${st.lastError}` : '';
  footer.textContent = `Last ${LABELS[key]} sync: ${ago} · ${st.totalImported || 0} total imported${errNote}`;
}

function refreshDcardBgUI(tokens, dcardConfig) {
  const hasDcardToken = !!(tokens.dcard || '').trim();
  const badge = $('dcardBgBadge');
  const btn = $('syncDcardBgBtn');
  badge.textContent = hasDcardToken ? 'Ready' : 'No token';
  badge.classList.toggle('is-live', hasDcardToken);
  btn.disabled = !hasDcardToken;
  const boards = Array.isArray(dcardConfig?.boards) && dcardConfig.boards.length ? dcardConfig.boards : DEFAULT_DCARD_BOARDS;
  if (!$('dcardBoardsInput').value.trim()) {
    $('dcardBoardsInput').value = boards.join(', ');
  }
  $('dcardLimitSelect').value = String([10, 20, 30].includes(Number(dcardConfig?.postsPerBoard)) ? Number(dcardConfig.postsPerBoard) : 20);
  $('dcardAutoSelect').value = String([0, 30, 60, 180].includes(Number(dcardConfig?.autoSyncMinutes)) ? Number(dcardConfig.autoSyncMinutes) : 0);
}

function refreshTabUI(tokens, autoCapture, stats, dcardConfig, openSettingsIfMissing = false) {
  const badge = $('platformBadge');
  const status = $('tabStatus');
  const syncBtn = $('syncBtn');
  const autoWrap = $('autoWrap');
  const autoCheck = $('autoCheck');

  refreshDcardBgUI(tokens, dcardConfig);

  if (!activePlatform) {
    badge.textContent = 'Ready';
    badge.classList.remove('is-live');
    syncBtn.disabled = true;
    autoWrap.hidden = true;
    status.textContent =
      'Open Instagram, Threads, X, Facebook, or Dcard to sync the current tab — or use Dcard background sync below from any tab.';
    renderStats(stats);
    return;
  }

  badge.textContent = LABELS[activePlatform];
  badge.classList.add('is-live');
  const hasToken = !!(tokens[activePlatform] || '').trim();
  if (!hasToken) {
    syncBtn.disabled = true;
    autoWrap.hidden = true;
    autoCheck.checked = false;
    status.textContent = `Paste a ${LABELS[activePlatform]} Push bridge token in Settings to start syncing.`;
    if (openSettingsIfMissing) {
      $('settingsPanel').hidden = false;
      $('syncPanel').hidden = true;
      $('toggleSettings').textContent = 'Back';
    }
  } else {
    syncBtn.disabled = false;
    autoWrap.hidden = false;
    autoCheck.checked = !!autoCapture[activePlatform];
    if (activeTabId !== null) {
      chrome.tabs.sendMessage(activeTabId, { type: 'NOTES_SCAN_PREVIEW' }, (res) => {
        if (chrome.runtime.lastError || !res) {
          status.textContent = `Ready on ${LABELS[activePlatform]}. Reload the tab if this is your first sync after installing.`;
          return;
        }
        status.textContent = `Found ${res.count} visible ${res.count === 1 ? 'post' : 'posts'} on ${LABELS[activePlatform]}.`;
      });
    }
  }
  renderStats(stats);
}

async function persistDcardBgConfig() {
  const prev = (await chrome.storage.local.get(['dcardConfig'])).dcardConfig || {};
  const boards = parseBoardInput($('dcardBoardsInput').value);
  const postsPerBoard = Number($('dcardLimitSelect').value) || 20;
  const autoSyncMinutes = Number($('dcardAutoSelect').value) || 0;
  const nextConfig = {
    ...prev,
    boards: boards.length ? boards : DEFAULT_DCARD_BOARDS,
    postsPerBoard,
    sort: 'popular',
    autoSyncMinutes,
  };
  await chrome.storage.local.set({ dcardConfig: nextConfig });
  chrome.runtime.sendMessage({ type: 'NOTES_DCARD_UPDATE_ALARM', autoSyncMinutes }, () => void chrome.runtime.lastError);
  return nextConfig;
}

async function init() {
  const data = await chrome.storage.local.get(['pushUrl', 'tokens', 'autoCapture', 'stats', 'dcardConfig']);
  const tokens = data.tokens || {};
  const autoCapture = data.autoCapture || {};
  const stats = data.stats || {};
  const dcardConfig = data.dcardConfig || {};

  $('pushUrl').value = data.pushUrl || DEFAULT_PUSH_URL;
  for (const p of PLATFORMS) {
    $(`tok-${p}`).value = tokens[p] || '';
  }

  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  activeTabId = tab?.id ?? null;
  activePlatform = detectPlatform(tab?.url);

  refreshTabUI(tokens, autoCapture, stats, dcardConfig, true);

  $('toggleSettings').addEventListener('click', async () => {
    const opening = $('settingsPanel').hidden;
    $('settingsPanel').hidden = !opening;
    $('syncPanel').hidden = opening;
    $('toggleSettings').textContent = opening ? 'Back' : 'Settings';
    if (!opening) {
      const latest = await chrome.storage.local.get(['tokens', 'autoCapture', 'stats', 'dcardConfig']);
      refreshTabUI(latest.tokens || {}, latest.autoCapture || {}, latest.stats || {}, latest.dcardConfig || {}, false);
    }
  });

  $('autoCheck').addEventListener('change', async () => {
    if (!activePlatform) return;
    const cur = (await chrome.storage.local.get(['autoCapture'])).autoCapture || {};
    cur[activePlatform] = $('autoCheck').checked;
    await chrome.storage.local.set({ autoCapture: cur });
    showStatus($('resultMsg'), $('autoCheck').checked ? 'Auto-capture enabled for this site.' : 'Auto-capture paused.');
  });

  for (const id of ['dcardBoardsInput', 'dcardLimitSelect', 'dcardAutoSelect']) {
    $(id).addEventListener('change', () => {
      void persistDcardBgConfig().then((cfg) => {
        const mins = cfg.autoSyncMinutes;
        showStatus(
          $('dcardBgMsg'),
          mins > 0
            ? `Saved (${cfg.boards.length} boards · auto-sync every ${mins >= 60 ? `${mins / 60}h` : `${mins}m`}).`
            : `Saved (${cfg.boards.length} boards).`,
        );
      });
    });
  }

  $('syncDcardBgBtn').addEventListener('click', async () => {
    const btn = $('syncDcardBgBtn');
    const cfg = await persistDcardBgConfig();
    btn.disabled = true;
    btn.textContent = 'Syncing boards in background…';
    showStatus($('dcardBgMsg'), '');
    chrome.runtime.sendMessage(
      {
        type: 'NOTES_DCARD_SYNC_BOARDS',
        boards: cfg.boards,
        postsPerBoard: cfg.postsPerBoard,
      },
      async (res) => {
        btn.disabled = false;
        btn.textContent = 'Sync Dcard boards now';
        const latest = await chrome.storage.local.get(['stats']);
        renderStats(latest.stats || {});
        if (chrome.runtime.lastError || !res) {
          showStatus($('dcardBgMsg'), chrome.runtime.lastError?.message || 'Background sync failed.', true);
          return;
        }
        if (!res.ok) {
          showStatus($('dcardBgMsg'), res.error || 'Background sync failed.', true);
          return;
        }
        const parts = [`${res.boardsSynced || 0} ${res.boardsSynced === 1 ? 'board' : 'boards'}`, `${res.imported || 0} new`];
        if (res.updated > 0) parts.push(`${res.updated} updated`);
        showStatus($('dcardBgMsg'), `Synced ${parts.join(' · ')}.`);
      },
    );
  });

  $('syncBtn').addEventListener('click', () => {
    if (activeTabId === null || !activePlatform) return;
    const syncBtn = $('syncBtn');
    syncBtn.disabled = true;
    syncBtn.textContent = 'Syncing…';
    showStatus($('resultMsg'), '');
    chrome.tabs.sendMessage(activeTabId, { type: 'NOTES_SYNC_NOW' }, async (res) => {
      syncBtn.disabled = false;
      syncBtn.textContent = 'Sync visible posts';
      const latest = await chrome.storage.local.get(['stats']);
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

  $('settingsForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    const pushUrl = $('pushUrl').value.trim();
    let originPattern = '';
    try {
      const u = new URL(pushUrl);
      if (u.protocol !== 'https:' && u.protocol !== 'http:') throw new Error();
      originPattern = `${u.origin}/*`;
    } catch {
      showStatus($('saveMsg'), 'Enter a valid http(s) Push URL.', true);
      return;
    }

    const nextTokens = {};
    for (const p of PLATFORMS) {
      const val = $(`tok-${p}`).value.trim();
      if (val) nextTokens[p] = val;
    }

    // Persist settings BEFORE requesting optional host permissions, because Chrome's permission prompt can blur
    // and close the extension popup before an `await permissions.request(...)` resolves.
    const existing = await chrome.storage.local.get(['tokens', 'pushUrl', 'dcardConfig']);
    const dcardChanged =
      (existing.tokens?.dcard || '') !== (nextTokens.dcard || '') || (existing.pushUrl || '') !== pushUrl;
    const nextDcardConfig = dcardChanged
      ? { ...(existing.dcardConfig || {}), vaultId: null, pushUrl: null }
      : existing.dcardConfig;
    const savePromise = chrome.storage.local.set({
      pushUrl,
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
    const latest = await chrome.storage.local.get(['autoCapture', 'stats', 'dcardConfig']);
    refreshTabUI(nextTokens, latest.autoCapture || {}, latest.stats || {}, latest.dcardConfig || {}, false);
    if (permWarning) {
      showStatus($('saveMsg'), permWarning.trim(), true);
    } else {
      showStatus($('saveMsg'), 'Saved! Click Back to sync.');
    }
  });
}

void init();
