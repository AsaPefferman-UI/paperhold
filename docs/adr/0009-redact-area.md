# 0009: Redact an area (text-only removal, or the page as a picture)

- Status: accepted. Built on `feat/edit-redact`; the fourth independent review passed (see
  "Review gate"). Not certified redaction. Amended 2026-12-15 (amendment 1: annotations under a
  box), which has not had an independent review yet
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
  `/Annots`. Amendment 1 changes this: annotations under the box are now taken out of the file,
  and only one that can't be taken out on its own blocks the text-only way;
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

## Amendment 1 (2026-12-15): annotations under a box

### Context

Annotations (links, form fields, comments, attached files, media) are not page content: viewers
draw them on top, and each one carries what it shows and more (a link's address and actions, a
field's value, a comment's text and replies, an appearance stream that can draw any text). The
text-only way refused any annotation under a box, so one link over a line of text forced the
whole page into a picture, losing its text layer and every other link and field on it. A cover
box hides none of them: it gets a warning and nothing more.

### Decision: redaction boxes

**Text-only way: remove, don't flatten.** Every annotation whose `/Rect` touches a box (padded by
one point, as for content) is taken out of the file whole, whatever it is and whether it is shown
or hidden. Flattening it into the page would put its appearance into page content under the box,
which the text-only way would then have to remove again and can't (an appearance is a form
XObject): that is what the picture way is for. Per subtype:

| Subtype | What happens |
| --- | --- |
| `Link` | Removed, and with it its action, every `/Next` action after it (URI, GoTo, GoToR, Launch, JavaScript, named), its `/AA` actions and its destination, unless something kept also uses that action object (see Limits). |
| Form field widgets | Removed. Which annotations are widgets is read from the field tree, never from `/Subtype` (a widget may say anything there): an annotation whose `/Parent` is not an annotation is a widget of that field, and one with field keys of its own (`/FT`, `/V`, `/DV`, `/Ff`, `/Opt`) is a field itself. Its field is removed from the file wherever it is referenced (`/Fields`, `/CO`, a parent's `/Kids`, an action naming it, anything else; see below), not only when `/Fields` reaches it, so its value goes; `/XFA` and `/NeedsRendering` are dropped, as for a picture (XFA holds every field's data apart from the page). Refused, so the page needs the picture way, when the field keeps a widget outside the box (on this page or another: a second copy, another radio button of the group), when its `/Kids` doesn't list the widget (an empty or wrong `/Kids` can't prove the value shows nowhere else), when the widget is written inside `/Annots` rather than referenced, when an ancestor field holds a value or a default value (`/V` or `/DV`) it inherits, or when its `/Parent` is an annotation that isn't part of the page's thread. |
| Comments (`Text`, `FreeText`, `Line`, `Square`, `Circle`, `Polygon`, `PolyLine`, text markup, `Stamp`, `Caret`, `Ink`, `Redact`) | Removed with their thread on the page: their `/Popup`, and every annotation that replies to one of them (`/IRT`), and replies to those. A comment's `/T` is its author, not a field name. |
| `Popup` | Removed with the annotation whose text it shows, whichever side names the other: the pop-up's `/Parent`, or a comment whose `/Popup` is this pop-up. That annotation's thread goes too: the pop-up's words are its `/Contents`. |
| Everything else (`FileAttachment`, `Sound`, `Movie`, `Screen`, `3D`, `RichMedia`, `Watermark`, `PrinterMark`, `TrapNet`, unknown) | Removed. An attached file or media goes with it unless the document lists it elsewhere (the `/EmbeddedFiles` name tree), which stays out of reach as before. |

Refused (the page needs the picture way): an unreadable `/Annots` or entry; an annotation, or one
of its thread, that another page's `/Annots` also lists, or a `/Annots` array shared with another
page (removing it would change that page); a form that can't be walked.

**Nothing else may keep them.** After taking them off the page, every other reference to a
removed annotation or field is taken out of the file: an array drops the entry, a dictionary the
key, and a structure tree object reference (`OBJR`) to one is dropped with it, so a tagged file
keeps its tree, without the link. A reply on another page stays there but loses its `/IRT`; an
action that names a removed annotation loses that name. The walk is bounded (5 million nodes,
then `too_large`). The sweep before saving then drops the annotations and whatever only they
reached: appearance streams, actions, field values, pop-up text, attached files.

**Checked after saving**: no annotation of the page touches a box; no removed annotation, field
or object reference is in the file; and (as for every removal) every object in the file is
reachable, so nothing only they reached can stay as an orphan. Two more checks don't use the
lists the op made, so a field or thread member it failed to find is still caught: no object
holding a field value (`/V` or `/DV`) is left with nothing on any page showing it, unless it was
already so in the file as opened; and no annotation kept on the page lost a thread link (`/IRT`,
`/Parent`, `/Popup`), which would mean part of its thread was removed and it stayed. The editor's pixel check renders
the page with annotations, so one left under a box would also show there. The op reports what it
removed, by kind (`EditResult.removedAnnotations`), and `inspectText` says for each annotation
what it is and whether a box over it needs the picture way (`kind`, `locked`), so the editor
says before saving what will go.

**Picture way: unchanged, and it is the flattening.** The editor's picture includes annotations
as pdf.js draws them (black under the boxes) and every annotation of the page is dropped and
checked gone (see above).

**Limits, said in the docs.** Annotations are matched by `/Rect`, as pdf.js draws them; some
viewers draw a note icon with NoZoom or NoRotate a little outside it. A removed annotation is
removed whole, also the part outside the box (as for text runs). An object a removed annotation
shares with something kept stays, because the kept one still uses it: an appearance stream another
annotation also draws, or an action object another link also runs, or that the document's
`/Names /JavaScript` tree also lists (the action, its address or its script then stays in the
file). Neither is under the box any more, but its words are still in the file. Replies on other pages, the same words in
other annotations, bookmarks, attachments and metadata are not touched.

### Decision: cover boxes

Unchanged: a cover only hides, and the editor warns when one overlaps an annotation; the warning
now also says the annotation still works and points to Redact area. Removing covered annotations
is not clearly expected: people cover a logo, a stamp or old wording and keep the link, the field
to fill in or the comment beside it, and taking out a working link or a field with its value
without asking can't be undone from the saved file. Rejected: removing only covered links. Fields
and comments would still stay, and it would make Cover a partial redaction tool without
redaction's checks, which blurs the line ADR 0008 draws between hiding and removing.

### Review

This widens what the text-only way accepts, so it needs an independent review before it is
released, as the original gate did.

**First review (2026-12-15): failed.** An independent agent found five ways a text-only save kept
a secret while the op's own check passed, all from deciding too narrowly what goes with a removed
annotation: a widget's field with `/V` and an empty `/Kids` stayed in `/Fields` (the widget
inherited its value); a field referenced from `/CO` or from a kept link's Hide action but not from
`/Fields` was never cut loose; a widget whose `/Subtype` was a string was not treated as one, so
its field stayed; and a pop-up under the box named only by a kept comment's `/Popup` left the
comment, and its text, in place. All are fixed as described above (fields found from the field
tree and removed wherever referenced, `/Kids` that don't list the widget refused, `/Popup` links
followed both ways, `/DV` on ancestors refused), and the two checks that don't use the op's lists
were added. Its attacks, and the ones that held (chained and `/AA` actions, a split radio group,
`/Opt`, array `/XFA`, a pop-up on another page, structure references, odd rects, an incremental
update) and the two shared-action limits, are tests in
`packages/core/test/redact-annotations-review.test.ts`. A second review is required. The attacks (a link's URI and chained actions, a filled field
with its appearance and XFA, a radio group, pop-up threads, appearance streams, a hidden note, an
annotation written inside `/Annots`, an attached file, structure references and a reply on
another page, and every refusal) are tests in `packages/core/test/redact-annotations.test.ts`,
and the fuzzer redacts over random annotations of an annotated file (`auto: 'annots'`).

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
- `inspectText` returns `drawn` and `annotations` (with each one's kind and whether it can be
  removed on its own, amendment 1) for every page.
- A pictured page loses its text layer and tags; a pictured page's annotations and fields are
  lost, including ones far from the box. This is said before saving.
- Pictures are drawn with pdf.js's preview limits: an embedded image over 64 million pixels is
  skipped in the picture.
