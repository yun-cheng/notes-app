import { expect, test } from '@playwright/test';
import { signInDemo, watchPageErrors } from './helpers';

test('a photo pressed while it loads still opens once let go', async ({ page }) => {
  const guard = watchPageErrors(page);
  await signInDemo(page);

  let letIn = () => {};
  const held = new Promise<void>((done) => (letIn = done));
  await page.route('**/api/attachments/*', async (route) => {
    await held;
    await route.continue();
  });
  await page.goto('/photos?across=1');

  const tile = page.locator('.photo-tile', { has: page.locator('.photo-tile__open > svg') }).first();
  await expect(tile).toBeVisible({ timeout: 15_000 });
  // The tile takes the photo's shape as it comes, so its own middle is kept from now.
  const pressed = await tile.elementHandle();
  const box = (await tile.boundingBox())!;
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await page.mouse.down();
  letIn();
  await expect.poll(() => pressed!.evaluate((el) => !!el.querySelector('img, video'))).toBe(true);
  await page.mouse.up();
  await expect(page.locator('.viewer__close')).toBeVisible();

  guard.assertClean();
});
