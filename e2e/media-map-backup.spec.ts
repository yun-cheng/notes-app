import { readFileSync } from 'node:fs';
import { expect, test } from '@playwright/test';
import { signInDemo, watchPageErrors } from './helpers';

test('compound: Photos lightbox, Map view, and JSON backup download', async ({ page }) => {
  // MapLibre fetches external vector tiles from OpenFreeMap, which may be unreachable in offline/restricted CI runners.
  const isExternalMapTile = (url: string) => url.includes('openfreemap.org');
  const guard = watchPageErrors(page, {
    allowHttp: (url) => isExternalMapTile(url),
    allowConsole: (text) => text.includes('openfreemap.org'),
  });

  await signInDemo(page);

  // 1. Photos library renders seeded tiles, opens full-screen PhotoViewer in a body portal,
  // supports keyboard nav/zoom, opens PhotoEditor cleanly, and closes with Escape.
  await page.goto('/photos');
  const firstTile = page.locator('.photo-tile__open').first();
  await expect(firstTile).toBeVisible({ timeout: 15_000 });
  await firstTile.click();

  const viewer = page.locator('.viewer');
  await expect(viewer).toBeVisible();
  await expect(page.locator('#root .viewer')).toHaveCount(0);
  const closeViewer = viewer.locator('.viewer__close');
  await expect(closeViewer).toBeVisible();

  // Keyboard zoom and navigation inside PhotoViewer (index regex ignores background sync growing total count).
  const viewerImg = viewer.locator('.viewer__img');
  await expect(viewerImg).toBeVisible();
  await page.keyboard.press('+');
  await expect(viewer.locator('.viewer__fit')).toBeVisible();
  await page.keyboard.press('0');
  await expect(viewer.locator('.viewer__fit')).toHaveCount(0);

  // PhotoEditor opens from PhotoViewer, renders a non-blank preview canvas, switches tabs, and cancels cleanly.
  const editBtn = viewer.getByRole('button', { name: 'Edit photo' });
  await expect(editBtn).toBeVisible();
  await editBtn.click();
  const editor = page.locator('.photo-editor');
  await expect(editor).toBeVisible();
  const canvas = editor.locator('.photo-editor__canvas');
  await expect(canvas).toBeVisible({ timeout: 15_000 });
  const box = await canvas.boundingBox();
  expect(box && box.width > 50 && box.height > 50).toBe(true);
  await editor.getByRole('tab', { name: 'Adjust' }).click();
  await expect(canvas).toBeVisible();
  await editor.getByRole('button', { name: 'Cancel' }).click();
  await expect(editor).toHaveCount(0);

  const count = viewer.locator('.viewer__count');
  if ((await count.count()) > 0) {
    const startSrc = await viewerImg.getAttribute('src');
    await page.keyboard.press('ArrowRight');
    await expect(count).toHaveText(/^[2-9]\d*\s*\//);
    await page.keyboard.press('ArrowLeft');
    await expect(viewerImg).toHaveAttribute('src', startSrc ?? '');
  }

  await page.keyboard.press('Escape');
  await expect(closeViewer).toHaveCount(0);

  // 2. Opening a photo from a stream bubble portals PhotoViewer so double-click zoom never triggers EntrySheet underneath.
  const familyId = await page.evaluate(async () => {
    const me = (await (await fetch('/api/me')).json()) as { vaults: { id: string; name: string }[] };
    return me.vaults.find((v) => v.name === 'Family')?.id ?? null;
  });
  expect(familyId).toBeTruthy();
  await page.goto(`/journal?vault=${encodeURIComponent(familyId!)}`);
  const bubblePhoto = page.locator('.attached-photos button, .media-bubble__frame').last();
  await expect(bubblePhoto).toBeVisible({ timeout: 15_000 });
  await bubblePhoto.scrollIntoViewIfNeeded();
  await bubblePhoto.click();
  await expect(viewer).toBeVisible();
  await expect(page.locator('#root .viewer')).toHaveCount(0);
  const bubbleViewerImg = viewer.locator('.viewer__img');
  await expect(bubbleViewerImg).toBeVisible();
  await bubbleViewerImg.dblclick();
  await expect(page.locator('.sheet, .entry-sheet')).toHaveCount(0);
  await page.keyboard.press('Escape');
  await expect(viewer).toHaveCount(0);

  // 3. Map view lazy-loads MapView, renders its filter chrome cleanly, and opens Map Style menu without clipping.
  await page.goto('/map');
  await expect(page.locator('.boot')).toHaveCount(0);
  await expect(page.getByRole('main')).toBeVisible();
  const styleBtn = page.getByRole('button', { name: /Map theme:/i });
  await expect(styleBtn).toBeVisible();
  await styleBtn.click();
  await expect(page.locator('.map-style-menu')).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(page.locator('.map-style-menu')).toHaveCount(0);

  // 4. Backup export downloads a valid, non-empty notes-app-backup JSON snapshot.
  await page.goto('/settings/data');
  const downloadPromise = page.waitForEvent('download');
  await page.getByRole('button', { name: 'Download backup' }).click();
  const download = await downloadPromise;

  expect(download.suggestedFilename()).toMatch(/^notes-backup-.*\.json$/);
  const path = await download.path();
  expect(path).toBeTruthy();
  const parsed = JSON.parse(readFileSync(path!, 'utf-8')) as {
    format?: string;
    version?: number;
    vaults?: unknown[];
    cards?: unknown[];
  };
  expect(parsed.format).toBe('notes-app-backup');
  expect(parsed.version).toBe(1);
  expect(Array.isArray(parsed.vaults) && parsed.vaults.length > 0).toBe(true);
  expect(Array.isArray(parsed.cards) && parsed.cards.length > 0).toBe(true);

  guard.assertClean();
});
