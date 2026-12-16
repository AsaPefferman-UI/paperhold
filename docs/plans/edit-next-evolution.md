# Edit PDF: next evolution (plan)

- Status (2026-12-15, Paperhold 1.6.0 live):
  - Shipped: A0–A3 and C3 (Paperhold 1.4.0); B1, B2, B3, A4, A5, C1 (stateless, per page) and
    D1 Redact area after its fourth independent review (ADR 0009) (Paperhold 1.5.0); C2 keep
    edits, opt-in (Paperhold 1.6.0). Edit text in the line's own font (ADR 0010 route 1) shipped
    in 1.5.0 and installed fonts (route 2) in 1.6.0.
  - In progress: C1's measurement against SPEC §7, B4 (LibreOffice, XeTeX and OCR samples; the
    design-tool export needs the owner), the D2 spike, and D3.
  - Owner decisions, 2026-12-09: no B5 fonts for now (question 3), workers stay stateless
    (question 6), and a Redact tool is wanted (question 4). Question 5 (no stored edits, C2
    dropped) was reversed by the owner on 2026-12-13: C2 was built, off by default.
- Written against v1.3.1 (`a0dfd42`), 2026-12-08.
- Scope: function and user experience of `/edit`. Not a rewrite of the removal engine.

Effort scale: **S** = 1–2 days, **M** = 3–5 days, **L** = 1–2 weeks or more (including tests).

## 1. Where the editor is today

### What was reviewed

- Code: `apps/web/src/tools/Edit.tsx` (1,760 lines, the whole editor), `Edit.css`,
  `apps/web/src/lib/existingText.ts`, `apps/web/src/lib/thumbnails.ts`,
  `apps/web/src/components/RunPanel.tsx`, `apps/web/src/tools.ts`, `apps/web/build/ai.ts`,
  `packages/core/src/ops/edit.ts`, `ops/inspect-text.ts`, `content/*`, `limits.ts`,
  `apps/web/e2e/edit.spec.ts`.
- Docs: `docs/adr/0008-edit-pdf.md`, `docs/threat-model.md`, `docs/STATUS.md`, `CHANGELOG.md`,
  `README.md`, `PRODUCT.md`, live `https://paperhold.app/edit.md`.
- Live site: `https://paperhold.app/edit` in a Chromium pane, at desktop width (800 px) and
  at 375 × 812, with a three-page PDF generated in the page (Helvetica, six lines per page).
  Flow tried: add text, toggle Existing text, pick a run, Replace, save.

Not tested: real-world PDFs (Word, LibreOffice, scans), files over a few KB, a real touch
device, a screen reader, Firefox or Safari. Performance notes below come from reading the code,
not from measurement.

### What works well (keep)

- Removal is real and verified twice (core re-reads its output; pdf.js re-extracts), old streams
  are swept, and the tool says plainly what it does not reach. This is the product's edge over
  "white box" editors and must not be weakened.
- Every item is a focusable DOM element with full keyboard control, a mirrored "Items on this
  page" list and a live region. axe is clean with items placed and with existing text shown.
- Undo/redo (200 steps), leave guard, live flagging of characters the standard fonts lack,
  preview/saved baseline alignment covered by an e2e test.
- Bounded inputs (`EDIT_LIMITS`, `CONTENT_LIMITS`), typed errors, fuzzed op, no new dependencies.

### Main gaps (observed on the live site unless marked "code")

1. **It behaves like a form, not an editor.** New items always appear at a fixed spot
   (`add()` hard-codes `x: 0.35, y: 0.45`), not where the user clicks. Text can't be typed on
   the page: adding text focuses a textarea in the side panel, and double-clicking the item does
   nothing different. Text has no resize handle; other items have one corner handle only.
2. **Replace previews as an unreadable overprint.** After Replace, the new text is drawn over the
   old text, which is still visible under a hatch. Replacing "Invoice 2026-0042" with
   "…0099" showed both strings on top of each other. The user cannot see what they will get
   until they download and open the file.
3. **No result preview.** After saving there is a download link and "Start over" (which, in
   code, only clears the result and keeps the edits; the label suggests the opposite). To change
   something after checking the file, the user has no way to continue from the saved result.
4. **The page is small and far away.** A long warning notice, the file step and a paragraph of
   key instructions sit above the page. The stage is capped at `max-width: 40rem`, rendered once
   at 800 px, with no zoom. Page navigation is one `<select>` (10,000 options at the limit; code).
   The add bar and Undo/Redo scroll out of view.
5. **Mobile is close to unusable for existing text.** At 375 px the stage is 309 px wide and the
   run targets for 12 pt text are 6 px tall; the document is about 4,500 px tall, with the
   settings panel a full screen below the page it controls.
6. **One thing at a time.** Single selection only: no multi-select, duplicate, copy/paste, or
   "put this on every page". Existing text is picked one run at a time, and a run is whatever
   the producer emitted (often a word or a fragment), so replacing a line of a Word export
   means many separate picks. No search.
7. **The "copies remain" warning is a dead end.** After a save it lists page numbers; the user
   must go and find the words themselves.
8. **Replacement text rarely matches.** Only Helvetica/Times/Courier, Latin only, no width
   check, so the replacement can overrun the neighbouring text without warning.
9. **Large files (code).** `inspectText` runs over the whole file as soon as it is chosen, even
   if Existing text is never used. The file is copied several times (`file.arrayBuffer()` for
   inspect, a `slice(0)` for pdf.js, two more on save). Rendered page PNGs are kept forever.
   `checkRemoved` reads every page of both files (up to 2,000) with no progress and no cancel.
10. **Edits are lost on reload or crash.** Only a "leave?" prompt protects the session.
11. **Docs lag the tool.** `/edit.md` says "3. Check the settings. 4. Run it", generated from
    the generic template in `apps/web/build/ai.ts`; it does not describe an editor.
12. **Maintainability (code).** One 1,760-line component holds history, rendering, pointer and
    keyboard handling, three panels and the save flow. Every feature below touches it.

### Constraints every item below must keep

- **Browser-only.** No server, no uploads, no third-party runtime hosts. CSP
  (`connect-src 'self'`, `script-src 'self' 'wasm-unsafe-eval'`) unchanged; the e2e network
  guard (no non-GET, no body over 1 KB) must stay green.
- **Honest labels.** Cover is never called removal; removed text is never shown as painted
  over; no "redaction" claim without the mechanism to back it. The permanent notice stays
  (threat model row "cover box mistaken for redaction").
- **Verification is not optional.** Any path that removes text goes through `removeRuns`,
  `sweepUnreachable`, `verifyRemovals` and `checkRemoved`. No download when a check fails.
- **Budgets.** Lighthouse performance ≥ 90 and accessibility = 100 on `/edit`
  (`scripts/lighthouse.ts`); axe clean in every editor state; WCAG 2.2 AA; usable at 375 px;
  everything reachable by keyboard, including anything added for pointers.
- **Limits.** `EDIT_LIMITS`, `CONTENT_LIMITS`, per-op timeout and worker termination stay; new
  inputs get bounds and go into the fuzzer's `CASES`.
- **Supply chain and licence.** AGPL-3.0; exact pins, licence allowlist, no install scripts.
  A new dependency needs an ADR. Self-hosted data is hash-checked (as OCR data is).
- **Copy.** Plain sentences, British spelling in UI ("Colour"), no invented claims.

## 2. Recommendations

Ordered by priority. P0 = do first, P1 = next, P2 = worth doing, P3 = later bet.

### Theme A: make it feel like an editor (UI only, no core changes)

#### A0. Split `Edit.tsx` before adding features (P0, S–M)

- **Problem:** every item below lands in one file.
- **Proposal:** behaviour-neutral refactor into `apps/web/src/tools/edit/`: `history.ts`
  (reducer, unit-testable), `usePage.ts`, `Stage.tsx`, `ItemView.tsx`, `Properties.tsx`,
  `ExistingText.tsx`, `Toolbar.tsx`, `save.ts` (`go()` and result handling). `Edit.tsx` keeps
  state wiring only. Keep one lazy chunk.
- **Risk:** regressions in focus handling. Mitigation: no behaviour change in this PR; the
  528-line `edit.spec.ts` and both axe tests must pass untouched.
- **Verify:** e2e unchanged and green on Chromium, Firefox, WebKit; new vitest file for
  `history.ts` (undo skipping empty checkpoints, 200-step cap).

#### A1. Place where you click, type on the page (P0, M)

- **Problem:** gap 1. This is the largest single source of friction.
- **Proposal:**
  - Choosing Text/Rectangle/etc. arms the tool (`aria-pressed`); the next click on the page
    places the item there, and a drag sets its size. Escape disarms. Pressing Enter or Space on
    the armed button (keyboard path) keeps today's centre placement, so nothing is lost.
  - Text is edited in place: after placing, and on double-click or Enter on a text item, a
    textarea is positioned over the item with the same font, size and `--shift`. The side-panel
    textarea stays and mirrors it (screen readers, long text).
  - Eight resize handles for boxes; for text, a corner handle changes font size (what Alt+arrows
    already does).
- **Where:** `Stage.tsx` (pointer down/move/up on the stage, currently only clears selection),
  `ItemView.tsx`, `add()` taking a position, `Edit.css`.
- **Risks:** the in-place textarea must not shift the baseline (reuse `baselineShift`); pointer
  capture on touch; accidental placement while scrolling on mobile (place on tap-up with a
  movement threshold, as drag already does at 3 px).
- **Verify:** new e2e: click-to-place lands within 1% of the click; drag-to-size; type on page
  then save and compare with the existing "preview puts text where the saved PDF does" test;
  keyboard-only test still passes; axe with the inline textarea open.

#### A2. Show the real result (P0, M)

- **Problem:** gaps 2 and 3.
- **Proposal:** a "Preview result" toggle above the page (Edit | Result). Result runs the real
  `edit` op in the worker on the current items and renders that page of the output with pdf.js.
  It is the saved file, not a simulation, so it cannot mislead: removed text is gone because it
  is gone. Cache the output until the items change; reuse it when the user then presses Save.
  After a save, show the result view by default with a one-line summary ("2 text boxes added,
  1 piece of text removed, pages 1 and 4").
  - Rename "Start over" to "Keep editing" in the editor (it keeps the edits). Add "Edit the
    saved file" which loads the output as the new input (needed because removals change the
    page hash) and clears history.
  - The edit view keeps the overprint for now. Masking the old text there would read as a
    cover, which ADR 0008 rules out ("never painted over"). If Result alone is not enough, the
    fallback is to show the replacement in a callout beside the run until Result is opened
    (open question 1).
- **Where:** `save.ts` (share `go()` between preview and save), `usePage.ts` (render from
  arbitrary bytes), `RunPanel` gets an optional reset label.
- **Risks:** cost on large files: run on demand only, never on each keystroke; cancel the run
  when items change; show progress through the existing `useOperation`. `checkRemoved`'s
  whole-file search runs for Save only; the preview runs the per-page check only.
- **Verify:** e2e: replace text, open Result, the old words are not in the page's pdf.js text
  and the new ones are; pixel check that the old glyph area is clean; "Edit the saved file"
  round trip; leave guard still fires when edits exist after a preview.

#### A3. A workspace that fits the screen (P0, M)

- **Problem:** gaps 4 and 5.
- **Proposal:**
  - Notice: keep it permanent, shorten the visible part to two sentences ("Removing text takes
    it out of the page and the result is checked. A cover box only hides. Neither is certified
    redaction.") with a `<details>` holding today's full list. Update the threat-model row to
    describe the new wording.
  - After a file is chosen, collapse step 1 to one line (name, size, Change).
  - Sticky toolbar: add tools, Existing text, Undo/Redo, page controls, zoom, Save.
  - Page controls: Previous/Next buttons and a number input ("Page 3 of 120"), replacing the
    `<select>`. PageUp/PageDown when the stage has focus.
  - Zoom: Fit width, 100%, 150%, 200%, and Ctrl/Cmd + wheel and pinch. Re-render at the zoom's
    scale (capped by a pixel budget, e.g. 16 MP, as OCR does); the stage scrolls inside its own
    region with a visible focus ring and `tabindex="0"`.
  - Move the key instructions into a "Keyboard help" disclosure; keep `aria-describedby`.
  - Mobile: settings in a bottom sheet that opens when an item is selected; minimum 24 × 24 px
    targets for runs (WCAG 2.5.8) by padding the hit area, and "Text on this page" stays as the
    reliable way to pick small runs.
- **Where:** `Toolbar.tsx`, `Stage.tsx`, `usePage.ts` (`renderThumbnail(doc, n, width)` already
  takes a width), `Edit.css`, `components/ToolPage.tsx` only if the notice needs a new slot.
- **Risks:** sticky regions must not hide focused elements (WCAG 2.4.11); zoomed canvases use
  memory, so keep one rendered size per page and revoke the old URL; Lighthouse measures the
  empty state, so none of this may load before a file is chosen.
- **Verify:** axe in each state; e2e at 375 px (pick a run, replace, save without horizontal
  scroll); focus-not-obscured check with the sticky bar; `pnpm lighthouse` on `/edit`.

#### A4. Work on more than one thing (P1, M)

- **Problem:** gap 6, drawn items.
- **Proposal:** Shift-click and marquee multi-select; move, delete and nudge as a group;
  Duplicate (Ctrl+D) and copy/paste (Ctrl+C/V, in-app clipboard only, pasted on the current
  page); "Repeat on pages…" with the existing range syntax (`1-3,7,10-`, `ranges.ts`) for
  headers, stamps and covers; alignment guides that snap to page centre, other items and the
  boxes of existing text runs (already known from `inspectText`), with Alt to disable.
- **Where:** `history.ts` (`selected: number[]`, batch actions as one undo step), `Stage.tsx`.
  Core needs nothing: the op already takes a list (limit 2,000 items; show the count when
  Repeat would exceed it).
- **Risks:** multi-select with a keyboard and screen reader (use the items list with
  checkboxes as the accessible path); no single-key shortcuts without a modifier (WCAG 2.1.4).
- **Verify:** e2e for each action, including one undo step per batch; repeat-on-pages output
  checked page by page with pdf.js; axe.

#### A5. Quick marks for filling in flat forms (P1, S–M)

- **Problem:** the most common real "edit PDF" job is filling a form that has no form fields:
  tick boxes, a date, a signature. Today that means typing "X" and nudging it.
- **Proposal:** Tick, Cross and Today's date in the add bar (vector paths drawn with pdf-lib,
  so no font limits), and "Signature" which opens the existing `SignatureMaker` and inserts the
  result as an image item (reusing the opt-in saved signature from Sign).
- **Where:** new `tick`/`cross` kinds in `packages/core/src/ops/edit.ts` (validated like
  shapes, added to the fuzzer and to `edit-all-kinds.png` golden), `KINDS` in the editor,
  `components/SignatureMaker.tsx`.
- **Risks:** keep the Sign tool's wording (visual signature, not certified).
- **Verify:** core unit and golden tests; e2e for each; fuzz pass.

### Theme B: existing text that scales past one word

#### B1. Select lines and several runs at once (P1, M)

- **Problem:** gap 6, existing text.
- **Proposal:** in Existing text mode, drag a marquee or Shift-click to pick several runs; a
  "Whole line" button extends the pick to runs on the same baseline. Remove takes them all;
  Replace makes one text box with the joined label, the first run's position and the dominant
  size and style. Removable and locked runs in a pick are counted ("5 of 6 can be removed; one
  can't, because…").
- **Where:** `existingText.ts` (line grouping by baseline and gap, alongside `rowIndex`;
  `removalSet` already resolves groups and duplicates), `ExistingText.tsx`. Core unchanged:
  `removeText` already takes a list of runs.
- **Risks:** grouping on rotated or multi-column pages (group only runs with equal `angle` and
  overlapping baseline band; never across a gap wider than about two em).
- **Verify:** unit tests for grouping (two columns, rotated text, superscripts); e2e on a
  fixture with one line split into many runs; the two existing removal e2e tests unchanged.

#### B2. Find across the document, and make "copies remain" actionable (P1, M–L)

- **Problem:** gaps 6 and 7. Removing a name or account number everywhere is the job people
  come for, and the tool already knows how to find the copies.
- **Proposal:** a Find field in Existing text mode. It scans pages lazily with progress and
  cancel, lists matches by page ("Account number: 1234567890, page 3"), and offers "Remove all
  N" for runs that are removable, with the locked ones listed and explained. The match is the
  whole run containing the words; the list says so ("removes the whole piece of text").
  After a save, the "can still be read on pages…" notice gets links that open that page with
  the matching runs selected.
- **Where:** `existingText.ts` (`significantWords` and `remainingCopies` already do the
  matching; expose which runs matched, not just counts), `inspect-text.ts` (see C1 for the
  per-page call), `ExistingText.tsx`.
- **Risks:** a match inside a long run removes more than was searched for: show the full run
  text before confirming; never auto-remove. Search limits: `SEARCH_PAGES` (2,000) stays, said
  in the UI. Hidden OCR layers: show them as matches labelled "hidden text layer".
- **Verify:** unit tests in `existingText.test.ts`; e2e: three copies on three pages, one in a
  hidden layer, remove all, save, no "copies remain" notice; a doctored-result negative test
  as the ADR requires for every check.

#### B3. Tell the user when a replacement does not fit (P1, S)

- **Problem:** gap 8, the cheap half.
- **Proposal:** measure the replacement with the standard font's metrics and compare with the
  removed run's box; when it is wider, show "This is wider than the text it replaces and may
  overlap what follows" with a "Shrink to fit" button (reduces size, floor at
  `EDIT_LIMITS.minFontSize`).
- **Where:** export a `measureText(font, bold, italic, size, text)` helper from core (pdf-lib's
  standard-font metrics, no document needed), used by the editor.
- **Verify:** core unit test against pdf-lib `widthOfTextAtSize`; e2e for the warning.

#### B4. Finish the coverage gate (P1, S–M)

- **Problem:** ADR 0008 marks the gate partial: LibreOffice, XeTeX/LuaTeX, InDesign/Illustrator
  and OCR output are unmeasured, yet these are everyday inputs.
- **Proposal:** generate the samples locally (LibreOffice headless, XeLaTeX, Paperhold's own OCR
  output, one design-tool export supplied by the maintainer), run
  `packages/core/scripts/text-coverage.ts` and `text-remove-check.ts`, add rows to the ADR table
  and fix what they find before building B1 and B2 on top.
- **Verify:** the two scripts; regression fixtures for each finding.

#### B5. Better-matching and non-Latin replacement text (P2, L, needs an ADR)

- **Problem:** gap 8, the expensive half. Also the standing Latin-only limit in Edit, Watermark
  and Page numbers.
- **Proposal:** embed an open font through `@pdf-lib/fontkit`, subset on save. Ship one sans
  and one serif family (for example Noto Sans and Noto Serif, OFL), self-hosted, fetched only
  when a text item needs them, SHA-256 checked like OCR data, precached by the service worker
  on first use. Standard fonts stay the default.
- **Risks:** ADR 0008 rejected this "until users ask": a new dependency and 0.5–1 MB per font.
  Licence allowlist (MIT for fontkit, OFL for fonts) and `THIRD_PARTY_NOTICES.md`. The preview
  must use the same font file (`FontFace` from the fetched bytes) to keep preview/saved parity.
  Complex shaping (Arabic, Indic) is out of scope for the first cut; say which scripts work.
- **Verify:** golden images; preview-parity e2e per font; Lighthouse unchanged (lazy load);
  integrity-refusal e2e as OCR has.

### Theme C: confidence and scale

#### C1. Large-file performance (P1, M)

- **Problem:** gap 9.
- **Proposal:**
  - Read the file once into one `ArrayBuffer`; give pdf.js and the worker copies only when
    needed, and drop them after use.
  - Inspect text lazily: only when Existing text is first turned on, and per page
    (`inspectPage` exists in `ops/inspect-text.ts`; add a `page` argument to the op or a
    second op) with the worker keeping the parsed document between calls. The
    `conflicting-versions` and `sharedWith` checks stay whole-file, run once.
  - LRU for rendered pages (keep about 10; revoke the rest).
  - `checkRemoved`: progress and cancel, and a single pass per page.
- **Where:** `usePage.ts`, `existingText.ts`, `packages/core/src/ops/inspect-text.ts`,
  `dispatch.ts`/`protocol.ts` if the op signature changes, `apps/web/src/worker/pool.ts` if
  the worker keeps state (today each op is stateless; keeping a document needs an explicit
  lifetime and must still die on timeout).
- **Risks:** a stateful worker is a design change; the simpler first step is per-page inspect
  that reloads the file each time, which is already better than today for anyone who never
  opens Existing text. Page hashes must come from the same bytes the save uses.
- **Verify:** a generated 500-page, text-heavy fixture and a 200 MB image-heavy one, with a
  scripted timing check (time to first page, time to first Existing text outline, peak JS
  heap via `performance.measureUserAgentSpecificMemory` where available); record numbers in
  `docs/STATUS.md` (SPEC §7 targets are still unmeasured).

#### C2. Keep edits across a reload (P2, M)

- **Problem:** gap 10.
- **Proposal:** opt-in "Keep my edits on this device until I save" (off by default, like the
  saved signature). Stores the item list and placed images in this origin's IndexedDB, keyed by
  the file's SHA-256, never the PDF itself. On reopening the same file: "Restore 7 edits from
  earlier?" A Forget button, automatic deletion after a successful save and after 7 days, and a
  line on `/privacy`.
- **Risks:** typed text and images are personal data at rest on a possibly shared computer,
  which is why it is opt-in. Removal items carry page hashes, so a changed file invalidates
  them cleanly. Add a threat-model row.
- **Verify:** e2e: opt in, add, reload, restore, save, storage empty; not opted in means
  nothing is written (assert IndexedDB is empty).

#### C3. Bring the docs in line (P0, S)

- `apps/web/build/ai.ts`: tool-specific steps for `/edit.md` (choose, place or pick existing
  text, preview, save) and a "What removal does and does not do" section taken from the notice.
- README and `docs/STATUS.md`: update "Known gaps" as items ship; ADR 0008 gets a "release 3"
  section for anything that changes behaviour (A2's result preview, B2, D1).
- **Verify:** `pages.spec.ts` already checks the generated `.md` files; extend its expectation.

### Theme D: bigger bets

#### D1. Redact an area, honestly (P2, L, needs an ADR and a threat-model change)

- **Problem:** the threat model lists "Redaction leaving hidden text" as v2, not started. Users
  will keep using Cover as redaction whatever the label says. The pieces for a real answer
  exist.
- **Proposal:** a "Redact area" tool. The user draws a box; the editor lists what is under it.
  - If everything under the box is removable text: remove those runs (existing verified path)
    and draw a black box.
  - If anything else is under it (a picture, embedded graphics, locked text, a form field or
    comment): offer "Turn this page into a picture" which renders the page with the box burned
    in (pdf.js, 200 dpi default) and replaces the page with that image. The words under the box
    are then gone from the page by construction; the cost (no selectable text on that page,
    larger file, annotations on that page dropped) is said before the user confirms.
  - Still not called certified. Metadata, bookmarks, attachments and other pages are still out
    of reach and the notice still says so.
- **Where:** `packages/core/src/ops/edit.ts` (a `redact` item that expands to `removeText` plus
  a box, and a page-replace path reusing `images-to-pdf.ts`), `Stage.tsx`, verification
  extended so that after a rasterised page no content stream, annotation or structure element
  of the old page is reachable.
- **Risks:** highest-stakes feature in the product; a mistake here is a privacy failure, not a
  bug. Needs its own independent review, negative tests for every check, fuzz cases, and the
  word "redact" only after that review passes. Partially covered glyphs: a run that merely
  touches the box is removed whole.
- **Verify:** qpdf uncompressed scans in tests for the redacted words; pdf.js text extraction;
  pixel check that the box area is uniform; the doctored-result tests.

#### D2. Edit part of a run (P3, L, spike first)

- **Problem:** removing one word from a long run removes the whole run today.
- **Proposal:** spike only. Cutting glyphs out of a `TJ` array needs the cut glyphs' advance
  put back as a `TJ` adjustment, so correctness would depend on font widths, which ADR 0008
  deliberately avoided. Measure on the coverage corpus how often simple fonts with `/Widths`
  make this exact, and decide then.

#### D3. Cover and annotations (P3, M)

- Flatten or remove annotations under a cover or redaction box (the ADR left this "for later").
  Fold into D1's page-to-picture path first; do the general case only if asked for.

## 3. Roadmap

| Release | Theme | Items |
| --- | --- | --- |
| **v1.4** "Feels like an editor" | UI only, no new dependencies, no protocol change | A0 split, A1 click-to-place and inline text, A2 result preview and keep editing, A3 workspace (notice, sticky bar, zoom, page controls, mobile sheet), C3 docs |
| **v1.5** "Existing text at scale" | Mostly `existingText.ts`, small core additions | B4 coverage gate, B1 multi-run and lines, B2 find and actionable copies, B3 fit warning, C1 performance, A4 multi-select/duplicate/repeat |
| **v1.6** "Fill and finish" | Small core additions, one optional dependency decision | A5 tick/cross/date/signature, C2 keep edits (opt-in), B5 fonts if the ADR is accepted |
| **Later** | Needs ADRs and outside review | D1 redact area, D2 partial-run spike, D3 annotations |

v1.4 could be split into 1.4.0 (A0, A1, C3) and 1.4.1/1.5 (A2, A3) if smaller releases are
preferred; A0 must land first either way.

Each release keeps the existing gates: typecheck, lint, unit, coverage > 80% in core, fuzz
(any core change adds `CASES`), e2e on three browsers, axe in every new state, network guard,
`pnpm lighthouse` (performance ≥ 90, accessibility = 100), licence allowlist, and the manual
check that outputs open in Acrobat Reader, Chrome and Preview.

## 4. Non-goals

- Any server, account, cloud save, sharing or collaboration.
- Word-processor editing: reflowing paragraphs, tables, or moving existing text and images
  around the page. (Editing one line in its original or an installed font is proposed in
  ADR 0010.)
- Claiming certified redaction, or keeping digital signatures valid after an edit.
- Freehand drawing (no keyboard equivalent; ADR 0008). A typed or drawn signature inserted as
  an image (A5) is the exception, using the existing Sign component.
- Removing text inside pictures by OCR, or editing scans as text.
- AI features, telemetry, or anything that needs a network request.
- A full WASM PDF engine (rejected in ADR 0008).
- PDF/A or PDF/UA conformance of the output (edited tagged PDFs are not re-tagged).

## 5. Open questions for the maintainer

1. **Replace preview:** is a real "Result" view (A2) enough, or should the edit view also make
   a replaced run legible? The ADR rule "never painted over" rules out the obvious fix.
2. **Notice length (A3):** is a two-sentence permanent notice with the full list in a
   disclosure acceptable under the threat model, or must the whole text stay visible?
3. **Fonts (B5):** has anyone asked for non-Latin or better-matching text yet (feedback votes
   carry no text)? Is roughly 1 MB of lazily loaded, self-hosted font data acceptable, and is
   `@pdf-lib/fontkit` (MIT, last published some time ago) acceptable to pin?
4. **Redaction (D1):** do you want Paperhold to offer something named "Redact" at all, given
   the review cost, or keep "Remove text" plus "Cover" and the current wording?
5. **Stored edits (C2):** opt-in as proposed, or not at all (nothing about a document ever at
   rest)?
6. **Stateful worker (C1):** is keeping a parsed document in the ops worker between calls
   acceptable, or should every op stay stateless as today?
7. **Mobile ambition:** "usable for adding text and a signature at 375 px" (proposed), or full
   existing-text editing on phones?
8. **Sample files:** can you supply one InDesign or Illustrator export and one third-party OCR
   output for the coverage gate (B4)? They stay outside the repo.
9. **Release size:** one v1.4 as listed, or the split in section 3?
