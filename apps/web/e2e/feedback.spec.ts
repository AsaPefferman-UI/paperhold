import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, fixture, test } from './fixtures.ts';

const VERSION = (
  JSON.parse(readFileSync(join(import.meta.dirname, '../package.json'), 'utf8')) as {
    version: string;
  }
).version;

async function mergeTwo(page: import('@playwright/test').Page) {
  await page.goto('/merge');
  await page
    .getByLabel('Choose PDFs or drop them here')
    .setInputFiles([fixture('simple.pdf'), fixture('pdf-1.4.pdf')]);
  await page.getByRole('button', { name: 'Merge 2 PDFs' }).click();
  await expect(page.getByText('Done on this device. Nothing was uploaded.')).toBeVisible();
}

test('nothing is sent until the user votes, and a vote sends only the vote', async ({ page }) => {
  const votes: string[] = [];
  page.on('request', (r) => {
    if (r.method() === 'POST') votes.push(r.postData() ?? '');
  });
  await mergeTwo(page);
  const feedback = page.getByRole('complementary', { name: 'Feedback' });
  await expect(feedback).toContainText('No tracking runs here');
  expect(votes).toEqual([]);

  const sent = page.waitForResponse((r) => r.url().endsWith('/api/vote'));
  await feedback.getByRole('button', { name: 'It worked' }).click();
  expect((await sent).status()).toBe(204);
  expect(votes.map((v) => JSON.parse(v))).toEqual([
    { tool: '/merge', vote: 'up', version: VERSION },
  ]);
  await expect(feedback).toContainText('Thank you!');

  // Asked once per tool and version.
  await page.getByRole('button', { name: 'Start over' }).click();
  await mergeTwo(page);
  await expect(page.getByRole('complementary', { name: 'Feedback' })).toHaveCount(0);
});

test('thumbs down offers a pre-filled report the user sends themselves', async ({ page }) => {
  await mergeTwo(page);
  await page.getByRole('button', { name: "Something's wrong" }).click();
  const issue = page.getByRole('link', { name: 'Open a GitHub issue' });
  await expect(issue).toHaveAttribute('href', /\/issues\/new\?title=Merge%20PDFs/);
  await expect(page.getByRole('link', { name: /^Email feedback@/ })).toHaveAttribute(
    'href',
    /^mailto:feedback@/,
  );
});
