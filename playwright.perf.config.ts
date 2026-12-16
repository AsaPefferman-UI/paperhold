// Timing checks on large files (apps/web/e2e/perf). Not run in CI: `pnpm perf:edit`.
// Same server and guards as the e2e suite (playwright.config.ts), one test at a time.
import { defineConfig } from '@playwright/test';
import base from './playwright.config.ts';

export default defineConfig({
  ...base,
  testDir: 'apps/web/e2e/perf',
  testMatch: '*.perf.ts',
  fullyParallel: false,
  workers: 1,
  reporter: 'list',
  projects: base.projects!.map((p) =>
    p.name === 'chromium'
      ? {
          ...p,
          use: {
            ...p.use,
            // performance.memory to the byte and current, not bucketed and cached.
            launchOptions: { args: ['--enable-precise-memory-info'] },
          },
        }
      : p,
  ),
});
