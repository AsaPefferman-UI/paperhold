# 0009: Redact an area (text-only removal, or the page as a picture)

- Status: accepted. Built on `feat/edit-redact`; the fourth independent review passed (see
  "Review gate"). Not certified redaction
- Date: 2026-12-09

## Context

The threat model listed "Redaction leaving hidden text" as not started. People use Edit PDF's
Cover box as redaction whatever its label says, and a cover only hides: the words stay in the
file. Release 2 of Edit PDF (ADR 0008) can already take text out of a page and verify it, but
only text, and only text it can read. Words can also be under a box as a picture (a scan, a
logo), as outlines (design tools often turn text into paths), inside a form XObject, in a form
field or comment, or in text Edit PDF refuses to touch. A redaction tool that removes the text
and paints black over everything else would leave all of those in the file, under a black box,
which is exactly the failure redaction exists to prevent.

## Decision

A "Redact area" item in Edit PDF. The user draws a box; the editor says what is under it, from
`inspectText`, before anything is saved. Saving takes one of two ways, chosen per page:

**Text only.** Allowed only when everything under the box (padded by one point) is text Edit PDF
can remove. Core decides, not the editor: the edit op's `redact` item reads the page again,
checks its content hash, and refuses with a typed error when any of these touches the box:

- a painted area: a path that is stroked or filled with anything but white, an image XObject, an
  inline image, or a shading (which counts as the whole page). The content reader now records
  these (`Interpretation.paints`, conservative boxes: control points bound curves, strokes are
  widened by half the line width times the miter limit, past 4,000 areas they merge into one);
- a form XObject's box (a form whose box can't be read, or any XObject that is not an image, counts
  as the whole page: it could draw anywhere);
- any annotation, hidden ones and pop-ups included (they hold their own text), or an unreadable
  `/Annots`;
- text that can't be removed, or a page whose content can't be read.

The runs under the box are removed whole, with any run they share replacement text with (a run
that only touches the box goes too: the editor says so), through release 2's `removeRuns`, and
the box is painted black. Before anything else is drawn on the page, core reads it again and
checks no text is left under the box; after saving, `verifyRemovals` proves from the saved file
that the page's original text is exactly what was kept. Text the user places on top of a
redaction (a label) is theirs and is allowed.

**Page as a picture.** For anything else, the user ticks "Turn page N into a picture when saving"
(the editor blocks Save until a box that needs it has it). The editor draws the page with pdf.js
at 200 dpi (less if the page is too large for a canvas), form fields and comments included, on
white, from the page with any text removals already made (so removed text can't come back as
pixels), paints the boxes black rounded outwards to whole pixels, and sends the PNG as a
`redactPage` item. Core does not trust that picture:

- it decodes the PNG itself (8-bit RGB or RGBA, not interlaced, fully opaque, at most 36 million
  pixels; anything else is refused), checks it has the page's shape (2%) and 72 to 400 dpi, and
  refuses it unless every pixel inside every box, rounded inwards, is pure black;
- it embeds exactly the pixels it checked (its own Flate stream, not a re-decode by pdf-lib);
- it keeps the page dictionary, so bookmarks and links to the page stay valid, but deletes every
  key except `/Type`, `/Parent` and `/UserUnit`, then sets `/MediaBox` and `/CropBox` to the
  displayed size, `/Rotate` 0, `/Resources` with only the picture, and `/Contents` drawing it;
- it removes the page's form fields from `/AcroForm` (widgets on the page, and fields left with
  none), drops `/XFA`, and drops the document's structure tree and `/MarkInfo` (the tree
  describes the old content and can quote its text);
- after saving: the page has no other old key; it draws the picture; nothing its content or
  resources reach existed before the picture was made (items drawn on top make new objects);
  the structure tree is gone; none of the page's old annotations is in the file; and
  `verifyRemovals` checks no stream decodes to an old content stream of the page (unless another
  page still draws it), the old content objects are gone, and every object is reachable.
- the editor then opens the result with pdf.js and refuses it if the page has any text left
  (unless the user placed text there), and searches the other pages for the words that were
  under the boxes, as for any removal.

A page turned into a picture can't also carry `removeText` or `redact` items (the op refuses;
the editor folds them into the picture). Up to 20 pages per save.

**Words.** The tool is called "Redact area". Every place it appears says it is not certified
redaction, that it reaches only this page (not other pages, bookmarks, attachments or document
properties), and, before a page is turned into a picture, what that costs: no selectable or
searchable text on the page, its links, comments and fields gone, the document's accessibility
tags gone, a larger file.

## Review gate

The plan made the word "redact" conditional on an independent review. Until it passes, the
branch stays unmerged. The review should at least try: content that paints under a box without
being seen as painting (Type 3 glyph procedures, patterns, soft masks, transparency groups,
optional content, text rendering modes that stroke), annotations reached other ways (the page's
`/Annots` replaced by an indirect array, `/AcroForm` fields with no `/P`, `/Popup` and `/IRT`
links), copies of the page's content reachable from elsewhere (an XObject drawing the old content
stream, `/PieceInfo` on the document, incremental updates), PNGs crafted to pass the pixel check
(colour profiles, gamma chunks, palette images), and a page tree whose inherited attributes
change the displayed size.

### First review (2026-12-09)

An independent agent reviewed this ADR and the code, wrote attacks as tests, and failed it: ten
ways a redaction that core accepted left the secret in the file. All are fixed, and each attack
is now a test (`packages/core/test/redact-review.test.ts`) that expects the secret gone or a
refusal:

- Text-only, wrong geometry. A number pdf.js reads but core didn't (`--300` in `cm`) moved text
  or an image away from where core placed it; a font set through an ExtGState (`/Font`) changed
  the text's size; a big `TJ` offset jumped back past the glyphs; a simple font with no
  `/Widths` was measured with guessed widths; a crop box larger than the media box, or a
  top-down media box, put the box somewhere else. Now: an operator whose operands can't be read
  and an ExtGState with `/Font` (or one that can't be read) make the page unreadable; a run's
  box covers every glyph, wherever spacing moves it; text with guessed widths blocks the
  text-only way on its page; the page shown is the crop box cut to the media box, both put in
  order, as pdf.js does. A form box that overflows counts as the whole page, and a white fill
  counts as paint when a blend mode, soft mask or transfer function is set.
- Picture, old parts kept. Resources inherited from the page tree, or shared with another page,
  kept the old page's images; an outline item's `/SE` kept the structure tree and the text it
  quotes. Now every entry of the old page's resources that no other page names in its content is
  taken out, and the saved file is checked for those objects and for any structure element.
- A second reader for text-only redaction. After saving, the editor reads each page with pdf.js
  and refuses if any text item reaches into a box (the user's own added words excepted). It uses
  pdf.js's geometry, so a placement core gets wrong is caught there even if core's own check
  agrees with itself.

Checked and held: blend modes over a transparent backdrop, shadings, unreadable or unknown
XObjects, inline images, Type 3 fonts, clipping text, vertical text, `/ActualText` spans,
indirect and unreadable `/Annots`, hidden annotations and pop-ups, the PNG decoder's refusals
(palette, 16-bit, interlaced, transparent), colour-profile and gamma chunks (the embedded pixels
are the checked pixels), box clamping and rounding, the page rewrite overriding inherited
`/Rotate` and boxes, the picture path skipping the versions check, mixed edits on one page, and
the editor sending every box. Not tested: odd numbers inside object syntax (a `/Matrix` or
`/MediaBox` with `--5`), stroked text with a very wide line, and glyphs taller than the font's
declared ascent against the 1 pt pad.

### Second review (2026-12-09)

A second independent agent found that the first fixes were too narrow: nine more ways the same
kinds of bug came back (other operators, long tokens, Type 3 fonts, `/TR2`, and the picture
way's pruning keeping what it couldn't judge), a way round the editor's "user's own words"
exception, and a regression (another page's image removed). The fixes now refuse what can't be
read instead of listing known-bad cases:

- Every content operator's operands are checked against what it takes; any mismatch makes the
  page unreadable. A number or name longer than the reader keeps does too, and so does an
  ExtGState name the page's resources don't have.
- Any Type 3 text blocks the text-only way on its page (its glyph procedures may draw anywhere).
  `/TR` or `/TR2` set to anything but `/Identity` makes white fills count as paint.
- The picture way takes out every entry of the old page's resources (all kinds, direct entries
  too) that no other page uses, and keeps what the rest of the file links to outside the pages.
  When it can't tell whether another page uses something (that page's content can't be read, a
  name can't be searched for, a form it draws borrows the page's resources), it refuses.
- The editor's pdf.js check no longer excepts words by matching text: when the user added text
  on a checked page, it reads a second save made without that text.

pdf.js drops text that maps only to blank characters, so its check is blind to it; core's own
checks are what stop such text. Each attack is a test in `redact-review.test.ts`.
`/LW` and `/ML` set through an ExtGState, `/DefaultGray`-style colour spaces, and embedded fonts
whose programs disagree with `/Widths` are still untested.

### Third review (2026-12-09)

A third independent agent found that refusing what core can't read doesn't help where core reads
a file confidently but differently from pdf.js: a stream whose `/Length` runs past a fake
`endstream` (pdf-lib stops at the first one), a page with no `/Type` (pdf.js counts it, pdf-lib
skips it, so a box lands on another page), `sc` with more operands than the colour space takes
(pdf.js uses the first, core the last), and an inline image whose data holds an `EI` pdf.js stops
at. The editor's second reader only read text, so none of these were caught. Fixes:

- Core refuses each case: content whose `/Length` is longer than what pdf-lib read, `sc`/`scn`
  without exactly the colour space's operands, an unfiltered inline image whose data holds an
  `EI` a searching reader would stop at.
- The editor sends the page count and the object numbers of the pages it redacts, as pdf.js
  found them; core refuses to edit if its own reading differs.
- A pixel check by the second reader. The editor saves a copy for this check only, with the same
  removals, the text-only boxes not painted (`unpainted`), and nothing else added on the pages
  checked. pdf.js renders each page; anything it draws inside a box (a little in from the edges)
  was left behind, whichever reader got the page wrong, and the save is refused. This covers the
  class, not just the cases found: what pdf.js shows is what the user saw.
- The picture way decides which names another page uses by reading its content as tokens, so a
  name in a comment or string no longer counts, and names written with `#` escapes match.

Still untested: embedded fonts whose glyph outlines are far from their `/Widths` (both readers
take geometry from `/Widths`, so the pixel check is what would catch it), `/LW` and `/ML` set
through an ExtGState, and other viewers that read files differently from pdf.js (the pixel check
proves only what pdf.js shows).

### Fourth review (2026-12-10): passed

A fourth independent agent found no critical or high problems: every leak it could build that
pdf.js shows or extracts was stopped by the pixel and text checks, and the check copy was found
to match the saved file (same removals, same page, boxes in pdf.js's frame). It found three
smaller issues, all fixed:

- Codes a simple font's `/Widths` doesn't give are 0 wide in pdf.js; core used the standard
  font's widths. Core now uses `/MissingWidth`, or treats the width as unknown, which blocks the
  text-only way on the page; `/W` and `/DW` are read as pdf.js reads them.
- The pixel check missed light grey (threshold 235) and a 2-pixel band inside each box, skipped
  boxes too thin to look inside, and rendered large pages coarsely. It now counts anything but
  near-white (250), looks one pixel in, counts a box too thin to look inside as not clear, and
  refuses text-only redaction on a page it can't render at 2 pixels per point.
- A white shape inside marked content with `/ActualText` (or `/Alt`, `/E`) was not paint, so the
  replacement text stayed. White fills inside such content now count as paint.

The review gate is met. Limits that stay, and that the editor's wording must not hide: only what
pdf.js shows is checked (another viewer reading a damaged file differently could show something
else), other pages, bookmarks, attachments and metadata are not touched, and this is not
certified redaction.

### Picture way and shared resources (2026-12-16, 1.6.1)

Found by the review of the LibreOffice false-refusal fix: in 1.6.0 the picture way kept the old
page's parts whenever another page could *reach* them. LibreOffice Impress and Draw give the page
tree, every page and every transparency group one resources dictionary R, which names every
page's images and groups; page 2's own group has R as its /Resources, so page 1's group (with its
text) and images counted as used and stayed in the file, though pdf.js showed page 1 clean. The
same happened when page 2 named an image only as a marked-content tag (`/Im1 BMC`), or when page
2's annotation appearance used R. The leftover check missed it: it was built from the same
"used" set.

- "Used by another page" now means drawn by it, read from content (`Drawing` in redact.ts): its
  content and annotation appearances, each resource an operator names (`Do`, `Tf`, `gs`, `sh`,
  `scn`/`SCN`, `cs`/`CS`, inline images' colour spaces, `BDC`/`DP` properties), and what forms,
  Type 3 glyphs, tiling patterns and soft-mask groups draw in turn, each with its own resources
  (or the drawing content's, when it has none). A /Resources reached any other way is a holder
  only, not a use of what it names.
- Every entry no other page draws goes from the old page's resources and from every /Resources
  on its page tree nodes (one shadowed by the page's own stays in the file through the node).
  An entry naming one of the old page's objects that nothing draws also goes from the other
  pages' resources (pdf-lib, and so the Watermark tool, copies inherited resources into a page,
  so page 2 named page 1's font).
- Content that can't be read still refuses when it might draw something of the old page.
- After saving, the check is made again from the saved file: what its other pages and the rest
  of the file draw now. Anything the old page's resources reached that is still in the file and
  drawn by nothing (the emptied holders excepted) refuses the save; tested by breaking the
  pruning on purpose.
- Also: a content stream one byte shorter than its /Length was unreadable (pdf-lib drops a last
  byte 0x0D before `endstream` as a line end; LibreOffice writes such streams), so a page sharing
  resources with it was refused. Plain Flate data complete without that byte (its deflate data
  ends in a final block before it, and pdf.js never reads the checksum) is now read; anything
  else stays unreadable.

Sweep: the picture way on page 1 of 50 real files (LibreOffice Writer, Impress, Draw and Calc,
pdfLaTeX, XeLaTeX, LuaLaTeX, Chromium, Word-style, Paperhold's own outputs, 20 of them
watermarked): none refused, page 1 reads empty, every other page's text is unchanged, and no
surviving form draws page 1's text. 1.6.0 refused 10 of them and leaked page 1's text in 2.

#### Second review (2026-12-16): two blockers, fixed

- **Form fields.** The rest of the file (the catalog's entries) was still counted by plain
  reachability, so /AcroForm /Fields → page 2's widget → its appearance → /Resources R → every
  page's images and groups counted as drawn (LibreOffice Impress with a text field per slide:
  slide 1's text survived). Now `Drawing.rest` does not follow annotations (a page's are read
  with the page; one on no page is drawn by nothing), reads any form it reaches as content, and
  treats /DR as a holder pruned like the page's resources: only the fonts the fields' /DA name
  are drawn from it. The check after saving uses the same walk.
- **Colour spaces naming colour spaces.** pdf.js looks up a name inside a colour space array
  (an Indexed base, a Pattern's underlying space, a Separation or DeviceN alternate) in the
  resources' /ColorSpace, and so does an inline image's /CS array; the walker missed those, so
  the pruning deleted entries page 2 needed and page 2 changed. Now every name in a colour
  space, at any depth, that is no family name counts as drawn from /ColorSpace, and so does a
  shading's or a group's named /ColorSpace.
- **Backstop: misses damage, so they must show.** With "used" read from content, a name the
  walker misses no longer leaks: it gets deleted and the other page changes. Core lists the
  other pages that reach a dictionary the pruning changed (`EditResult.shared`); the app draws
  each with pdf.js in the original and the saved file (its operator list, annotation
  appearances included, with pdf.js's load-order ids numbered by first use) and refuses on any
  difference. A page with edits of its own is compared in a copy saved with only the pictures.
  On 51 real files every other page draws identically; a missing image, font (other than
  Helvetica, which pdf.js substitutes), graphics state or colour space shows. Cost, 500 pages
  sharing one dictionary (`shared-heavy` in the perf suite): saving goes from 3.2 to 5.0 s in
  Chromium and from 6.1 to 13.1 s in WebKit. Files whose pages have their own resources list
  no pages and pay nothing.
- Known over-counts, kept on purpose (they keep the old page's parts in the file rather than
  risk another page): a page's private data (/PieceInfo) linking the shared dictionary keeps
  all it names, and a hidden annotation's appearance counts as drawn.

#### Third review (2026-12-16): one blocker and a backstop gap, fixed

- **/DR on a widget or a field.** The form's /DR was a holder, but a /DR on page 2's widget,
  or on its parent field (not an annotation), was followed as an ordinary entry when reading
  the page, so a /DR equal to the shared dictionary counted all of it as drawn, and page 1's
  image and form text stayed. Now a /DR anywhere (the form's, a field's, a widget's) is a holder
  whose fonts the default appearances name are drawn, nothing else.
- **Default appearances everywhere.** A widget on no field list, with /NeedAppearances, draws
  its value with its /DA's font from the form's /DR. `rest()` only met the /DA strings the
  form's fields carry, so that font was pruned, `shared` was empty and page 2 changed with no
  comparison. Now every /DA met (on the page's widgets, inherited from parent fields, or in the
  form) is read against every /DR met, after all pages are read (`Drawing.finish`). A page with
  a widget counts as reaching the form's /DR for `shared`.
- **Only fonts from /DA.** A /DA was read as full content, so `(/F1 0 Tf /Im1 Do)` kept Im1. Only
  `Tf` counts now.
- **The Result view is not the checked file.** It shows core's result before the second
  reader's checks, which run when saving. With a redaction or removed text, it now says that
  saving checks the result again and may still refuse it. Running every check for each preview
  would make each change to a box cost a full save.

## Alternatives rejected

- **Black box plus text removal, always.** Leaves pictures, outlines, form XObjects and fields
  under the box: the failure this tool exists to prevent.
- **Cutting pictures and paths at the box** (clipping images, splitting paths). Exact, but a
  geometry engine for every content type; months of work and a large review surface for a first
  version. The picture way covers it by construction.
- **Rasterising in core.** Core runs in a worker without a PDF renderer; pdf.js already draws the
  page in the browser. Core checks the result instead of trusting it.
- **Whole-document rasterising** (as some tools do). Destroys every page's text for one box.
- **Calling it "certified" or "secure" redaction.** It does not reach metadata, attachments,
  bookmarks or other pages, and has not been through an outside audit.

## Consequences

- The content reader is a little more expensive (painted areas are tracked on every page read).
- `inspectText` returns `drawn` and `annotations` for every page.
- A pictured page loses its text layer and tags; a pictured page's annotations and fields are
  lost, including ones far from the box. This is said before saving.
- Pictures are drawn with pdf.js's preview limits: an embedded image over 64 million pixels is
  skipped in the picture.
