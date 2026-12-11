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

  // 1. Photos library renders seeded tiles, opens full-screen PhotoViewer lightbox, and closes with Escape.
  await page.goto('/photos');
  const firstTile = page.locator('.photo-tile__open').first();
  await expect(firstTile).toBeVisible({ timeout: 15_000 });
  await firstTile.click();

  const closeViewer = page.locator('.viewer__close');
  await expect(closeViewer).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(closeViewer).toHaveCount(0);

  // 2. Map view lazy-loads MapView and renders its filter chrome cleanly.
  await page.goto('/map');
  await expect(page.locator('.boot')).toHaveCount(0);
  await expect(page.getByRole('main')).toBeVisible();

  // 3. Backup export downloads a valid, non-empty notes-app-backup JSON snapshot.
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
