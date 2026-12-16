// Timing check for /edit on large files (plan item C1). Not part of the e2e suite: run with
//   pnpm build && pnpm perf:edit
// PERF_RUNS sets the runs per file (default 3). Each run prints one JSON line.
//
// Times are taken inside the page with performance.now(), so Playwright's polling adds nothing:
//   firstPageMs: the file input's change event -> the "Page 1 of N" picture has loaded.
//   firstTextMs: the click on Existing text -> the first existing-text outline is in the page.
//   saveMs:      the click on Save, with one piece of text removed -> the "Done" message. It
//                includes the core check and the pdf.js read-back of every page (checkRemoved).
//   proofMs:     of saveMs, the removal proof (lib/proof.ts): pdf.js reads every page of the
//                original and of the saved file, and renders the edited page of each.
// PERF_FILES picks files (comma-separated names from large-files.ts).
//   pictureMs:   (shared-heavy) the click on Save, with page 1 turned into a picture -> "Done".
//                It includes drawing every other page with pdf.js in both files, since they all
//                share the resources the picture way changed.
// Memory, Chromium only (WebKit has no API for it, so it reports times only):
//   jsHeapMB:   the largest performance.memory.usedJSHeapSize, polled every 50 ms. The main
//               thread's JS heap: no workers, no ArrayBuffer contents.
//   rendererMB: the peak working set of the page's renderer process, read from the OS at the
//               end (Windows PeakWorkingSet64, Linux VmHWM). Workers, pdf.js and every
//               ArrayBuffer live in that process, so this is the whole tab.
// performance.measureUserAgentSpecificMemory() would be the better whole-page number, but it
// needs cross-origin isolation (the site sends COOP, not COEP) and is missing from Playwright's
// headless Chromium shell; the full Chromium build does not launch on every machine.
import { execFileSync } from 'node:child_process';
import { readFileSync, statSync } from 'node:fs';
import type { Browser, Page } from '@playwright/test';
import { expect, test } from '../fixtures.ts';
import { largeFile, type LargeFile } from './large-files.ts';

const RUNS = Number(process.env.PERF_RUNS ?? 3);
const FILES: LargeFile[] = (process.env.PERF_FILES?.split(',') as LargeFile[] | undefined) ?? [
  'text-heavy',
  'thousand-pages',
  'image-heavy',
];
const MB = 1024 * 1024;
const LONG = { timeout: 5 * 60_000 };
const DONE = 'Done on this device. Nothing was uploaded.';

interface Probe {
  marks: Record<string, number>;
  jsHeap: number;
}
type Win = Window & { __perf: Probe };

async function install(page: Page) {
  await page.addInitScript((done) => {
    const p: Probe = { marks: {}, jsHeap: 0 };
    (window as unknown as Win).__perf = p;
    const mark = (k: string) => (p.marks[k] ??= performance.now());
    // Each read of performance.memory is a new snapshot: read it every time.
    const heap = () =>
      (performance as unknown as { memory?: { usedJSHeapSize: number } }).memory?.usedJSHeapSize;
    if (heap() !== undefined) setInterval(() => (p.jsHeap = Math.max(p.jsHeap, heap()!)), 50);
    const check = () => {
      const img = document.querySelector<HTMLImageElement>('img[alt^="Page 1 of "]');
      if (p.marks.pick && img?.complete && img.naturalWidth > 0) mark('firstPage');
      if (p.marks.textOn && document.querySelector('.edit-run')) mark('firstText');
      if (p.marks.saveStart && document.body.textContent?.includes(done)) mark('saveDone');
    };
    document.addEventListener(
      'change',
      (e) => {
        if ((e.target as HTMLInputElement).type === 'file') mark('pick');
      },
      true,
    );
    document.addEventListener('load', check, true);
    document.addEventListener(
      'click',
      (e) => {
        const label = (e.target as Element).closest('button')?.textContent?.trim();
        if (label === 'Existing text') mark('textOn');
        if (label === 'Save edited PDF') mark('saveStart');
      },
      true,
    );
    new MutationObserver(check).observe(document, {
      childList: true,
      subtree: true,
      attributes: true,
    });
  }, DONE);
}

/** Peak resident memory of Chromium's renderer processes, in bytes, or null. */
async function rendererPeak(browser: Browser): Promise<number | null> {
  const cdp = await browser.newBrowserCDPSession();
  try {
    const { processInfo } = (await cdp.send('SystemInfo.getProcessInfo')) as {
      processInfo: { type: string; id: number }[];
    };
    const ids = processInfo.filter((p) => p.type === 'renderer').map((p) => p.id);
    if (ids.length === 0) return null;
    if (process.platform === 'win32') {
      const out = execFileSync('powershell', [
        '-NoProfile',
        '-Command',
        `(Get-Process -Id ${ids.join(',')} | Measure-Object PeakWorkingSet64 -Maximum).Maximum`,
      ]);
      return Number(out.toString().trim()) || null;
    }
    if (process.platform === 'linux') {
      const kb = ids.map((id) =>
        Number(/VmHWM:\s+(\d+)/.exec(readFileSync(`/proc/${id}/status`, 'utf8'))?.[1] ?? 0),
      );
      return Math.max(...kb) * 1024 || null;
    }
    return null;
  } catch {
    return null;
  } finally {
    await cdp.detach();
  }
}

const mbOrNull = (b: number | null) => (b ? +(b / MB).toFixed(1) : null);

for (let run = 1; run <= RUNS; run++) {
  test(`shared-heavy picture run ${run}`, async ({ page, browser, browserName }, info) => {
    test.setTimeout(10 * 60_000);
    const path = await largeFile('shared-heavy');
    await install(page);
    await page.goto('/edit');
    await page.getByLabel('Choose a PDF or drop it here').setInputFiles(path);
    const first = page.getByRole('img', { name: /^Page 1 of \d+$/ });
    await expect(first).toBeVisible(LONG);
    const pages = Number((await first.getAttribute('alt'))!.split(' of ')[1]);
    await page
      .getByRole('group', { name: 'Add to this page' })
      .getByRole('button', { name: 'Redact area', exact: true })
      .click();
    const stage = page.locator('.edit-stage');
    await stage.evaluate((el) => el.scrollIntoView({ block: 'start' }));
    const s = (await stage.boundingBox())!;
    await page.mouse.move(s.x + s.width * 0.08, s.y + s.height * 0.04);
    await page.mouse.down();
    await page.mouse.move(s.x + s.width * 0.6, s.y + s.height * 0.1, { steps: 5 });
    await page.mouse.up();
    await expect(page.getByText('Checking what is under the box…')).toHaveCount(0, LONG);
    await page.getByRole('checkbox', { name: 'Turn page 1 into a picture when saving' }).check();
    await page.getByRole('button', { name: 'Save edited PDF' }).click();
    await expect(page.getByText(DONE)).toBeVisible(LONG);
    await expect
      .poll(() => page.evaluate(() => 'saveDone' in (window as unknown as Win).__perf.marks))
      .toBe(true);
    const p = await page.evaluate(() => (window as unknown as Win).__perf);
    const result = {
      browser: browserName,
      file: 'shared-heavy',
      mb: +(statSync(path).size / MB).toFixed(1),
      pages,
      run,
      pictureMs: Math.round(p.marks.saveDone! - p.marks.saveStart!),
      jsHeapMB: mbOrNull(p.jsHeap),
      rendererMB: browserName === 'chromium' ? mbOrNull(await rendererPeak(browser)) : null,
    };
    console.info(JSON.stringify(result));
    await info.attach('timing', { body: JSON.stringify(result), contentType: 'application/json' });
  });
}

for (const name of FILES) {
  for (let run = 1; run <= RUNS; run++) {
    test(`${name} run ${run}`, async ({ page, browser, browserName }, info) => {
      test.setTimeout(10 * 60_000);
      const path = await largeFile(name);
      await install(page);
      await page.goto('/edit');
      const marked = (k: string) =>
        expect
          .poll(() => page.evaluate((key) => key in (window as unknown as Win).__perf.marks, k))
          .toBe(true);

      await page.getByLabel('Choose a PDF or drop it here').setInputFiles(path);
      const first = page.getByRole('img', { name: /^Page 1 of \d+$/ });
      await expect(first).toBeVisible(LONG);
      await marked('firstPage');
      const pages = Number((await first.getAttribute('alt'))!.split(' of ')[1]);

      await page.getByRole('button', { name: 'Existing text', exact: true }).click();
      const outline = page.locator('.edit-run').first();
      await expect(outline).toBeVisible(LONG);
      await marked('firstText');

      await outline.click();
      await page.locator('#edit-properties').getByRole('button', { name: 'Remove' }).click();
      await page.getByRole('button', { name: 'Save edited PDF' }).click();
      await expect(page.getByText(DONE)).toBeVisible(LONG);
      await marked('saveDone');

      const p = await page.evaluate(() => (window as unknown as Win).__perf);
      const ms = (a: string, b: string) => Math.round(p.marks[b]! - p.marks[a]!);
      const result = {
        browser: browserName,
        file: name,
        mb: +(statSync(path).size / MB).toFixed(1),
        pages,
        run,
        firstPageMs: ms('pick', 'firstPage'),
        firstTextMs: ms('textOn', 'firstText'),
        saveMs: ms('saveStart', 'saveDone'),
        proofMs: await page.evaluate(() =>
          Math.round(performance.getEntriesByName('paperhold-proof')[0]?.duration ?? -1),
        ),
        jsHeapMB: mbOrNull(p.jsHeap),
        rendererMB: browserName === 'chromium' ? mbOrNull(await rendererPeak(browser)) : null,
      };
      console.info(JSON.stringify(result));
      await info.attach('timing', {
        body: JSON.stringify(result),
        contentType: 'application/json',
      });
    });
  }
}
