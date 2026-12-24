import type { Page } from '@playwright/test';
import { PAGES, TOOLS } from '../src/tools.ts';
import AxeBuilder from './axe.ts';
import { expect, fixture, test } from './fixtures.ts';

const TAGS = ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa'];

async function expectNoAxeViolations(page: Page) {
  // Let colour transitions finish first: axe measured a button halfway through its
  // disabled-to-enabled fade (contrast 1.15 to 1.43, different each run) and failed at random.
  await page.evaluate(() =>
    Promise.all(document.getAnimations().map((a) => a.finished.catch(() => undefined))),
  );
  // Full details for violations only: same rules and verdicts, smaller result payload.
  const results = await new AxeBuilder({ page })
    .withTags(TAGS)
    .options({ resultTypes: ['violations'] })
    .analyze();
  expect(results.violations).toEqual([]);
}

for (const path of [...PAGES.map((p) => p.path), ...TOOLS.map((t) => t.path), '/no-such-tool']) {
  test(`no axe violations on ${path}`, async ({ page }) => {
    await page.goto(path);
    await expect(page.getByRole('heading', { level: 1 })).toBeVisible();
    await expectNoAxeViolations(page);
  });
}

for (const theme of ['light', 'dark']) {
  for (const width of [1280, 320]) {
    test(`no axe violations or sideways scroll with the tools menu open, ${theme}, ${width}px`, async ({
      page,
    }) => {
      await page.setViewportSize({ width, height: 800 });
      await page.goto('/merge');
      if (theme === 'dark') await page.getByRole('button', { name: 'Switch to dark mode' }).click();
      await page.getByRole('button', { name: 'All tools' }).click();
      await expect(page.locator('#all-tools')).toBeVisible();
      await expectNoAxeViolations(page);
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(
        width,
      );
    });
  }
}

test('no axe violations on merge with files and a result', async ({ page }) => {
  await page.goto('/merge');
  await page
    .getByLabel('Choose PDFs or drop them here')
    .setInputFiles([fixture('simple.pdf'), fixture('pdf-1.4.pdf')]);
  await expectNoAxeViolations(page);
  await page.getByRole('button', { name: 'Merge 2 PDFs' }).click();
  await expect(page.getByText('Done on this device. Nothing was uploaded.')).toBeVisible();
  await expectNoAxeViolations(page);
});

test('the run panel announces Done through one live region that was there all along', async ({
  page,
}) => {
  await page.goto('/merge');
  await page
    .getByLabel('Choose PDFs or drop them here')
    .setInputFiles([fixture('simple.pdf'), fixture('pdf-1.4.pdf')]);
  // Present and empty before the run: a region that mounts with its text is often not read.
  const live = page.locator('p.visually-hidden[role="status"]');
  await expect(live).toHaveCount(1);
  await expect(live).toHaveText('');
  const handle = await live.elementHandle();
  await page.getByRole('button', { name: 'Merge 2 PDFs' }).click();
  await expect(live).toHaveText('Done. Nothing was uploaded. The download is ready below.');
  // The same element, its text changed: not a new one.
  expect(await handle!.evaluate((el) => el.isConnected)).toBe(true);
});

test('no axe violations on organize with thumbnails', async ({ page }) => {
  await page.goto('/organize');
  await page.getByLabel('Choose a PDF or drop it here').setInputFiles(fixture('simple.pdf'));
  await expect(
    page.getByRole('list', { name: 'Pages, in output order' }).locator('img'),
  ).toHaveCount(3);
  await expectNoAxeViolations(page);
});
