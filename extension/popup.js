const extractors = globalThis.NotesFeedExtractors || {};
const DEFAULT_PUSH_URL = extractors.DEFAULT_PUSH_URL || 'https://notes-app.yuncheng-dev.workers.dev/api/feeds/push';
const DEFAULT_DCARD_BOARDS = ['trending', 'tech_job', 'stock'];
const PLATFORMS = ['instagram', 'threads', 'x', 'facebook', 'dcard'];
const LABELS = { instagram: 'Instagram', threads: 'Threads', x: 'X', facebook: 'Facebook', dcard: 'Dcard' };

const $ = (id) => document.getElementById(id);

let activeTabId = null;
let activePlatform = null;
let currentNotesSettingsUrl = 'https://notes-app.yuncheng-dev.workers.dev/vaults/spaces';

function detectPlatform(url) {
  return typeof extractors.detectPlatformFromUrl === 'function' ? extractors.detectPlatformFromUrl(url) : null;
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

function showStatus(el, text, isErr = false) {
  el.textContent = text;
  el.classList.toggle('is-err', isErr);
  el.hidden = !text;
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
  const rlUntil = key === 'dcard' && typeof st.rateLimitedUntil === 'number' ? st.rateLimitedUntil : 0;
  const activeRl = rlUntil > Date.now();
  const isStaleRlErr =
    key === 'dcard' &&
    !activeRl &&
    !st.needsVerification &&
    typeof st.lastError === 'string' &&
    /429|rate[- ]limit/i.test(st.lastError);
  let errNote = '';
  if (activeRl) {
    const leftMins = Math.max(1, Math.ceil((rlUntil - Date.now()) / 60_000));
    errNote = ` · Rate-limited (auto-sync resumes in ~${leftMins}m)`;
  } else if (st.lastError && !isStaleRlErr) {
    errNote = ` · Error: ${st.lastError}`;
  }
  footer.textContent = `Last ${LABELS[key]} sync: ${ago} · ${st.totalImported || 0} total imported${errNote}`;
}

function refreshDcardBgUI(pushUrl, tokens, dcardConfig) {
  const hasDcardToken = !!(tokens.dcard || '').trim();
  const badge = $('dcardBgBadge');
  const titleEl = $('dcardSpaceTitle');
  const summaryEl = $('dcardBgSummary');
  const chipsEl = $('dcardBoardChips');
  const syncBtn = $('syncDcardBgBtn');
  const openBtn = $('openNotesBtn');

  const baseOrigin = originOf(dcardConfig?.pushUrl || pushUrl || DEFAULT_PUSH_URL);
  currentNotesSettingsUrl = dcardConfig?.vaultId
    ? `${baseOrigin}/vault/${encodeURIComponent(dcardConfig.vaultId)}/feeds`
    : `${baseOrigin}/vaults/spaces`;

  badge.textContent = hasDcardToken ? 'Connected' : 'Not connected';
  badge.classList.toggle('is-live', hasDcardToken);
  syncBtn.hidden = !hasDcardToken;
  syncBtn.disabled = !hasDcardToken;

  if (!hasDcardToken) {
    titleEl.textContent = 'Dcard sync';
    summaryEl.textContent =
      'Open your Dcard Space in Notes to connect automatically — no manual token or board typing needed.';
    chipsEl.hidden = true;
    chipsEl.textContent = '';
    openBtn.textContent = 'Open Notes Spaces ↗';
    openBtn.classList.add('btn--primary');
    return;
  }

  openBtn.textContent = 'Manage in Notes ↗';
  openBtn.classList.remove('btn--primary');
  titleEl.textContent = dcardConfig?.spaceName || 'Dcard Space';
  const boards =
    Array.isArray(dcardConfig?.boards) && dcardConfig.boards.length ? dcardConfig.boards : DEFAULT_DCARD_BOARDS;
  const limit = Number(dcardConfig?.postsPerBoard) || 20;
  const mins = Number(dcardConfig?.autoSyncMinutes) || 0;
  const sched = mins > 0 ? `Auto-sync every ${mins >= 60 ? `${mins / 60}h` : `${mins}m`}` : 'Passive capture + manual sync';
  summaryEl.textContent = `Managed by Notes · ${limit} posts/board · ${sched}`;

  chipsEl.textContent = '';
  for (const b of boards) {
    const chip = document.createElement('span');
    chip.className = 'chip';
    chip.textContent = b;
    chipsEl.appendChild(chip);
  }
  chipsEl.hidden = boards.length === 0;
}

function refreshTabUI(pushUrl, tokens, autoCapture, stats, dcardConfig) {
  const badge = $('platformBadge');
  const status = $('tabStatus');
  const syncBtn = $('syncBtn');
  const autoWrap = $('autoWrap');
  const autoCheck = $('autoCheck');
  const tabCard = $('tabSyncCard');

  refreshDcardBgUI(pushUrl, tokens, dcardConfig);

  if (!activePlatform) {
    badge.textContent = 'Ready';
    badge.classList.remove('is-live');
    tabCard.hidden = true;
    renderStats(stats);
    return;
  }

  tabCard.hidden = false;
  badge.textContent = LABELS[activePlatform];
  badge.classList.add('is-live');
  const hasToken = !!(tokens[activePlatform] || '').trim();
  if (!hasToken) {
    syncBtn.disabled = true;
    autoWrap.hidden = true;
    autoCheck.checked = false;
    status.textContent =
      activePlatform === 'dcard'
        ? 'Connect your Dcard Space in Notes to enable syncing.'
        : `Add a ${LABELS[activePlatform]} bridge token in Manual setup to sync this tab.`;
  } else {
    syncBtn.disabled = false;
    autoWrap.hidden = false;
    autoCheck.checked = !!autoCapture[activePlatform];
    if (activeTabId !== null) {
      chrome.tabs.sendMessage(activeTabId, { type: 'NOTES_SCAN_PREVIEW' }, (res) => {
        if (chrome.runtime.lastError || !res) {
          status.textContent = `Ready on ${LABELS[activePlatform]}. Reload the tab once if this is your first sync.`;
          return;
        }
        status.textContent = `Found ${res.count} visible ${res.count === 1 ? 'post' : 'posts'} on ${LABELS[activePlatform]}.`;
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

async function init() {
  const data = await chrome.storage.local.get([
    'pushUrl',
    'tokens',
    'autoCapture',
    'stats',
    'dcardConfig',
    'shortMediaAutoUnlock',
    'shortMediaBlockAdPopups',
  ]);
  const pushUrl = data.pushUrl || DEFAULT_PUSH_URL;
  const tokens = data.tokens || {};
  const autoCapture = data.autoCapture || {};
  const stats = data.stats || {};
  const dcardConfig = data.dcardConfig || {};

  $('pushUrl').value = pushUrl;
  for (const p of PLATFORMS) {
    $(`tok-${p}`).value = tokens[p] || '';
  }

  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  activeTabId = tab?.id ?? null;
  activePlatform = detectPlatform(tab?.url);

  refreshTabUI(pushUrl, tokens, autoCapture, stats, dcardConfig);
  refreshShortMediaUI(data.shortMediaAutoUnlock, data.shortMediaBlockAdPopups, stats);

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

  $('toggleSettings').addEventListener('click', async () => {
    const opening = $('settingsPanel').hidden;
    $('settingsPanel').hidden = !opening;
    $('syncPanel').hidden = opening;
    $('toggleSettings').textContent = opening ? 'Back' : 'Manual setup';
    if (!opening) {
      const latest = await chrome.storage.local.get([
        'pushUrl',
        'tokens',
        'autoCapture',
        'stats',
        'dcardConfig',
        'shortMediaAutoUnlock',
        'shortMediaBlockAdPopups',
      ]);
      refreshTabUI(
        latest.pushUrl || DEFAULT_PUSH_URL,
        latest.tokens || {},
        latest.autoCapture || {},
        latest.stats || {},
        latest.dcardConfig || {},
      );
      refreshShortMediaUI(latest.shortMediaAutoUnlock, latest.shortMediaBlockAdPopups, latest.stats || {});
    }
  });

  $('openNotesBtn').addEventListener('click', () => {
    void chrome.tabs.create({ url: currentNotesSettingsUrl }).catch(() => undefined);
  });

  $('autoCheck').addEventListener('change', async () => {
    if (!activePlatform) return;
    const cur = (await chrome.storage.local.get(['autoCapture'])).autoCapture || {};
    cur[activePlatform] = $('autoCheck').checked;
    await chrome.storage.local.set({ autoCapture: cur });
    showStatus($('resultMsg'), $('autoCheck').checked ? 'Auto-capture enabled for this site.' : 'Auto-capture paused.');
  });

  $('syncDcardBgBtn').addEventListener('click', () => {
    const btn = $('syncDcardBgBtn');
    btn.disabled = true;
    btn.textContent = 'Syncing Dcard…';
    showStatus($('dcardBgMsg'), '');
    chrome.runtime.sendMessage({ type: 'NOTES_DCARD_SYNC_BOARDS' }, async (res) => {
      btn.disabled = false;
      btn.textContent = 'Sync Dcard now';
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
      const count = res.boardsSynced || 0;
      const parts = [`${count} ${count === 1 ? 'board' : 'boards'}`, `${res.imported || 0} new`];
      if (res.updated > 0) parts.push(`${res.updated} updated`);
      showStatus($('dcardBgMsg'), `Synced ${parts.join(' · ')}.`);
    });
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
    $('tok-dcard').value = '';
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
    );
    showStatus($('saveMsg'), 'Dcard pairing cleared. You can now pair from any Notes Space.');
  });

  $('settingsForm').addEventListener('submit', async (e) => {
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
      const val = $(`tok-${p}`).value.trim();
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
    refreshTabUI(parsedPush.href, nextTokens, latest.autoCapture || {}, latest.stats || {}, latest.dcardConfig || {});
    if (permWarning) {
      showStatus($('saveMsg'), permWarning.trim(), true);
    } else {
      showStatus($('saveMsg'), 'Saved! Click Back to sync.');
    }
  });
}

void init().catch(() => undefined);
