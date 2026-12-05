# 0008: Edit PDF (additive first, true text removal next)

- Status: accepted for release 1 (additive editing); release 2 (removing and replacing existing
  text) is proposed, pending the coverage check on real-world PDFs described below
- Date: 2026-12-04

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

**Release 2: delete and replace existing text, with true removal.** Proposed, not built. It
ships only if a first spike shows the approach covers most text in real-world PDFs (Word,
browsers' print to PDF, LibreOffice, LaTeX, design tools, OCR'd scans); otherwise the tool stays
additive. The design:
a hand-written, bounded content-stream tokenizer and interpreter in core; the unit of removal is
a *chain* (a run of show-text operators inside one `BT…ET` with no positioning operator between
them), cut by byte splicing so surviving text never moves and correctness does not depend on font
widths; the rewritten stream replaces the old object in place, `/Thumb` and `/PieceInfo` are
dropped from edited pages and unreachable objects are swept, so no copy of the removed text
survives; the op re-inspects its own output and the page re-extracts it with pdf.js, and the
download is refused unless both agree the text is gone. Text it cannot handle confidently (Form
XObjects, Type 3 fonts, vertical writing, clipping text, `/ActualText`) is listed as "can't edit"
with the reason. Replacement text is redrawn in the nearest standard font. This part gets its
own ADR update when it lands.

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
- A cover box hides on screen and in print only; users who need content gone must wait for
  release 2's text removal, or use a dedicated redaction tool.
