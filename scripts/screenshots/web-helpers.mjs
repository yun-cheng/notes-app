/**
 * Shared Playwright helpers for Web screenshot and flow-video capture scripts.
 */
import { existsSync } from 'node:fs';

export function arg(name, fallback = '') {
  const idx = process.argv.indexOf(name);
  return idx >= 0 && idx + 1 < process.argv.length ? process.argv[idx + 1] : fallback;
}

export const systemChrome = process.env.CI
  ? undefined
  : [
      '/usr/bin/google-chrome',
      '/usr/bin/chromium',
      '/usr/bin/chromium-browser',
      '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    ].find((p) => existsSync(p));

export async function settle(page, extraMs = 450, { waitForImages = false } = {}) {
  await page
    .waitForFunction(
      () => {
        if (document.querySelectorAll('.boot').length > 0) return false;
        const main = document.querySelector('#root main');
        return !!main && (main.textContent?.trim().length ?? 0) > 0;
      },
      { timeout: 20_000 },
    )
    .catch(() => {});
  if (waitForImages) {
    await page.evaluate(() => document.fonts?.ready).catch(() => {});
    await page
      .waitForFunction(
        () =>
          Array.from(document.images)
            .filter((img) => img.offsetParent !== null)
            .every((img) => img.complete && img.naturalWidth > 0),
        { timeout: 8_000 },
      )
      .catch(() => {});
  }
  await page.waitForTimeout(extraMs);
}

/** Waits until background sync is idle after completing a sync and the journal feed has stabilized with bubbles. */
export async function waitForSyncedFeed(page, { timeoutMs = 30_000, settleMs = 600 } = {}) {
  await page.waitForFunction(
    () => {
      const badge = document.querySelector('.sync-badge.is-synced');
      if (!badge) return false;
      const syncState = badge.getAttribute('data-sync-state');
      const synced = badge.getAttribute('data-synced');
      if (syncState && syncState !== 'idle') return false;
      if (synced && synced !== '1') return false;
      return document.querySelectorAll('.bubble').length >= 3;
    },
    { timeout: timeoutMs },
  );
  // Wait briefly until the header card count / bubble list stops changing from trailing sync batches.
  const readFeedKey = () =>
    page.evaluate(() => {
      const head = document.querySelector('.page__head h1') ?? document.querySelector('.page__head');
      const heading = head?.textContent?.trim() ?? '';
      const count = document.querySelectorAll('.bubble').length;
      return `${heading}|${count}`;
    });
  let prev = await readFeedKey();
  for (let i = 0; i < 6; i++) {
    await page.waitForTimeout(300);
    const cur = await readFeedKey();
    if (cur === prev) break;
    prev = cur;
  }
  if (settleMs > 0) await page.waitForTimeout(settleMs);
}

/**
 * Signs into the local demo account and discovers canonical Personal, Family (shared),
 * PIN-locked Diary vaults plus a representative unlocked note card ID.
 */
export async function signInDemo(page, baseURL) {
  await page.goto(`${baseURL}/demo`, { waitUntil: 'domcontentloaded', timeout: 25_000 });
  await page.waitForURL((u) => !u.pathname.startsWith('/demo'), { timeout: 20_000 });
  await settle(page, 800);
  const meta = await page.evaluate(async () => {
    const me = await fetch('/api/me').then((r) => r.json()).catch(() => ({ vaults: [] }));
    const vaults = Array.isArray(me?.vaults) ? me.vaults : [];
    const personal = vaults.find((v) => v.name === 'Personal' && v.lock !== 'pin') ?? vaults.find((v) => v.lock !== 'pin');
    const shared = vaults.find((v) => v.name === 'Family' && v.lock !== 'pin') ?? vaults.find((v) => (v.members ?? 1) > 1 && v.lock !== 'pin') ?? null;
    const locked = vaults.find((v) => v.name === 'Diary' && v.lock === 'pin') ?? vaults.find((v) => v.lock === 'pin') ?? null;
    const lockedIds = new Set(vaults.filter((v) => v.lock === 'pin').map((v) => v.id));
    const pull = await fetch('/api/sync/pull?since=0').then((r) => r.json()).catch(() => ({ records: [] }));
    const records = Array.isArray(pull?.records) ? pull.records : [];
    const preferred = records.find((r) => r.id === 'demo-note-launch' && !r.deleted);
    const fallback = records.find((r) => {
      if (r.deleted || lockedIds.has(r.vault_id)) return false;
      if (personal && r.vault_id !== personal.id) return false;
      try {
        const p = JSON.parse(r.payload);
        return (p.type === 'note' || p.type === 'todo') && !p.archived && !p.template && p.title;
      } catch {
        return false;
      }
    });
    return {
      personalVaultId: personal?.id ?? null,
      sharedVaultId: shared?.id ?? null,
      lockedVaultId: locked?.id ?? null,
      sampleCardId: preferred?.id ?? fallback?.id ?? null,
    };
  });
  return meta;
}

/**
 * Picks a plain text note bubble near the bottom of the feed, avoiding voice, photo,
 * file-chip, synthetic demo-flow notes, and optionally todo bubbles.
 */
export async function pickPlainBubble(page, offsetFromEnd = 1, { excludeTodo = false } = {}) {
  const todoPart = excludeTodo ? ':not(:has(.check))' : '';
  const selector = `.bubble:not(:has(.voice)):not(:has(img)):not(:has(.file-chip))${todoPart}`;
  const plainBubbles = page.locator(selector).filter({ hasNotText: 'Quick weekend packing checklist' });
  const plainCount = await plainBubbles.count();
  const list = plainCount >= offsetFromEnd ? plainBubbles : page.locator('.bubble');
  // Index from the end with negative nth(): the feed is virtualized, so an absolute index computed from
  // count() goes stale as bubbles mount/unmount between counting and clicking.
  const target = offsetFromEnd === 1 ? list.last() : list.nth(-offsetFromEnd);
  await target.scrollIntoViewIfNeeded().catch(() => {});
  await page.waitForTimeout(200);
  return target;
}

/**
 * Opens the entry context menu on a plain bubble with retries. Background sync/layout shifts
 * can dismiss the menu via its scroll-to-close listener, and `{ x: 24, y: 18 }` avoids inner links.
 */
export async function openContextMenu(page, offsetFromEnd = 1) {
  for (let attempt = 0; attempt < 4; attempt++) {
    const bubble = await pickPlainBubble(page, offsetFromEnd);
    await bubble.click({ button: 'right', position: { x: 24, y: 18 } });
    try {
      await page.waitForSelector('.context-menu[aria-label="Entry"]', { state: 'visible', timeout: 4_000 });
      return bubble;
    } catch (err) {
      if (attempt === 3) throw err;
      await page.waitForTimeout(500);
    }
  }
  throw new Error('Failed to open entry context menu');
}

/**
 * Clicks a menu item inside a position:fixed context menu using `dispatchEvent('click')`
 * so Playwright's scroll-into-view doesn't fire the menu's scroll-to-close listener.
 */
export async function clickMenuItem(page, name, offsetFromEnd = 1, { reopenContextMenu = true, verifySelector = null } = {}) {
  const loc = page.getByRole('menuitem', { name }).first();
  const attempts = reopenContextMenu ? 3 : 1;
  for (let attempt = 0; attempt < attempts; attempt++) {
    try {
      await loc.waitFor({ state: 'visible', timeout: 4_000 });
      await loc.dispatchEvent('click', undefined, { timeout: 4_000 });
      if (verifySelector) {
        await page.waitForSelector(verifySelector, { state: 'visible', timeout: 4_000 });
      }
      return;
    } catch (err) {
      if (attempt === attempts - 1) throw err;
      await openContextMenu(page, offsetFromEnd);
    }
  }
}

/** Opens the inline emoji reaction popover on a plain bubble and waits until `.reaction-menu` is visible. */
export async function openReactionsPicker(page, offsetFromEnd = 1) {
  for (let attempt = 0; attempt < 2; attempt++) {
    const bubble = await pickPlainBubble(page, offsetFromEnd);
    await bubble.scrollIntoViewIfNeeded().catch(() => {});
    await bubble.hover().catch(() => {});
    await page.waitForTimeout(150);
    const bubbleBtn = bubble.locator('button[aria-label="Add a reaction"]').first();
    const targetBtn = (await bubbleBtn.count())
      ? bubbleBtn
      : page.locator('button[aria-label="Add a reaction"]').last();
    await targetBtn.scrollIntoViewIfNeeded().catch(() => {});
    // Dispatch directly so a fixed mobile composer bar overlapping the bubble's bottom edge cannot intercept the click.
    try {
      await targetBtn.dispatchEvent('click', undefined, { timeout: 4_000 });
      await page.waitForSelector('.reaction-menu', { state: 'visible', timeout: 5_000 });
      return;
    } catch (err) {
      if (attempt === 1) throw err;
    }
  }
}
