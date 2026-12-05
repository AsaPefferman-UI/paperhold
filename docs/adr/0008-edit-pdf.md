# 0008: Edit PDF (additive first, true text removal next)

- Status: accepted. Release 1 (additive editing) shipped in 1.1.0; release 2 (removing and
  replacing existing text) accepted with the coverage gate marked *partial* (see below)
- Date: 2026-12-04, release 2 section 2026-12-05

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

*Replacement text (`/ActualText`, `/Alt`).* *Departure from the plan, narrowing it:* marked
content with inline `/ActualText` or `/Alt` is removable when all the text inside it is removed
together; the `BDC` (with its property dictionary) and `EMC` are cut too, so no description of
the words is left behind. Chains that share such a span form a *group*, removed as one, and the
editor says so. A span never closed, or a group with any refused member, stays refused. The
`/Properties`-resource form stays refused. Text in marked content whose MCID the structure tree
describes with `/Alt` or `/ActualText` (on the element or an ancestor) is refused as
`tagged-alt-text`, since removing it would leave that description in the file; the tree walk is
capped at 200,000 nodes and, past it, every MCID'd text counts as described.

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

*Coverage gate: partial.* The planned spike measured how much of the text pdf.js extracts falls
in a removable chain (`packages/core/scripts/text-coverage.ts`), on PDFs made locally from
Chromium print (6 files: article, invoice, resume, code, styled, plain), Word via Acrobat
PDFMaker (a government form), Microsoft Print to PDF (plain and rotated), jsPDF (image-only) and
pdf-lib: 1,040 text items, 99.6% of items and 99.8% of characters covered, boxes tight on every
covered item. The gaps were Chromium ligature `/ActualText` spans (now removable as groups) and
SVG text drawn in a Form XObject. A render-diff acceptance check
(`packages/core/scripts/text-remove-check.ts`: remove a random chain, render before and after,
every changed pixel must lie in that chain's box plus 3 px) passed 90 of 90 removals on the same
files. LibreOffice, LaTeX (pdfTeX/XeTeX), InDesign/Illustrator and OCR tools were not measured:
no such files were available without downloading samples, which needs the maintainer's approval.
The gate is therefore partial; those producers should be added before the feature is advertised
as broadly as the additive tools.

## Alternatives rejected

- **White box over the old text, new text on top** (what some tools call editing): leaves the
  original in the file; misleading and unsafe.
- **A full PDF editing engine** (e.g. a WASM build of a commercial-grade renderer/editor): large,
  licences outside our allowlist or AGPL-incompatible terms, and far beyond what a first version
  needs.
- **`@pdf-lib/fontkit` and an embedded open font for non-Latin text**: a new dependency and
  about 0.5–1 MB of font; deferred until users ask (Watermark and Page numbers share the limit).
- **Freehand drawing**: no good keyboard equivalent; deferred.

## Consequences

- No new dependencies.
- The header and home page gain an "Edit" group.
- A cover box hides on screen and in print only; to take text out of the file, users remove it
  (release 2), with the limits above.
- Saving with a removal costs a second parse of the output in the worker and a pdf.js read of
  the edited pages in the page.
