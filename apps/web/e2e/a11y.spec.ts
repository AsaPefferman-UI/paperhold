import AxeBuilder from '@axe-core/playwright';
import type { Page } from '@playwright/test';
import { PAGES, TOOLS } from '../src/tools.ts';
import { expect, fixture, test } from './fixtures.ts';

const TAGS = ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa'];

// Quarantined in Firefox: on GitHub's Linux runners Firefox's page process crashes inside the axe
// scan on random pages (different ones each run, empty pages included). Cause not identified;
// tracked in docs/STATUS.md (Known gaps). Every axe scan still runs in Chromium and WebKit, and all
// functional tests still run in Firefox.
test.skip(
  ({ browserName }) => browserName === 'firefox',
  'Firefox page process crashes intermittently inside axe on CI (see STATUS)',
);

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

test('no axe violations on organize with thumbnails', async ({ page }) => {
  await page.goto('/organize');
  await page.getByLabel('Choose a PDF or drop it here').setInputFiles(fixture('simple.pdf'));
  await expect(
    page.getByRole('list', { name: 'Pages, in output order' }).locator('img'),
  ).toHaveCount(3);
  await expectNoAxeViolations(page);
});
