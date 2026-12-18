# One workspace for every tool: feasibility

- Status: discussion only. Nothing is built. Written 2026-12-18 against `main` at `e817b46`
  (Paperhold 1.6.2).
- Question: could a user add a PDF once, apply any number of operations from any tool, in any
  order, to that one document, and export the changed PDF from one place at the end?
- Related: ADR 0001 (client only), ADR 0008 (Edit PDF), ADR 0009 (Redact area), ADR 0010 (Edit
  text), `docs/threat-model.md`, `docs/plans/edit-next-evolution.md` (A0, A3, C1),
  `docs/STATUS.md` (memory on large files).

## Short answer

**Go, with limits.** Every op that keeps a document as a document can already be chained. Each
one takes a whole PDF as bytes and returns a whole PDF as bytes, and none of them depends on
anything an earlier op leaves behind. The hard part is not the chaining. It is keeping ADR 0009's
removal checks true. Those checks hold when three rules are kept:

1. A removal is checked exactly as today, against the bytes the preview is showing. So the
   workspace must apply each step for real and keep the result, rather than replaying a list of
   steps at export.
2. Whether a file may have anything removed is decided on the file as it was opened, and that
   answer holds for the whole session. The spike below shows that running another tool first can
   turn a refused file into an accepted one.
3. Export runs the cross-file part of the removal check again on the final file, and Protect
   only happens at export.

The model to build is a hybrid. Each tool's panel keeps its own pending changes, as Edit PDF does
now. "Apply" turns them into a new version of the document, checked in full. The history is a
stack of those versions, limited by memory. Ship it in steps (section 6): first an "Open the result
in another tool" handoff, which needs no core change, then the workspace without removal, then
removal inside the workspace behind its own review gate.

## 1. Today's model

Every tool is its own route (`apps/web/src/routes.tsx`, `tools.ts`; `TOOL_GROUPS` sorts them into
Edit, Arrange, Convert and Sign & secure). A tool page is a `ToolPage` (title, lede, privacy note,
and an optional permanent `notice`), a file picker (`SingleFile` or `FileList`), the options, and a
`RunPanel`.

`useOperation(op)` (`lib/useOperation.ts`) runs one op on the worker pool and holds the state
`idle → running → done | error`. When the op is done it turns `OpOutput.files` into object URLs
(`toDownloads`). `RunPanel` then shows the "Done on this device" stamp, the tool's `results` (its
checks), and the download buttons, in that order.

The pool (`worker/pool.ts`) runs up to `min(4, cores − 1)` workers. **Workers are stateless**: the
owner decided this on 2026-12-09 (STATUS.md). Each run gets its input buffers *transferred*, which
detaches them on the main thread. A run that times out (5 min) or is cancelled has its worker
terminated.

Core (`packages/core/src/dispatch.ts`) has one entry point, `runOp(op, args, ctx)`, which looks
the op up in `registry`. `protocol.ts` types every op's args. The output is always
`{ files: OutputFile[]; data? }`. Every PDF op opens its input with `loadPdf` (`pdf.ts`). That
checks the `%PDF-` header, runs `preflight` against xref bombs, refuses encrypted files, and
enforces a limit of 10,000 pages. With options it also runs `readersDisagree` and `checkRefs`.
Each op then saves the whole file again with `savePdf` (pdf-lib, object streams on, Producer and
Creator fixed). No op writes an incremental update.

| Op (route)                | Core op(s)                          | In → out                              | Checked after saving                                                                                                                                                                                                                                                                                                                                                                                             |
| ------------------------- | ----------------------------------- | ------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Edit PDF, no removal      | `edit` (+`inspectText`, `prepareFont`) | 1 PDF (+images, fonts) → 1 PDF       | Nothing beyond the save. The Result view (`useResult`) opens the real output with pdf.js.                                                                                                                                                                                                                                                                                                                       |
| Edit PDF, with a removal (Remove text, Redact area, Edit text) | `edit` | 1 PDF → 1 PDF + `EditResult` | Core, before: `readersDisagree` and `checkRefs` (`READ_TWO_WAYS` refusal) and `checkPages` against pdf.js's page list. Core, after: `verifyRedacted` for each box, `sweepUnreachable`, `oldContentKept`, then the saved file is loaded again and must pass both reader gates, `verifyRemovals`, `verifyPicture` and `verifyAnnotationsGone`. Web (`Edit.tsx` `go`): a proof copy saved with the boxes unpainted, `proveRemoval` (`lib/proof.ts`), `checkUnderBoxes`, `changedPages` for pages that share resources, and `checkRemoved` (`lib/existingText.ts`), which searches every page of the saved file for the removed words. |
| Merge                     | `merge`                             | N PDFs → 1 PDF                        | Page limit across all files; nothing after saving.                                                                                                                                                                                                                                                                                                                                                                     |
| Split                     | `split`                             | 1 PDF → N PDFs (one zip)              | Nothing after saving.                                                                                                                                                                                                                                                                                                                                                                                                  |
| Organize                  | `organize`                          | 1 PDF → 1 PDF                         | Nothing after saving.                                                                                                                                                                                                                                                                                                                                                                                                  |
| Page numbers, Watermark   | `pageNumbers`, `watermark`          | 1 PDF → 1 PDF                         | `assertEncodable` before drawing; nothing after saving.                                                                                                                                                                                                                                                                                                                                                                |
| Compress                  | `compress` (+qpdf)                  | 1 PDF → 1 PDF                         | Keeps the original if the result isn't smaller; checks qpdf's exit code.                                                                                                                                                                                                                                                                                                                                                         |
| Images to PDF             | `imagesToPdf`                       | N images → 1 PDF                      | Images are decoded and validated in the worker.                                                                                                                                                                                                                                                                                                                                                                         |
| PDF to images             | none (runs in the page, pdf.js)     | 1 PDF → N images (zip)                | n/a                                                                                                                                                                                                                                                                                                                                                                                                                    |
| Fill form                 | `inspectForm`, `fillForm`           | 1 PDF → field list; 1 PDF → 1 PDF     | Values are checked against each field's type and options; optional flatten.                                                                                                                                                                                                                                                                                                                                                         |
| Sign                      | `sign`                              | 1 PDF + image → 1 PDF                 | PNG/JPEG validation; a visual stamp only.                                                                                                                                                                                                                                                                                                                                                                              |
| Protect                   | `protect` (qpdf)                    | 1 PDF → 1 encrypted PDF               | qpdf's exit code, with one retry on a repaired copy.                                                                                                                                                                                                                                                                                                                                                                         |
| Unlock                    | `unlock` (qpdf)                     | 1 encrypted PDF + password → 1 PDF    | qpdf's exit code; `wrong_password`.                                                                                                                                                                                                                                                                                                                                                                                      |
| OCR                       | none in core for recognition (`lib/ocr.ts`, own worker), then `addTextLayer` | 1 PDF → 1 PDF | Words the font can't encode are dropped; the pages are matched to the file.                                                                                                                                                                                                                                                                                                                                                                   |

Only Edit PDF checks its own output, and it only does so when something is removed. Everything
else trusts pdf-lib's or qpdf's save.

## 2. Can ops chain?

Yes, for every op whose input and output are one PDF. The interface already allows it, because
`OpArgs[op].file` is `{ name, bytes }` and `OpOutput.files[0]` is `{ name, mime, bytes }`, so
`files[0].bytes` can become the next op's `file.bytes`. No op reads anything other than the bytes,
and no op leaves state anywhere else. Ops that read `EditArgs.pages` or page hashes take them
from the bytes they are given. That is what makes the hybrid model (section 3) safe.

How each op fits the workspace:

| Op            | Kind                          | Place in the workspace                                                                                                                        |
| ------------- | ----------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------- |
| Edit PDF      | doc → doc                     | A step (panel). The removal kinds follow the rules in section 4.                                                                                                    |
| Organize      | doc → doc                     | A step. The history keeps a page map (old index → new index and turn) so later labels and the export check can follow pages.          |
| Page numbers  | doc → doc                     | A step.                                                                                                                                         |
| Watermark     | doc → doc                     | A step.                                                                                                                                         |
| Fill form     | doc → doc                     | A step (inspect, then fill). Once flattened, there is nothing left to fill, so the panel says so.                                                                    |
| OCR           | doc → doc                     | A step. It is slow and runs page by page, rendering in the page and using the OCR worker. The step records the words, so replaying it is cheap (`TextLayerArgs.pages`). |
| Sign          | doc → doc                     | A step that locks the document (section 4.5).                                                                                                                         |
| Compress      | doc → doc                     | **An export option.** It is size-oriented, keeps the original when the result isn't smaller, and has no reason to be followed by other edits.                    |
| Protect       | doc → encrypted doc           | **An export option, always last.** `loadPdf` refuses encrypted input, so nothing can follow it anyway.                                        |
| Unlock        | encrypted doc → doc           | **The way in.** Opening a protected PDF asks for its password, and the unlocked copy becomes the first version.                                                       |
| Merge         | many → doc                    | **A way in** ("Start from several PDFs"), and later a step, "Insert pages from another PDF" (`merge` with the current version plus the new files).                                    |
| Images to PDF | images → doc                  | **A way in**, and later a step, "Insert images as pages" (`imagesToPdf`, then `merge`).                                                                         |
| Split         | doc → many                    | **An export format** ("Export as several files": the same ranges and every-N modes, as a zip).                                                                |
| PDF to images | doc → images                  | **An export format** ("Export as images").                                                                                                                     |
| inspectForm, inspectText, prepareFont | read only     | Helpers inside panels, not steps.                                                                                                                        |

Nothing has to stay as a page of its own *only* because it can't chain. Every tool page should
still stay, for search and for people who want one quick job (section 5.5).

## 3. Composition model

### (a) Apply each step at once, with an undo stack of byte snapshots

Each "Apply" runs one op on the current version and keeps the output as the new version.

- **Preview:** always the real file, opened once in pdf.js and opened again after each apply. This
  matches ADR 0008's rule that Result shows the saved file and never a simulation.
- **Removal checks:** they work unchanged. The "original" the proof compares against is the
  current version, which is exactly what the user saw.
- **Cost:** one full parse and save per step. That takes seconds on a 200 MB file. A save with a
  removal takes much longer: STATUS and the CHANGELOG measure about 24 s for a 1,000-page file in
  Safari, and about 35 s for a 200 MB file of scanned pages. The work is only done once, though.
- **Memory:** one snapshot per step. Edit PDF alone already peaks at about 1.9 GB on a 200 MB
  file (STATUS.md), so an unbounded stack is not possible on large files.

### (b) Keep a list of pending steps and render them all at export

- **Memory:** small (the original plus each step's arguments).
- **Not viable across tools**, for four reasons:
  1. To show the user anything, the preview has to render the composed result. That means
     replaying every step on each change, so the cost grows with the length of the history.
  2. Many steps need *their input* before their arguments can even be written: removal items
     carry page hashes; the Redact picture is a PNG drawn by pdf.js "from the page with any text
     removals already made"; Organize names page indexes; OCR's words come from rendering the
     pages; Fill form's fields come from `inspectForm`.
  3. ADR 0009's proof compares "the original the preview opened" with the result. Under (b),
     the preview and the export would be produced separately, so the checks would prove the wrong
     pair of files.
  4. An error at export ("page 3 can't be redacted") would show up long after the step that
     caused it.
- Within one tool, though, (b) is exactly how Edit PDF works today (`items`, `useResult`,
  `go`), and that should stay.

### (c) Hybrid (recommended)

- **Panels keep (b):** a panel collects its pending changes (Edit's items, Organize's grid, Sign's
  placements, Fill form's values) and previews them as it does now.
- **History uses (a):** "Apply" commits the panel. It runs the op, runs that tool's own checks
  (all of Edit's `go` when there is a removal), and pushes `{ step, args, bytes, sha256, results }`.
  Only then does the next panel open on the new version.
- **Memory budget:** the original and the current version are always kept. Snapshots in between
  are kept while the total stays under a budget, for example 512 MB on a desktop and 256 MB when
  `navigator.deviceMemory ≤ 4` or the pointer is coarse. The oldest snapshot in between is dropped
  first.
- **Undo past a dropped snapshot:** in v1 this is not offered ("Undo is limited for large files.
  You can go back to the original."). A later step (6.5) replays the recorded arguments from the
  nearest kept snapshot and compares the SHA-256 with the recorded one. A replayed removal step
  whose hash differs is never accepted without running its full checks again. Protect is
  random and never in the history; replay excludes OCR recognition (the words are recorded);
  pdf-lib saves are expected to be deterministic for the same input, but this is not yet tested (section 7).
- **Snapshots stay in memory only:** never IndexedDB or OPFS. The privacy page promises that
  Paperhold never keeps "the PDF itself" (`pages/Privacy.tsx`). They are dropped when the
  workspace closes, and `setLeaveGuard` asks before navigating away with changes.
- **Workers stay stateless:** each apply transfers a *copy* of the current version to the worker
  (`bytes.slice()`, because `pool.run` detaches what it transfers). The output comes back
  transferred and becomes the new version. Keeping the parsed document in a worker would save a
  parse per step, but it goes against the owner's 2026-12-09 decision, and Edit's checks load the
  saved bytes again anyway.
- **Preview in step with the document:** there is one `PDFDocumentProxy` for the current
  version, shared by the page view, the thumbnails, Organize's grid and Edit's text reader, and
  keyed by the version's hash. On each commit it closes, renders still in flight are cancelled,
  and object URLs are revoked (the pattern in `useResult` and `useThumbnails`). An apply costs
  about 3× the file size briefly (the kept version, the worker's copy and output, and pdf.js's
  copy). The workspace should therefore have **its own size limit: 200 MB** (today's warning
  threshold), and point to the single tools above it.

## 4. Safety and verification

This section decides whether the idea works. In summary: **chaining never brings removed text
back, and most combinations need no new check. Two things do need new rules: the reader gate
can be laundered through another op, and the final file needs a whole-file search.**

### 4.1 Spike (throwaway, not committed)

I wrote a vitest file in `packages/core/test/` against `main` and deleted it after running it.
It used `runOp` from `test/run-op.ts` and the shapes from `redact-generations.test.ts`.

- **Q1, laundering.** I built a one-page file whose `/Contents` names `N 3 R` for an object
  `N 0 obj`, with "SECRET 4711" and "Keep this line" on the page.
  - Redacting it directly is refused (`invalid_input`, "can be read in more than one way").
    pdf.js can't open it either ("Inconsistent generation in XRef").
  - After **Watermark**, pdf.js opens the file and shows only "DRAFT". pdf-lib had read the page
    as empty, so the page's original text vanished from view, but "SECRET 4711" is still in the
    bytes as an object nothing references.
  - A Redact box on that watermarked file is **accepted**, and its output no longer contains the
    secret (`sweepUnreachable` drops the orphan object).

  So the outcome here was safe. But **whether removal is refused depends on what ran first**, and
  the version the user redacts may already differ from the file they opened, with nothing to say
  so.
- **Q2, ops after a redaction.** A text-only Redact box on a clean file, followed by each of
  Watermark, Page numbers, Organize (turned), Compress (Node qpdf and the JPEG service) and Fill
  form with flatten. In every case "SECRET 4711" is in neither the raw nor the inflated streams,
  and pdf.js reads only the kept text plus what the op added.

  This is what the code predicts. Every op rewrites the file it was given, so what is gone stays
  gone. The only ways to bring it back would be to process an *older* version again (replay, or a
  stale preview, thumbnail or snapshot) or to export the wrong version.

### 4.2 Each combination

**A redaction followed by:**

- **Compress:** safe. qpdf's `--remove-unreferenced-resources` and the JPEG re-encode work on
  what remains. A page turned into a picture gets more lossy, but the black box stays black.
- **OCR:** safe. Recognition reads pixels, and a box is solid black. On a page turned into a
  picture, OCR gives back searchable text for what is visible, which is a good pairing. The
  recognised words go in the export check's `added` list.
- **Flatten:** safe. It only bakes field appearances, and the Redact steps already removed the
  fields under the boxes (amendment 1) or dropped the page's fields entirely (picture way).
- **Sign, Watermark, Page numbers, Edit additions:** safe. What they add belongs to the user and
  may sit on top of a box, as ADR 0009 already allows for labels.
- **Merge or insert pages:** safe for this document, but the redaction claims cover only the
  pages that existed when the redaction was made. The export copy says so.
- **Organize:** safe. Deleted pages are gone. The page map keeps the history labels right.

**A redaction coming after:**

- **OCR:** its text layer is ordinary show operators in render mode 3, one word per chain
  (`text-layer.ts`; the D2 spike notes it). They are removable runs, so a text-only box takes
  the invisible words too. This needs a regression test (section 7).
- **Fill form (not flattened):** a field widget under a box blocks the text-only way (only links
  and comments are removable), so the user needs the picture way. That is correct and already
  explained.
- **Flatten:** this turns fields into form XObjects drawn on the page. A form XObject under the
  box refuses the text-only way, so again the user needs the picture way.
- **Sign:** the signature image under the box counts as a painted area, so the text-only way is
  refused. Sign is locked anyway (4.5).
- **Watermark or Page numbers:** they draw real text, so a text-only box removes the whole
  watermark word too. The editor already lists what is under the box before saving.
- **Compress:** its output is clean qpdf or pdf-lib output, so the reader gates pass as on any
  saved file.
- **Any pdf-lib op on a file that fails the reader gate:** this is the laundering in Q1, and it
  needs rule R2.

### 4.3 Rules the workspace needs

- **R1. Check each removal exactly as today.** A removal is checked against the current version
  the preview shows: all of `go` in `Edit.tsx`, with `pageList` taken from the shared proxy.
  Nothing about ADR 0009's gates changes. The Edit panel commits only after those checks pass.
- **R2. Decide eligibility for removal once, on the opened file.** When a file is opened, run
  core's first gate (`readersDisagree`, `refsUnsafe(checkRefs)`) and the pdf.js open. If either
  fails, removal is off **for the whole session**, whatever later versions would pass, and the
  workspace says so when the file is opened: "This file can be read in more than one way, so
  Paperhold can't remove text from it. Adding text, pages and stamps still works. Save it again in
  another PDF app and open that copy to remove text." This is the 1.6.1 message and remedy, given
  earlier. The other gates (`checkPages`, the content hash, the proof) still run on the current
  version at every removal. Core needs no change; only an `inspect` call when a file is opened.
- **R3. Snapshots from before a removal hold the removed content.** They are never offered for
  download (there are no downloads per step). They never leave memory. They go when the user
  undoes past them or closes the workspace. Export always takes the current version. Undoing past
  a removal says that the removal is undone.
- **R4. Check the whole file again at export.** If the history contains a removal, Export runs
  three checks before offering the file:
  1. core's reader gates on the final bytes, in a small new read-only op such as
     `checkReaders`;
  2. `checkRemoved` on the final file, for the removed words of *every* removal step, with
     `added` holding the text that later steps drew (Watermark, Page numbers, Edit text, Sign has
     none, and OCR's words);
  3. the same "copies remain" warning as today if any of the words are found.

  A later step can't bring removed text back (4.1), but a Merge or an Edit can add the same words
  in another place. The user should hear about that once, at the end, in the same form Edit uses
  today. Running `checkUnderBoxes` again at export is *not* proposed. Later steps legitimately draw
  over boxes (a diagonal watermark), so the check would refuse files that are fine, and Q2 shows
  there is nothing for it to catch.
- **R5. Never replay a removal without checking it again** (see 3c).

### 4.4 Explaining refusals once steps are chained

Today's refusals name the page and the cause, for example "a signature image is under the box",
"a form field", or `PICTURE_FONTS`. In the workspace the cause is often an earlier step. The
panel should:

- keep core's message as it is (it is accurate);
- add a sentence about the step when the refused page was changed by an earlier step whose kind
  explains it: Sign or Flatten (painted areas, form XObjects), Fill form (fields), or Watermark
  (text that would be removed). For example: "Page 2 was signed in step 3, and the signature is
  under the box. Undo step 3, redact, then sign again, or turn the page into a picture."
  The step-to-page link comes from the history, not from core, so this needs no core change;
- show the order hint in the empty state of the Edit panel: *Edit and redact first, then
  arrange, stamp, fill and sign, and compress or protect when exporting.* The order is advised,
  not enforced, except for 4.5.

The R2 refusal is shown once, when the file is opened, and again on the panel's removal
controls (the controls are disabled, with the reason next to them, never hidden).

### 4.5 Locks

- **Protect** exists only in Export, so nothing can follow it by construction. The export checks
  (R4) run *before* encryption, because pdf.js would otherwise need the password.
- **Sign** is a visual stamp, so no cryptographic signature breaks if something follows it. The
  lock is about honesty: the person signing saw the final document. After a Sign step, the tool
  panels are disabled with "Signing is the last change. Undo the signature to change the document
  again." Only Export remains. The Sign panel keeps its permanent note (visual signature, not a
  certified or cryptographic e-signature), and Export repeats it when a signature is present.
- **Flatten** is not a lock. Fill form simply has no fields left to fill.

### 4.6 Copy rules (ADR 0008 and 0009)

All of them survive, as long as they are tied to where the user is working rather than to the
route:

- The short permanent line (removal reaches the page itself and not copies elsewhere; a cover
  only hides; neither is certified redaction), with its "What removal does and does not reach"
  disclosure, moves from the `/edit` `ToolPage` `notice` to the **Edit panel**. It is always
  visible while the panel is open, and also in **Export** whenever the history has a cover or a
  removal.
- The caveats for each mode (Cover, Redact area, Existing text) stay in the panel's settings, as
  today.
- History labels say what happened: "Removed text, page 2", "Redacted area, page 3",
  "Covered area, page 4 (covers, does not remove)". They never say "certified" or "secure", and
  a Cover is never labelled as a redaction.
- The redaction scope sentence ("only this page: not other pages, bookmarks, attachments or
  document properties") goes in Export too. Once there is a Merge in the history it adds "or
  pages added after it".
- The "copies remain" warning comes straight after "Done" and before the download, as now
  (RunPanel's `results`).

## 5. UX and information architecture

### 5.1 Layout

There is one new route, `/workspace`, called "Work on one PDF" in the header and on the home
page.

- **Empty:** the drop sheet takes a PDF, an encrypted PDF (password asked first), several PDFs
  (Merge first) or images (Images to PDF first). Nothing else loads before a file is chosen,
  which keeps Lighthouse measuring a light page (the same constraint as A3).
- **With a file, at 64rem and wider:** three columns.
  - **Left: Tools**, the four `TOOL_GROUPS` as headed lists of buttons. Disabled tools say why
    ("Signed: undo the signature to change the document").
  - **Centre: the page view**, with Edit's stage when Edit is open, or Organize's grid when
    Organize is open.
  - **Right: the active panel** (its options and Apply), and under it **Changes** (the history)
    and **Export**.

  Panels are sheets in the page, never modals (DESIGN.md "No modals for tasks"). Each tool's
  chunk is lazy-loaded as it is now (`routes.tsx`).
- **At 320 to 375 px:** one column, in this order:
  1. the file line (name, size, Change);
  2. the page view;
  3. "Tools", a disclosure;
  4. the open panel, inline;
  5. Changes, collapsible;
  6. Export.

  A sticky Export bar at the bottom must not hide focused elements (WCAG 2.4.11). This needs
  `scroll-padding-bottom` and an e2e check at 320 px with no horizontal scroll. Targets stay at
  44 px or more (DESIGN.md) and 24 px or more for text runs (WCAG 2.5.8, as A3 plans).

### 5.2 Changes (the history)

An ordered list (`<ol>`). Each entry shows:

- the step's name and a summary ("Watermark 'DRAFT', all pages", "Pages 3 to 5 deleted, page 1
  turned");
- the check stamp from that step ("Checked: the removed text is gone from page 2");
- the size after the step.

The original is item 0, "Opened report.pdf, 12 pages". Changes to the list are announced through
one polite live region, as RunPanel does.

### 5.3 Undo

- "Undo last change" undoes the top of the list. Clicking an entry offers "Go back to here",
  which removes everything after it, with a confirmation that names the steps.
- "Start over from the original" is always available.
- Redo is offered while the undone snapshot is still in memory.
- Keyboard: inside an open panel, Ctrl/Cmd+Z stays the panel's own undo (Edit's `history.ts`).
  History undo is a button with a visible label and needs no global shortcut, so there is no
  clash and no single-key shortcut (WCAG 2.1.4).

### 5.4 Export and "Done"

- **Apply** in each panel replaces today's per-tool Run. Its result is a stamp in Changes, with
  the tool's `results` (for example Edit's covered-annotations count) shown in the panel until the
  next change. It offers no download.
- **Export** is the single RunPanel. The options are:
  - format: one PDF, several PDFs (Split's modes), or images;
  - compress: off, high, balanced or smallest;
  - password: Protect's fields;
  - file name, defaulting to `<name>-edited.pdf`.

  Export runs the steps in this order: Split or images (if chosen) → R4 checks → Compress →
  Protect. When it is done, RunPanel shows what it shows today: "Done on this device. Nothing was
  uploaded.", then **every check result** (each step's stamps summarised, and the R4 "copies
  remain" warning if there is one), then the download. The order the ADRs require is kept:
  nobody can download without passing the checks.

### 5.5 URLs, SEO and privacy

- **Every tool route stays.** SPEC §3 makes each tool a route "for SEO", and the build is a
  multi-page app with one HTML file per route (`vite.config.ts`, `appType: 'mpa'`). Each tool
  page keeps working on its own for a quick job. After Done it adds "Continue in the workspace"
  (step 6.1). Its drop sheet can also say "or open the workspace".
- **`/workspace` is added** to the sitemap and the home page, `TOOLS` metadata and
  `routes.test.ts`, the Lighthouse list (`scripts/lighthouse.ts`), and the vote endpoint's fixed
  list of tools (threat model: "fixed lists"). Deep links such as `/workspace?tool=watermark`
  open a panel. Files never travel in URLs.
- **The privacy promise is unchanged:** no upload, CSP as it is, the network guard e2e.
  `/privacy` gains one sentence: "The workspace keeps earlier versions of your file in this tab's
  memory so you can undo; they are gone when you close the tab or leave the workspace." The
  threat model gains a row: "Earlier versions in memory hold removed content. They are never
  stored, offered or exported."
- **Navigation between tools is client-side** (`router.tsx` `navigate`, pushState), so the
  handoff in 6.1 can pass a `Blob` in memory without storing anything.

## 6. Migration path

Each step ships on its own. The estimates are for one developer and include tests and review
rounds, based on how this repo's recent PRs went.

1. **"Open the result in another tool" (S, 3 to 5 days).**
   - A module-level `handoff.ts` holds one `{ blob, name }`. Tools that take one PDF (`SingleFile`
     and Edit's open) take it when they mount.
   - RunPanel's `doneActions` gets "Open in…", a menu of the tools that take one PDF.
   - No core change and no storage. It already answers most of the request: the user chains
     tools by hand, and each tool keeps all of its own checks.
   - Risks: a stale handoff, which is cleared when taken and on reset; the leave guard. Removal
     after handoff is fine, because R1 holds trivially (the tool opens the handed-over bytes like
     any file), and R2 is only needed once the workspace hides that the file changed.
2. **Workspace shell, without Edit (M to L, 3 to 5 weeks).**
   - `/workspace` with the layout, the history and its memory budget, and the shared proxy.
   - Panels for Organize, Page numbers, Watermark, Fill form, OCR and Sign, with the Sign lock.
   - Ways in: Unlock, Merge, Images to PDF. Export: format, Compress, Protect.
   - Each tool needs refactoring into `<XPanel>` (options plus Apply) and `<XPage>` (ToolPage plus
     picker plus panel plus RunPanel), so both share one component.
   - Risks: touching every tool page; axe on every panel; 320 px; Lighthouse on an empty
     `/workspace`.
3. **Edit PDF in the workspace, with additions only (M, about 2 weeks).** This needs
   `Edit.tsx` (2,736 lines) split first (`edit-next-evolution.md` A0). Text, images, shapes,
   highlight and cover work; the controls for removal kinds are disabled with "Coming to the
   workspace; use Edit PDF".
4. **Removal in the workspace (L, 3 to 4 weeks, plus an independent review gate).**
   - R1 to R5.
   - A new `checkReaders` op, or one reused from `inspectText`.
   - Export's `checkRemoved` across steps.
   - The copy in 4.6.
   - **A new ADR 0011** and threat-model rows.
   - Like ADR 0009, the words "Redact" and "Remove" should stay out of the workspace until a
     blocker-free review passes. The review should at least try: laundering (Q1 shapes, including
     the gates' other triggers: duplicate object numbers, junk before `%PDF-`); undo and redo
     across a removal; replay; Organize or Merge between two removals; OCR before and after;
     export with Protect; a stale preview or thumbnail after a commit.
5. **Replay undo for large files (M, 1 to 2 weeks, optional).** This needs tests that each op
   gives the same SHA-256 for the same input.

The total is about 10 to 14 weeks to step 4. Step 1 alone delivers most of the value within a
week.

**Main risks:**

- **Memory on phones.** The 200 MB limit and the snapshot budget have to be measured with
  `perf:edit` and on a real phone, not assumed.
- **Refactoring 14 tool pages.** This should be done one tool per PR, each needing a blocker-free
  review.
- **The removal review gate** (step 4) could take several rounds, as ADR 0009 did (four reviews,
  then 1.6.1).
- **Lighthouse performance ≥ 90 on `/workspace`.** The empty state must be no heavier than
  `/edit`.

## 7. Tests the plan relies on (to add with each step)

- **Laundering (R2):** a session opened on each `redact-generations` and `versions` shape keeps
  removal off after Watermark, Organize and Compress.
- **OCR then Redact:** the invisible words under the box are removed, and `checkRemoved` doesn't
  find them on the final file.
- **Q2 as a permanent test:** for each op after a removal, the secret is in neither the raw nor
  the inflated bytes.
- **Export (R4):** a Merge that brings in the removed words gives the "copies remain" warning;
  Protect runs after the checks.
- **Undo across a removal:** the export is the current version; no earlier snapshot can be
  reached by any download.
- **Determinism:** each op run twice on the same bytes gives the same SHA-256 (needed for step 5
  only).
- **Accessibility:** e2e with axe for every panel; 320 px with no horizontal scroll; focus not
  obscured by the sticky Export bar.

## 8. Found on the way (not part of this plan)

- **Watermark on a file pdf-lib reads differently** (Q1) outputs a page that shows only "DRAFT".
  The page's own text vanished from view and stays in the file as an object nothing references.
  The same is likely for every pdf-lib op (Page numbers, Sign, Organize and so on), not just
  Watermark. Today that is silent data loss, and the hidden text stays in the file. A follow-up
  could run the first gate in those ops too, and warn ("This file can be read in more than one
  way; the result may not look like the original") instead of refusing.

## 9. Decisions for the owner

1. Should `/workspace` be added alongside the tool pages (recommended), or should it replace the
   home page's drop zone?
2. Should the workspace have a size limit of 200 MB, with the single tools above it?
3. After Sign, should the document be hard-locked (recommended), or should the workspace only
   warn?
4. Should Compress be an Export option only (recommended), or also a step in the history?
5. Should removal stay out of the workspace until step 4's review passes (recommended), with the
   workspace sending users to Edit PDF for removal until then?
