import { expect, test } from '@playwright/test';
import { zipSync, strToU8 } from 'fflate';
import { signInDemo, watchPageErrors } from './helpers';

/** Valid 1×1 transparent PNG for testing embedded image/media imports. */
const TINY_PNG = Uint8Array.from(
  Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII=',
    'base64',
  ),
);

test('Connect & Import hub: WhatsApp ZIP (with dedup), Google Keep, Notion ZIP + live dialogs', async ({ page }) => {
  const stamp = Date.now();
  const waSpaceName = `WA E2E ${stamp}`;
  const keepSpaceName = `Keep E2E ${stamp}`;
  const notionSpaceName = `Notion E2E ${stamp}`;
  const createdSpaceNames = [waSpaceName, keepSpaceName, notionSpaceName];

  const guard = watchPageErrors(page);

  // Local/CI Wrangler runs without Google Drive OAuth, so mock attachment PUT/GET for imported PNGs.
  const uploadedAttachments = new Map<string, { body: Buffer; contentType: string }>();
  const handleAttachmentRoute = async (route: import('@playwright/test').Route) => {
    const req = route.request();
    const match = /^\/api\/attachments\/([^/]+)$/.exec(new URL(req.url()).pathname);
    if (!match) return route.fallback();
    const id = decodeURIComponent(match[1]);
    if (req.method() === 'PUT') {
      uploadedAttachments.set(id, {
        body: req.postDataBuffer() ?? Buffer.alloc(0),
        contentType: req.headers()['content-type'] ?? 'application/octet-stream',
      });
      return route.fulfill({ status: 201, contentType: 'application/json', body: JSON.stringify({ id, stored: true }) });
    }
    if (req.method() === 'GET' && uploadedAttachments.has(id)) {
      const stored = uploadedAttachments.get(id)!;
      return route.fulfill({ status: 200, contentType: stored.contentType, body: stored.body });
    }
    return route.fallback();
  };
  await page.route('**/api/attachments/*', handleAttachmentRoute);

  await signInDemo(page);

  try {
    await page.goto('/settings/data');

    // 1. Verify unified Connect & Import hub rows exist.
    await expect(page.getByRole('heading', { name: 'Connect & sync' })).toBeVisible();
    await expect(page.getByRole('heading', { name: 'Import from another app' })).toBeVisible();
    for (const label of [/^Telegram/i, /^Notion/i, /^Google Photos/i, /^WhatsApp chat/i, /^Notes & journals/i, /^Photo library/i, /^Telegram export/i]) {
      await expect(page.getByRole('button', { name: label }).first()).toBeVisible();
    }

    // 2. WhatsApp ZIP import (with photo attachment) + idempotent re-import into the same space.
    const waZip = Buffer.from(
      zipSync({
        '_chat.txt': strToU8(
          [
            '[14/03/2026, 09:15:00] Alice: Morning! Ready for the hike?',
            '[14/03/2026, 09:16:12] Bob: <attached: 00000001-PHOTO-2026-03-14.png>',
            '[14/03/2026, 09:17:00] Bob: Trailhead looks sunny',
          ].join('\n'),
        ),
        '00000001-PHOTO-2026-03-14.png': TINY_PNG,
      }),
    );

    await page.getByRole('button', { name: /WhatsApp chat/i }).click();
    const waDialog = page.getByRole('dialog', { name: /Import from WhatsApp/i });
    await expect(waDialog).toBeVisible();
    await waDialog.locator('input[type="file"][accept*=".zip"]').setInputFiles({
      name: `WhatsApp Chat with Alice-${stamp}.zip`,
      mimeType: 'application/zip',
      buffer: waZip,
    });
    await expect(waDialog.getByText(/Found 3 messages and 1 attachment/)).toBeVisible();
    await waDialog.getByLabel('Space name').fill(waSpaceName);
    await waDialog.getByLabel('Which sender is you?').selectOption('Bob');
    await waDialog.getByRole('button', { name: /Import 3 messages/i }).click();
    await expect(waDialog.getByText(/Imported 3 messages/)).toBeVisible({ timeout: 20_000 });
    await waDialog.getByRole('button', { name: /^Done$/ }).click();

    // Re-import the exact same ZIP into the newly created WhatsApp space -> all 3 skipped as duplicates.
    await page.getByRole('button', { name: /WhatsApp chat/i }).click();
    const waDialog2 = page.getByRole('dialog', { name: /Import from WhatsApp/i });
    await waDialog2.locator('input[type="file"][accept*=".zip"]').setInputFiles({
      name: `WhatsApp Chat with Alice-${stamp}.zip`,
      mimeType: 'application/zip',
      buffer: waZip,
    });
    await waDialog2.getByLabel('Destination space').selectOption({ label: waSpaceName });
    await waDialog2.getByRole('button', { name: /Import 3 messages/i }).click();
    await expect(waDialog2.getByText(/Imported 0 messages, 3 already here/)).toBeVisible({ timeout: 15_000 });
    await waDialog2.getByRole('button', { name: `Open ${waSpaceName}` }).click();
    await expect(page.locator('.bubble__lines', { hasText: 'Trailhead looks sunny' })).toBeVisible({ timeout: 15_000 });
    await expect(page.locator('.bubble__lines', { hasText: 'Morning! Ready for the hike?' })).toBeVisible();

    // 3. Google Keep Takeout ZIP import (checklist, label, color, pin).
    await page.goto('/settings/data');
    const keepZip = Buffer.from(
      zipSync({
        'Takeout/Keep/Packing List.json': strToU8(
          JSON.stringify({
            title: `Packing List ${stamp}`,
            color: 'TEAL',
            isPinned: true,
            isTrashed: false,
            isArchived: false,
            createdTimestampUsec: 1710000000000000,
            userEditedTimestampUsec: 1710003600000000,
            labels: [{ name: 'Travel' }],
            listContent: [
              { text: 'Passport', isChecked: true },
              { text: 'Rain jacket', isChecked: false },
            ],
          }),
        ),
      }),
    );

    await page.getByRole('button', { name: /Notes & journals/i }).click();
    const keepDialog = page.getByRole('dialog', { name: /Import notes & journals/i });
    await keepDialog.locator('input[type="file"][accept*=".zip"]').setInputFiles({
      name: `keep-${stamp}.zip`,
      mimeType: 'application/zip',
      buffer: keepZip,
    });
    await expect(keepDialog.getByText(/Detected Google Keep export/)).toBeVisible();
    await keepDialog.getByLabel('Destination space').selectOption('__new__');
    await keepDialog.getByLabel('Space name').fill(keepSpaceName);
    await keepDialog.getByRole('button', { name: /Import 1 note/i }).click();
    await expect(keepDialog.getByText(/Imported 1 entry/)).toBeVisible({ timeout: 15_000 });
    await keepDialog.getByRole('button', { name: `Open ${keepSpaceName}` }).click();
    await expect(page.locator('.bubble__title', { hasText: `Packing List ${stamp}` })).toBeVisible({ timeout: 15_000 });

    // 4. Notion Markdown ZIP import (strips 32-hex UUID from title and imports embedded PNG).
    await page.goto('/settings/data');
    const notionZip = Buffer.from(
      zipSync({
        'Export/Roadmap 1234567890abcdef1234567890abcdef.md': strToU8(
          '# Roadmap\n\nLaunch notes app integrations.\n\n![cover](Roadmap%201234567890abcdef1234567890abcdef/hero.png)\n',
        ),
        'Export/Roadmap 1234567890abcdef1234567890abcdef/hero.png': TINY_PNG,
      }),
    );

    await page.getByRole('button', { name: /Notes & journals/i }).click();
    const notionZipDialog = page.getByRole('dialog', { name: /Import notes & journals/i });
    await notionZipDialog.locator('input[type="file"][accept*=".zip"]').setInputFiles({
      name: `notion-${stamp}.zip`,
      mimeType: 'application/zip',
      buffer: notionZip,
    });
    await expect(notionZipDialog.getByText(/Detected Notion export/)).toBeVisible();
    await notionZipDialog.getByLabel('Destination space').selectOption('__new__');
    await notionZipDialog.getByLabel('Space name').fill(notionSpaceName);
    await notionZipDialog.getByRole('button', { name: /Import 1 note/i }).click();
    await expect(notionZipDialog.getByText(/Imported 1 entry/)).toBeVisible({ timeout: 15_000 });
    await notionZipDialog.getByRole('button', { name: /^Done$/ }).click();

    // 5. Notion Sync & Google Photos Picker dialogs open cleanly.
    await page.getByRole('button', { name: /^Notion/i }).click();
    const notionDialog = page.getByRole('dialog', { name: /Connect Notion/i });
    await expect(notionDialog).toBeVisible();
    await expect(notionDialog.getByRole('textbox', { name: 'Notion integration token' })).toBeVisible({ timeout: 10_000 });
    await notionDialog.getByRole('button', { name: 'Close' }).click();

    await page.getByRole('button', { name: /^Google Photos/i }).click();
    const gpDialog = page.getByRole('dialog', { name: /Import from Google Photos/i });
    await expect(gpDialog).toBeVisible();
    await expect(gpDialog.getByText(/Google Photos/i).first()).toBeVisible();
    await gpDialog.getByRole('button', { name: 'Close' }).click();

    // 6. Malformed ZIP archives recover cleanly without deadlocking the importer modal or throwing unhandled rejections.
    const badZip = Buffer.from('not-a-valid-zip-archive-bytes');
    await page.getByRole('button', { name: /WhatsApp chat/i }).click();
    const badWaDialog = page.getByRole('dialog', { name: /Import from WhatsApp/i });
    await badWaDialog.locator('input[type="file"][accept*=".zip"]').setInputFiles({
      name: 'corrupt.zip',
      mimeType: 'application/zip',
      buffer: badZip,
    });
    await expect(badWaDialog.getByRole('button', { name: /Choose .zip or .txt/i })).toBeEnabled({ timeout: 10_000 });
    await badWaDialog.getByRole('button', { name: 'Close' }).click();
    await expect(badWaDialog).toBeHidden();

    await page.getByRole('button', { name: /Notes & journals/i }).click();
    const badNotesDialog = page.getByRole('dialog', { name: /Import notes & journals/i });
    await badNotesDialog.locator('input[type="file"][accept*=".zip"]').setInputFiles({
      name: 'corrupt-notes.zip',
      mimeType: 'application/zip',
      buffer: badZip,
    });
    await expect(badNotesDialog.getByRole('button', { name: /Choose export/i })).toBeEnabled({ timeout: 10_000 });
    await badNotesDialog.getByRole('button', { name: 'Close' }).click();
    await expect(badNotesDialog).toBeHidden();

    guard.assertClean();
  } finally {
    await page.unroute('**/api/attachments/*', handleAttachmentRoute).catch(() => undefined);
    // Clean up test spaces (and their imported cards/attachments) from the server so demo stays tidy.
    await page
      .evaluate(async (names: string[]) => {
        const res = await fetch('/api/me');
        if (!res.ok) return;
        const data = (await res.json()) as { vaults?: { id: string; name: string }[] };
        for (const v of data.vaults ?? []) {
          if (names.includes(v.name)) {
            await fetch(`/api/vaults/${encodeURIComponent(v.id)}`, { method: 'DELETE' });
          }
        }
      }, createdSpaceNames)
      .catch(() => {});
  }
});
