# Status

Last updated: November 2026. All six milestones are done, the product is named **Paperhold**
(paperhold.app), the repository is public at github.com/AsaPefferman-UI/paperhold, and CI is
green on `main`. What remains before public launch is owner setup in [LAUNCH.md](LAUNCH.md)
(domain, mailboxes, Cloudflare, first release) and the human checks listed below.

## Milestones

| Milestone | State |
| --- | --- |
| M1 Foundation (app, worker protocol, CSP, CI, fixtures, deploy config) + Merge | Done |
| M2 Page tools (split, organize, page numbers, watermark) | Done |
| M3 Convert (images to PDF incl. HEIC, PDF to images, compress) | Done |
| M4 Forms and sign (fill/flatten, visual signature, protect/unlock) | Done |
| M5 OCR (searchable PDFs, integrity-checked self-hosted engine) | Done |
| M6 Hardening and launch (fuzzing, offline PWA, landing and privacy pages, SEO, Lighthouse, security audit, launch config) | Done |

Since then: Edit PDF (1.1.0 on) and, in 1.7.0, the workspace: one open PDF with several tools,
undo and one download. What changed in each version is in the [CHANGELOG](../CHANGELOG.md); the
sections below describe the launch state unless they give a later date.

## Verified locally (Windows 11, Node 24.19)

- `pnpm typecheck`, `pnpm lint` (ESLint strict, zero warnings, Prettier), `pnpm test` (core,
  web and scripts projects), core coverage above 80%, `pnpm build`, licence allowlist,
  `pnpm audit --audit-level=high` (1 moderate, 0 high).
- Golden image tests (pdf.js + @napi-rs/canvas in Node) for page numbers, watermark, rotated
  images, compression, flattened forms and signatures. Real tesseract-core OCR in Node.
- Fuzzing (each case in a worker thread killed after 20 s): the CI pass (520 runs, fixed seed),
  a 5,200-run pass with seed 777, and a 26,000-run random-seed pass, all with 0 failures. The
  first long runs found two hangs (absurd xref stream field widths; a truncated PNG); both are
  fixed, with regression fixtures in `packages/core/fixtures/regressions/`.
- E2E on **Chromium and WebKit**: every tool's happy path and main error paths, landing and
  privacy pages, per-route SEO metadata, sitemap, robots, manifest, 404 handling, offline (load
  once, go offline, merge, open an unvisited page), the update prompt (waits, is disabled while
  OCR runs, applies after), OCR integrity refusal, axe on every route, CSP header on every route,
  CSP blocks exfiltration, network guard and its self-test.
- Lighthouse (mobile defaults, Playwright's headless Chromium), all 15 pages: accessibility 100
  everywhere; performance 97-100 (lowest: `/privacy` 97).
- Hallmark sloplint on the landing and privacy pages: 0 FAIL (one WARN waived on record: the
  privacy page's H1 is the title the brief names). The render tier needs puppeteer-core, which is
  not installed, so pages were inspected from Playwright screenshots instead.
- Impeccable detector on all UI files: no findings.
- Security audit (security-audit skill, quick profile, source-only): 0 confirmed findings; two
  needs-validation leads and two hardening notes, all addressed (`docs/security-review.md`).

## Verified in CI (GitHub Actions, ubuntu-latest)

All jobs pass on `main`: typecheck, lint, unit tests, coverage, short fuzz pass, build; e2e on
**Chromium, Firefox and WebKit**; Lighthouse on every page; gitleaks (full history),
`pnpm audit`, licence allowlist; self-host Docker image build and Trivy scan (0 HIGH/CRITICAL);
CodeQL. The first runs needed fixes, recorded in the CHANGELOG: a reviewed gitleaks false
positive, nginx mainline plus `apk upgrade` for Trivy, a crash-only retry in the Lighthouse
script, and a Firefox axe quarantine (lifted since, see Known gaps).

Not runnable on the original dev machine (Windows): Docker (runs in CI). Firefox's `spawn UNKNOWN`
there comes from the Claude desktop app, which virtualizes `%LOCALAPPDATA%`: Windows cannot resolve
Firefox's side-by-side `mozglue` assembly through it (Application event log, source SideBySide). A copy
of the browsers outside AppData works: set `PLAYWRIGHT_BROWSERS_PATH` to it.

## Edit PDF on large files (measured 2026-12-15)

Plan item C1's Verify step. SPEC §7 has no target for the editor; the nearest is "thumbnail
grid for 200 pages: first 20 thumbnails < 1 s", read here as **first page shown < 1 s**. For
work over a second the rule is progress and cancel (CONTRIBUTING); saving has both.

- **Method:** `pnpm build && pnpm perf:edit` (`apps/web/e2e/perf/edit.perf.ts`, Playwright
  against the production build, 3 runs per file, medians below). The fixtures are generated at
  run time (`apps/web/e2e/perf/large-files.ts`), never committed: **text-heavy**, 500 pages, 51
  lines of Helvetica each, 0.9 MB; **image-heavy**, 183 pages of 300 dpi JPEG "scans" with a
  caption line each, 200.1 MB. Times are taken in the page with `performance.now()`: first page
  = file chosen until the "Page 1" picture has loaded; first outline = Existing text pressed
  until the first outline is on the page; save = Save pressed (one piece of text removed) until
  "Done", including core's check and the pdf.js read-back of every page.
- **Memory:** `performance.measureUserAgentSpecificMemory()` was not usable: it needs
  cross-origin isolation (the site sends COOP but not COEP) and Playwright's headless Chromium
  shell lacks it, while the full Chromium build does not launch on this machine. Reported
  instead, Chromium only: **JS heap**, the peak of `performance.memory.usedJSHeapSize` (main
  thread, polled every 50 ms, `--enable-precise-memory-info`), and **renderer**, the renderer
  process's peak working set from the OS (`PeakWorkingSet64`), which includes the workers,
  pdf.js and every copy of the file. WebKit has neither, so it reports times only.
- **Machine:** Windows 11, AMD Ryzen 9 9900X (12 cores), 62 GB RAM; Playwright 1.65.1
  (Chromium headless shell and WebKit builds 1255 and 2388). That is much faster than SPEC's
  "mid-range laptop (4-core, 8 GB)", so expect slower times there. WebKit here is the Windows
  port, not Safari on macOS. Firefox does not launch on this machine.

| Browser | File | First page | First outline | Save | JS heap | Renderer |
| --- | --- | --- | --- | --- | --- | --- |
| Chromium | text-heavy, before | 0.16 s | 0.12 s | 1.97 s | 33 MB | 556 MB |
| Chromium | text-heavy, after | 0.18 s | 0.12 s | 1.26 s | 28 MB | 576 MB |
| Chromium | image-heavy, before | 0.30 s | 1.70 s | 3.08 s | 1,006 MB | 2,346 MB |
| Chromium | image-heavy, after | 0.28 s | 0.84 s | 1.99 s | 609 MB | 1,926 MB |
| WebKit | text-heavy, before | 0.45 s | 0.19 s | 31.9 s | – | – |
| WebKit | text-heavy, after | 0.44 s | 0.18 s | 3.46 s | – | – |
| WebKit | image-heavy, before | 1.28 s | 1.89 s | 14.4 s | – | – |
| WebKit | image-heavy, after | 1.20 s | 0.85 s | 2.76 s | – | – |

"Before" is 1.6.0 (`8968f9e`), "after" is this change. The gap between Chromium's before and
after on unchanged steps (first page, text-heavy outline) is run-to-run noise.

What was found and fixed:

- **WebKit saves were 10× slower** than Chromium: each pdf.js page read is a round trip to
  its worker, which cost ~15 ms in WebKit against ~1 ms of work, and the read-back after a
  save (`checkRemoved`) made 2,000 of them one after another. Reads are now kept 8 in flight
  (`readAhead`, also used by Find across the document).
- **The first outline on a 200 MB file took 1.7 s**, most of it in `versionsDisagree`, which
  decoded the whole file to text and ran a regular expression over it on every page read and
  every save (~460 ms). It now scans the bytes (~60 ms), with a property test against the
  expression.
- **Copies of the file:** callers copied the bytes before `openDocument`, which copies them
  again for pdf.js; now each opening makes one copy, and buffers read for one opening are
  handed over with no copy. Renderer peak on the 200 MB file: 2.35 → 1.93 GB.

Still missed, and what it would take:

- **First page of the image-heavy file in WebKit: 1.2 s** (target < 1 s). The time is pdf.js
  decoding one 2550 × 3300 JPEG in that engine; Chromium does it in 0.3 s. Not contained: it
  needs a smaller first drawing or pdf.js changes.
- **Memory on large files: ~1.9 GB peak for a 200 MB file**, a risk on an 8 GB laptop and
  likely a crash on phones. During a save, the tab holds the file read once by the editor, the
  page view's pdf.js copy, the worker's copy and its output, and the read-back's own pdf.js
  copies of the original and the result. Reducing it means the read-back reusing the page
  view's open document for the original, and the worker op returning the saved file without
  the main thread keeping a second copy; both cross `usePage`, `checkRemoved` and the
  save flow in `Edit.tsx`.
- **Each page read still reloads the whole file in the worker** (workers stay stateless, owner
  decision 2026-12-09): about 0.2 s of `preflight` and 0.06 s of parsing per call on a 200 MB
  file, plus the copy to the worker. `preflight` decodes the file to text like
  `versionsDisagree` did, and could be scanned as bytes the same way, but it is a security guard
  and was left as is here.

## Known gaps

- The security audit could not execute code (no OS sandbox), cover WASM internals, or see
  deployment settings that live in GitHub/Cloudflare (`docs/security-review.md`). Its prose
  reports were not written (permission refusal in the sub-agent); the structured records are in
  `~/security-audit-skill/pdf-tools/run-1/`.
- HEIC (HEVC) is tested with a small picture made in Windows (`fixtures/photos`), not with a real
  camera photo (no licence-clean sample).
- Firefox axe workaround (Dec 2026): Firefox before 163 crashes the page process when an ARIA
  element reflection property (`ariaLabelledByElements` and six others) is read on one element from
  two JS worlds ([Mozilla bug 2090055](https://bugzilla.mozilla.org/show_bug.cgi?id=2090055)).
  Playwright's `getByRole` reads it from its isolated world, then axe-core reads it from the page.
  This was the "random" Firefox axe crash that quarantined those scans from Nov 2026. It happened on
  Windows too. `apps/web/e2e/axe.ts` makes the page's getters return null just before a Firefox scan,
  so axe reads the `aria-*` attributes instead. The verdicts are the same because the app never uses
  element reflection. Remove the workaround once Playwright ships Firefox 163 or later (1.65 ships
  159). The offline test is still skipped in Firefox because Playwright's offline emulation fails
  navigations before the service worker answers.
- OCR and watermark/page numbers/forms: Latin-script text only. Pages that already contain text
  are OCR'd again.
- Performance targets in SPEC §7 (50 MB scan compress < 20 s, 3 s/page OCR on real scans) are
  not measured on real-world files.
- Manual release check (SPEC §12.1: outputs open in Acrobat Reader, Chrome, macOS Preview) is a
  human step in LAUNCH.md.
- Batch mode (one operation over several files) is not offered for single-file tools.
- Edit PDF (release 1, additive editing): adds text, images, shapes and highlights on top of
  pages. Cover boxes hide page content but do not remove it, and do not hide form fields, comments or
  links, so they are not redaction.
- Edit PDF (release 2): removes or replaces text already on a page, verified twice (core and
  pdf.js) before download. Coverage measured on Chromium, Word (Acrobat), Microsoft Print to
  PDF, pdfTeX (arXiv), Adobe Designer (IRS forms), pdf-lib, LibreOffice, XeLaTeX, LuaLaTeX,
  InDesign, Illustrator, Antenna House and Paperhold's own OCR output: 96–100% of characters per
  file (ADR 0008, "Coverage gate").
- Edit PDF (release 3, 1.4): items are placed where you click or drag, text is typed on the
  page, and a Result view shows the page as it will be saved. Not done yet: a bottom sheet for
  settings on phones and pinch to zoom.
- Edit PDF (release 4, 1.5): find across the document, several runs or items at once, repeat on
  pages, snapping, a fit warning for replacement text, and text read per page. Measured locally
  (Chromium, Windows laptop, Dec 2026): a 1,000-page file shows its first page in 0.6 s and a
  page's existing text in 0.2 s, and saves one removal with the read-back in 1.4 s; a 500-page
  text-heavy file (45 lines a page) takes 1.1 s, 0.2 s and 1.9 s, JS heap 37 MB. Since done: the
  coverage gate for LibreOffice, XeTeX/LuaTeX, design tools and OCR output (B4, ADR 0008), and
  the 200 MB image-heavy timing ("Edit PDF on large files" above).
- Edit PDF (release 5, 1.6): tick, cross, today's date and a signature picture, for forms
  without fields.
- Edit PDF (release 6, Redact area, ADR 0009): built, needs an independent review before it is
  released under that name.

## Open questions for the owner

1. Analytics: keep none (default) or enable Cloudflare Web Analytics.
2. Socket.dev (or similar) for pull-request dependency review.
3. Brand: confirm or replace the manila-folder visual direction (`DESIGN.md`).
4. A HEIC photo you own and are happy to publish, for the test corpus.

## Next step

Continue [LAUNCH.md](LAUNCH.md) from section A step 4 (mailboxes) once paperhold.app is
registered, then sections C to E.
