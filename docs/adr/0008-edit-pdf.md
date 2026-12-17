# 0008: Edit PDF (additive first, true text removal next)

- Status: accepted. Release 1 (additive editing) shipped in 1.1.0; release 2 (removing and
  replacing existing text) accepted with the coverage gate marked *partial*, completed
  2026-12-15 (see below)
- Date: 2026-12-04, release 2 section 2026-12-05, coverage gate completed 2026-12-15

## Context

Every paid competitor can edit PDFs and Paperhold could not. Editing *existing* text is hard:
text is glyph-positioned in content streams, often in subset fonts without the glyphs for new
characters, and no open-source in-browser engine does it. Painting a white box over text and
calling that "editing" or "deleting" is dishonest and unsafe: the text stays in the file, so it
can still be copied, searched or extracted. SPEC lists "Edit existing text (limited, Latin
fonts)" as v2 and requires any removal to be verified by re-extracting the result.

## Decision

One tool, `/edit`, shipped in two releases.

**Release 1 (this ADR's first part): additive editing.** A new core op `edit`
(`packages/core/src/ops/edit.ts`) draws a list of items onto existing pages with pdf-lib: text in
the standard 14 fonts (sans, serif, mono; bold, italic; Latin/WinAnsi only, refused with the same
message as Watermark), PNG/JPEG images (validated like Sign, each embedded once), rectangles,
ellipses, lines, highlights (multiply blend) and cover boxes. Positions are fractions of the page
as displayed (crop box, `/Rotate` applied), top-left origin, as in Sign, and are mapped with
`toUserSpace` so items stay upright on rotated pages. Inputs are bounded (`EDIT_LIMITS` in
`limits.ts`: 2,000 items, 50 images, 5,000 characters per text box, font 4–200 pt, line width
≤ 50 pt). The op enters through `loadPdf`, so `preflight` stays in front of pdf-lib, and it is in
the fuzzer's `CASES`.

The editor (`apps/web/src/tools/Edit.tsx`) renders the current page with pdf.js and places every
item as a real, focusable DOM element over it, never a canvas-only drawing, so it works without a
pointer: arrow keys move (Shift for larger steps), Alt+arrows resize, Delete removes, Enter goes
to a settings panel of ordinary fields, and an "Items on this page" list mirrors the page.
Changes are announced in a polite live region; undo/redo keeps 200 steps.

**Cover is labelled as covering, never removing.** The tool's notice, the Cover settings, the
docs and the threat model say the covered content stays in the file. This is not redaction. A
cover is page content, and annotations (form fields, comments, links) draw above page content, so
it does not hide them either; the editor warns when a cover overlaps one (pdf.js annotation
rects) and the op returns the count in `OpOutput.data`. Flattening annotations under a cover is
left for later.

**Release 2: delete and replace existing text, with true removal.**

*Reading text.* A hand-written, bounded content-stream tokenizer and interpreter
(`packages/core/src/content/`) walk each page's decoded content (Flate or unfiltered only; other
filters are refused) and report *chains*: runs of show-text operators (`Tj TJ ' "`) inside one
`BT…ET` with no positioning operator between them. A new op, `inspectText`, returns each chain's
box (visual fractions, as edit items use), size, style, colour, whether it is invisible
(`Tr 3`/`7`), whether it is removable and, if not, why, plus a SHA-256 of the page's decoded
content. Limits: 32 MB decoded per page (capped inflate), 5 million tokens, 1,024 operands,
nesting 64, 20,000 chains per page, 200,000 per file. A chain is removable only if every operator
in it is: Type 3 fonts, vertical writing, CID fonts other than Identity-H, missing fonts,
clipping modes (`Tr ≥ 4`), unreadable matrices, text outside `BT…ET` and pages with an inline
image whose end can't be found are refused with the reason.

*Removing.* `edit` gains a `removeText` item `{ page, hash, runs }`. Removals run before any
drawing (drawing changes the page's content, and so its hash). A stale hash, an unknown id or a
refused chain is a typed `invalid_input`. The chosen chains' byte ranges are cut out of the
decoded content (`'` leaves `T*`, `"` leaves `aw Tw ac Tc T*`, so following lines keep their
position and spacing); every other byte stays identical, so surviving text never moves and
correctness does not depend on font widths. *Departure from the plan:* the result is written as
one new content stream and `/Contents` points at it, instead of overwriting the old object in
place; the old streams are then removed by the reachability sweep unless another page still
uses them. This is simpler and handles shared streams and `/Contents` arrays the same way.
`/Thumb` and `/PieceInfo` are dropped from edited pages. After `doc.flush()`, every object not
reachable from the trailer (`Root`, `Info`, `Encrypt`, `ID`) is deleted, which also drops objects
left from earlier incremental revisions; pdf-lib then writes the whole file again, so no
incremental-update tail survives either. The sweep walks with an explicit stack and a visited
set and throws a typed `too_large` past 5 million steps: never a partial sweep.

*Verifying, twice.* The op reloads its own output and checks, before returning it: (1) on each
edited page the surviving chains have the same operator bytes, glyph counts and matrices, in
order (new text may follow); (2) no stream in the file decodes to an old content stream of an
edited page (each stream's and the joined content's SHA-256), unless an unedited page still
draws it; (3) every object is reachable. Any failure is a typed `internal` error and no file.
Then the editor re-reads the result with pdf.js: every text item that lay inside a removed run's
box must be gone (same string at the same rounded position), and the download is not offered
otherwise. Substring scans for removed words belong in tests only (qpdf, streams uncompressed).

*Replacement text (`/ActualText`, `/Alt`, `/E`).* *Departure from the plan, narrowing it:* marked
content with inline `/ActualText`, `/Alt` or `/E` (expansion text) is removable when all the text inside it is removed
together; the `BDC` (with its property dictionary) and `EMC` are cut too, so no description of
the words is left behind. Chains that share such a span form a *group*, removed as one, and the
editor says so. A span never closed, or a group with any refused member, stays refused. The
`/Properties`-resource form stays refused. Text in marked content whose MCID the structure tree
describes with `/Alt`, `/ActualText` or `/E` (on the element or an ancestor) is refused as
`tagged-alt-text`, since removing it would leave that description in the file. Malformed trees
are read generously: elements are found from `/K` and from the `/ParentTree` (whose arrays map
each page's MCIDs to their elements; ancestors are then followed by `/P`), and any dictionary
with an `/MCID` counts as a marked-content reference. Each pass (down `/K`, the `/ParentTree`,
and the second walk from the elements it names) is capped at 1,000,000 steps and, past it, every
MCID'd text counts as described. An element is queued from the `/ParentTree` once, and walked
again only if the tree shows it is described after `/K` found it undescribed.

*Editor.* An "Existing text" toggle outlines every chain pdf.js also sees there (pdf.js supplies
the label; core decides what is removable). Picking one, on the page or in a "Text on this page"
list, offers Remove, or Replace (removal plus a text item prefilled with the words, size, style
and colour, in the nearest standard font) for level text. Removed text is shown struck through,
never painted over. Invisible text (`Tr 3`, usually an OCR layer) is removable and labelled as a
hidden text layer whose picture stays on the page. A signed PDF gets a notice that any edit
breaks the signature.

*What removal does not reach, said in the tool's notice:* words in pictures (scans), Form
XObjects (embedded graphics; their area is reported and their text is not offered), form fields,
comments and other annotations, bookmarks, attachments, document metadata, and glyph shapes left
in embedded fonts. It is not a certified redaction tool.

*Coverage gate: completed 2026-12-15 (partial until then).* The planned spike measured how much of the text pdf.js extracts falls
in a removable chain (`packages/core/scripts/text-coverage.ts`), and a render-diff acceptance
check (`packages/core/scripts/text-remove-check.ts`) removed up to five random chains per page
(first 10 pages), one per save, and required every changed pixel to lie in the removed chain's
box plus 3 px. Files were kept outside the repo and never uploaded.

| Producer | Files | Text items | Covered (chars) | Not covered | Render diff |
| --- | --- | --- | --- | --- | --- |
| Chromium print (made locally) | 6 | 205 | 98.1–100% per file | SVG text in a Form XObject | 30/30 |
| Word via Acrobat PDFMaker 15 (made locally) | 1 | 641 | 100% | - | 20/20 |
| Microsoft Print to PDF (made locally) | 2 | 182 | 100% | - | 20/20 |
| pdf-lib (made locally), jsPDF image-only | 2 | 12 | 100% | - (the jsPDF file has no text) | 10/10 |
| pdfTeX (arXiv 1706.03762, 1512.03385, 1810.04805) | 3 | 7,615 | 96.3–98.2% | figures drawn as Form XObjects | 149/150 |
| Adobe LiveCycle Designer 6.5 (IRS W-9, W-4, 1040) | 3 | 3,983 | 100% | - | 65/65 |
| Word via Acrobat PDFMaker 17 and 9 (NIST SP 800-63-3, W3C WAI table example) | 2 | 3,085 | 96.4–100% | `tagged-alt-text` (structure-tree `/Alt`) | 55/55 |
| LibreOffice 26.8.3 Writer (plain and tagged PDF/UA), Calc, Impress (made locally) | 4 | 137 | 100% | - | 35/35 |
| XeLaTeX (xdvipdfmx) and LuaLaTeX, MiKTeX 25.12, fontspec OpenType fonts (made locally) | 2 | 176 | 100% | - | 30/30 |
| Adobe InDesign CC 13.1, 15.1, 17.1, 21.2 (IRS Publications 1660, 3498-A, 1546, 5136) | 4 | 2,340 | 99.6–100% | a running header drawn as a Form XObject | 120/120 |
| Adobe Illustrator CS6 and 24.2 (IRS Publications 1 and 4524) | 2 | 351 | 100% | - | 15/15 |
| Paperhold OCR (Tesseract via `addTextLayer`, made locally: the `scanned.pdf` fixture and rasterized Writer and XeLaTeX samples) | 3 | 310 | 100% | - | 35/35 |
| Antenna House XSL Formatter 6.4 and 6.6 (IRS Publications 947 and 3) | 2 | 8,371 | 97.7–98.4% | `tagged-alt-text` (`/Link` elements whose `/Alt` repeats the link text), Form XObjects | 100/100 |

Downloaded samples (public, each under 5 MB): `1706.03762.pdf` (https://arxiv.org/pdf/1706.03762,
2.2 MB), `1512.03385.pdf` (https://arxiv.org/pdf/1512.03385, 0.8 MB), `1810.04805.pdf`
(https://arxiv.org/pdf/1810.04805, 0.8 MB), `fw9.pdf` (https://www.irs.gov/pub/irs-pdf/fw9.pdf,
141 KB), `fw4.pdf` (https://www.irs.gov/pub/irs-pdf/fw4.pdf, 209 KB), `f1040.pdf`
(https://www.irs.gov/pub/irs-pdf/f1040.pdf, 280 KB), `NIST.SP.800-63-3.pdf`
(https://nvlpubs.nist.gov/nistpubs/SpecialPublications/NIST.SP.800-63-3.pdf, 1.6 MB), `table.pdf`
(https://www.w3.org/WAI/WCAG21/working-examples/pdf-table/table.pdf, 67 KB).

Findings acted on: the BERT paper's streams had indirect `/Length` objects, which pdf-lib leaves
behind unreachable when it rewrites lengths as direct numbers, so the op's own check refused
every save (no file was made). The sweep now ignores a stream's `/Length` reference, deleting
those objects; a hand-written regression test covers it. Known limit: the one render-diff miss
was 6.5 pt symbols in a TeX math font whose ink reaches 1–4 px below the font's declared
descent. The changed pixels were the removed glyph's own, just outside its reported box (core
had verified every surviving chain unchanged), so only the on-screen outline is slightly short
for such glyphs.

*Completing the gate (2026-12-15).* The producers still missing were measured the same way.
LibreOffice and TeX samples were made locally from one test document each (headings, bold,
italic, underline and strike-through, letter spacing, superscript, ligatures, accented Latin,
Greek and Cyrillic, a footnote, a link, a table, lists, a text frame or display maths, rotated
text, two or three pages): `soffice --headless --convert-to pdf` for Writer (once with tagged
PDF/UA on), Calc and Impress, and `xelatex` and `lualatex` with `fontspec` (Latin Modern
OpenType, embedded as Identity-H CID fonts). OCR samples are Paperhold's own output: each page
rendered at 144 DPI, read by the same Tesseract build the site uses, and given an invisible text
layer by the `addTextLayer` op. The design-tool samples are public IRS publications: `p1660.pdf`
(https://www.irs.gov/pub/irs-pdf/p1660.pdf, 672 KB), `p3498a.pdf`
(https://www.irs.gov/pub/irs-pdf/p3498a.pdf, 127 KB), `p1546.pdf`
(https://www.irs.gov/pub/irs-pdf/p1546.pdf, 589 KB), `p5136.pdf`
(https://www.irs.gov/pub/irs-pdf/p5136.pdf, 270 KB), `p1.pdf`
(https://www.irs.gov/pub/irs-pdf/p1.pdf, 324 KB) and `p4524.pdf`
(https://www.irs.gov/pub/irs-pdf/p4524.pdf, 216 KB), with Antenna House as a bonus producer:
`p947.pdf` (https://www.irs.gov/pub/irs-pdf/p947.pdf, 1.4 MB) and `p3.pdf`
(https://www.irs.gov/pub/irs-pdf/p3.pdf, 1.5 MB). Producers were read from the Info dictionary
and, where it is missing (`p3498a`) or disagrees (`p4524`, whose Info names InDesign 15.1 and
whose XMP names Illustrator 24.2), from the XMP `CreatorTool`.

`text-remove-check.ts` gained `--all`: on each of the first 10 pages, every removable run
(groups included) is also removed in one save and pdf.js must find no text item left inside any
removed run's box. This matters for OCR output, whose text is invisible, so the render diff
alone can't fail there. Every checked page of every new sample passed (5,793 runs on 67 pages).

Findings: none that needed a fix. The only uncovered text is text the tool already refuses by
design: running headers drawn as Form XObjects, and Antenna House's `/Link` structure elements,
whose `/Alt` repeats the link text (`tagged-alt-text`; checked by reading the structure tree,
not a false match).

Still not measured: OCR from other tools (Acrobat, ABBYY FineReader, OCRmyPDF) and other design
tools (Affinity, QuarkXPress, Canva). They are not expected to differ in kind from the Tesseract
and Adobe PDF Library output above, and are not a gate.

*Independent review fixes (release 2).* An outside review of the first cut found, and these
were fixed with regression tests:

- Marking each show operator against every enclosing /ActualText span's run list was quadratic
  (64 nested spans and a 200,000-operator chain took 124 s). A chain is now marked once per
  change of the marked-content stack, and that work is capped (`CONTENT_LIMITS.markWork`,
  10 million): past it the page is refused as `too-complex`.
- A structure element with /Alt or /ActualText but no /Pg (on itself or a parent) was ignored.
  Its MCIDs now count as described on every page.
- The same word drawn twice a hair apart (fake bold) was a dead end: pdf.js gave both items to
  one run, the other run was never listed, and the save failed the pdf.js check. Runs drawn
  over a listed run are now listed under its label and removed with it (or the run is shown as
  not removable when a copy can't be removed). pdf.js items are given to the smallest run that
  holds them exactly before the slack is used, and judged against all of the page's runs.
- Other copies of removed words (a hidden OCR layer 10 pt lower, another page) were not looked
  for, and the docs said the words were gone. pdf.js now searches every page of the result (up
  to 2,000) for the removed words in text that was there before, and the editor lists the pages
  where they can still be read. Copy says "the selected text" is checked.
- A content stream shared with another page keeps its text there (by design); `inspectText`
  now reports `sharedWith` and the editor says so. A page whose only text is in embedded
  graphics says that, not "if it is a scan".
- The verification and the pdf.js check had no negative tests (a no-op `verifyRemovals` passed
  everything). Each check now has a test feeding it a doctored result, and `existingText.ts` has
  unit tests. The fuzzer gained structured content streams (nested marked content past the
  limits, TJ arrays, inline images with a stray `EI`, deep `q`), and the CI pass runs 150
  iterations instead of 40.

*End-of-release review fixes (release 2).* The end-of-release review (run with an Opus advisor
while Fable credits were unavailable) found, and these were fixed with regression tests:

- A page content stream marked `/Subtype /Image` was skipped by the old-copy check, so a copy
  referenced from `/Info` or an unused XObject survived. Content streams carrying `/Subtype`
  or `/Type /XObject` are now refused; the old-copy check reads every stream (decoding stops at
  the longest old content's length); and the page's old `/Contents` objects must be gone from
  the output unless an unedited page uses them ("also used elsewhere in the file").
- The fuzzer counted a verification refusal as a pass. In removal cases an `internal` error now
  fails the run. That exposed two interpreter bugs, both caught by verification before any file
  was made: text shown after ET without a new BT starts where the last chain ended, and a
  positioning operator whose operands can't be read (`1e5`, a missing operand) moves nothing.
  Chains whose end position flows on in either way are now refused. It also exposed `/Info`
  objects pdf-lib can't parse: the replacement it makes when saving left the old one stranded,
  so metadata is now set before the sweep. Five seeds of 500 iterations ran clean.
- The search for other copies matched whole pdf.js items, so a hidden OCR layer split one word
  per item was missed. It now looks for each removed item's significant words (4+ letters or
  2+ digits, minus a few very common words) among the earlier-drawn text of each page.
- pdf-lib keeps the last definition of an object in byte order; pdf.js follows the
  cross-reference table. `content/versions.ts` reads the table chain (classic tables, and
  cross-reference streams with PNG predictors, which pdf-lib's own reader mis-decodes) and, when
  some object is defined twice and the table points elsewhere, every page is refused as
  `conflicting-versions`. On the downloaded samples (four of which are linearized files with an
  update) it reports no conflict. A real incremental-update test removes text from the update
  and checks neither revision's text is left.
- Copy: the notice says the search covers "the pages' text" and lists hidden application data
  among what removal does not reach. Deferred: a per-run (instead of per-page) shared-content
  warning.

### Release 3 (1.4): the workspace

UI only: no change to the edit op, the removal checks or the limits, and no new dependency.

- **Placing.** A tool chosen with a pointer is armed; a click on the page places the item there
  and a drag draws it. Choosing a tool with the keyboard still puts it in the middle of the page,
  so the keyboard path is unchanged. Text is typed in place, in a field laid over the item with
  the same font, size and baseline; the settings' Text field edits the same text. Boxes have
  eight handles, lines one at each end, text one that changes its size.
- **Result.** A Result view runs the edit op on the current items in the worker and draws that
  page of the output with pdf.js. It is the saved file, not a simulation, so it cannot show
  removed text as hidden when it is gone or gone when it is hidden; the edit view still shows
  a removal struck through, never painted over. Result runs only when asked for and is
  cancelled when the items change. It skips the page app's whole-file search for copies
  (`checkRemoved`), which still runs on Save; core's own check of its output runs as always.
  After a save the saved file is shown; "Edit the saved file" opens it as the new input,
  because removals change the page hashes later removals are checked against.
- **Workspace.** One bar holds the tools, Edit/Result, page controls and zoom, sticky on screens
  with room, with scroll padding so focused items are not hidden under it. Zoom (to 300%)
  redraws the page wider, up to 2,400 CSS pixels; the last 12 drawn pages are kept. Existing
  text gets a pointer target at least 24 px tall.
- **Kept as it was.** The permanent notice, word for word (the threat model's answer to a
  cover box being mistaken for redaction). Changed later: see "Amendment: the notice as a
  summary" below.

### Release 4 (1.5): existing text at scale

No change to the removal mechanism or its checks; core gains `measureText` (a width table for
the standard fonts, generated from pdf-lib's metrics and checked against it in a unit test,
UI-safe so pdf-lib stays out of the page bundle).

- **Reading text per page.** `inspectText` is called for the pages looked at, once Existing text
  is shown, each call a stateless worker op that loads the file again. The file-wide checks (two
  versions of an object, content shared between pages) still run in every call. A stateful
  worker that keeps the parsed file was considered and not taken: the per-page call is already
  fast (0.2 s on a 1,000-page file), and every op stays stateless.
- **Several runs.** A pick of several runs becomes one removal item per page, each run with its
  removal set (groups and copies drawn over it). A run that can't be removed, or that goes with
  one that can't, is left out and counted. "Whole line" takes the runs at the same angle, on the
  same baseline (within a third of the smaller size), no more than two ems apart.
- **Find.** pdf.js reads every page (up to `SEARCH_PAGES`); core is asked about the pages that
  matched, and a match is the whole run that holds the words (the list shows that run's text
  before anything is removed). Nothing is removed until the user chooses "Remove all"; the saved
  file is checked exactly as for any removal.
- **Fit warning.** Replacement text is measured with the standard font's widths (without kerning,
  as the op draws it) against the width of the text it replaces. It only warns; Shrink to fit
  lowers the size, not below the minimum.

### Release 5 (1.6): filling in forms without fields

- **Tick and cross** are a new item kind each (`tick`, `cross`): two round-capped strokes inside
  a box, at fixed fractions of it (`MARK_STROKES` in core's UI-safe limits, shared with the
  editor's preview so both draw the same shape). Vector, so they print sharply and turn with
  the page through the same mapping as every other item.
- **Today's date** is a text item, not a new kind: the date in the browser's language, or
  `yyyy-mm-dd` when that has characters the standard fonts can't show. It is fixed when added;
  nothing in the file updates it.
- **Signature** reuses Sign's maker in a dialog and adds the result as an image item. A
  signature saved in Sign can be used; nothing is saved from Edit. It is a picture, stated as
  not being a certified digital signature, as in Sign.

### Amendment (December 2026): the notice as a summary

The permanent notice had grown to a paragraph that pushed the editor below the fold, so it is
now in three parts, each always reachable without leaving the page:

- **A short line, always visible** under the title: removing text takes it out of the page
  itself, not copies elsewhere in the file, form fields, comments, bookmarks, attachments or
  properties; a cover box only hides what is under it; neither is certified redaction.
- **"What removal does and does not reach"**, a disclosure in the notice (one click open), with
  the full list from the threat model: pictures of text, embedded graphics, form fields,
  comments, bookmarks, attachments, properties, hidden application data and glyphs in
  embedded fonts, and that covered text can still be selected, copied or found.
- **A caveat for each mode in the settings panel while it is in use**: Cover (the cover's
  properties), Redact area (its settings) and Existing text (shown whenever "Existing text" is
  chosen). After a save, the warning that the same words can still be read elsewhere comes
  straight after "Done", before the download, page by page as before.

## Alternatives rejected

- **White box over the old text, new text on top** (what some tools call editing): leaves the
  original in the file; misleading and unsafe.
- **A full PDF editing engine** (e.g. a WASM build of a commercial-grade renderer/editor): large,
  licences outside our allowlist or AGPL-incompatible terms, and far beyond what a first version
  needs.
- **`@pdf-lib/fontkit` and an embedded open font for non-Latin text**: a new dependency and
  about 0.5–1 MB of font; deferred until users ask (Watermark and Page numbers share the limit).
- **Freehand drawing**: no good keyboard equivalent; deferred.
- **Masking replaced text in the edit view** so a replacement reads cleanly before saving: it
  would paint over text that is still in the file, which this ADR rules out. Result shows the
  saved file instead.

## Consequences

- No new dependencies.
- The header and home page gain an "Edit" group.
- A cover box hides on screen and in print only; to take text out of the file, users remove it
  (release 2), with the limits above.
- Saving with a removal costs a second parse of the output in the worker and a pdf.js read of
  the edited pages in the page, plus a pdf.js read of every page (up to 2,000) to look for
  other copies of the removed words.
