# 0009: Redact an area (text-only removal, or the page as a picture)

- Status: accepted. Shipped in Paperhold 1.6.0; the reader-agreement checks and amendment 1
  (annotations under a box) shipped in 1.6.1, and the follow-ups from the seventh review and
  the review of #68 in 1.6.2, each after a blocker-free independent review (see "Review gate"
  and the review sections below). Not certified redaction.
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
  `/Annots`. Amendment 1 changes this: links and standalone comments under the box are now taken
  out of the file, and only other annotations block the text-only way;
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
  text-only way on its page, and so does text in a font that can't be found or read (core
  measures it at 500/1000 and pdf.js draws it in a font of its own, maybe wider; the review of
  #68, B2); the page shown is the crop box cut to the media box, both put in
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

### After release: readers that disagree on an object (1.6.1)

pdf-lib, which core uses, and pdf.js, which the editor shows, can read a different object for
the same number. pdf-lib resolves `N G R` only to `N G obj` and keeps the last definition of a
number in the file. pdf.js follows the cross-reference table. For an object in an object
stream it doesn't compare the generation, and it caches objects by number; for a plain object
reached through a wrong generation it throws. In 1.6.0 a link listed with a wrong generation
stayed under a text-only box with its address, and three files where the table and pdf-lib
disagreed made core redact a copy of the page the user never saw, leaving the secret in the
saved file (e2e tests in the real editor, Chromium and WebKit).

1.6.1 refuses any removal from such a file (`invalid_input`); it does not try to read it the
way pdf.js does. Core compares what pdf-lib parsed with the table before anything changes it
(`readersDisagree`, `content/versions.ts`) and walks every reference the document reaches
(`checkRefs`, `content/refs.ts`); the saved file passes both checks or no file is made. The
"only what pdf.js shows is checked" limit above stands: this makes core and pdf.js agree, not
every viewer. Files from producers with slightly-off or damaged tables are refused for removal
and can be saved again in another app first.

Core can't model every way pdf.js reads a damaged file. A second review found six files that
passed both checks: pdf.js found a table core's reader gave up on, rebuilt a table by scanning
(where plain objects win over packed ones), or counted offsets from a `%PDF-` that came after
junk. So there are two gates:

1. **Core's first gate** (`readersDisagree`) also refuses a file when anything comes before
   `%PDF-`, when the table can't be read or its newest section has no /Root, and when an `obj`
   keyword is not a header the scan counted (split by a comment, a number of six or more
   digits). The code no longer assumes pdf.js rescans an unreadable table.
2. **The removal proof** (`proofDifference`, core `proof.ts`; `proveRemoval`, web
   `lib/proof.ts`). It runs before any download is offered. pdf.js reads the original the
   preview opened and a proof copy: the same removals, boxes unpainted, an edited line removed
   rather than rewritten, nothing added. The two must have the same page count, and every page
   the same size and turn. Each page with removals must also have:
   - the same text items, compared by text, origin and height (to 0.1 pt);
   - the same annotations, apart from those under a redaction box and their pop-ups, which
     amendment 1 removes (`coveredAnnotations`; the render masks where they were);
   - nothing missing except the runs core reports it removed (by run id, at their positions
     from `inspectText`), plus 1.5 pt around them.

   An item that straddles a removed run may lose only characters inside it. Any extra text
   fails, whatever its size or render mode. Those pages are also rendered, and may differ by at
   most 4 pixels (a channel differing by more than 48) outside the removed runs. Core
   publishes the step in `EditResult.proof` for any other caller. The proof checks that
   nothing else changed. That the removed text is gone is the older check's job
   (`checkRemoved`): it reads every page pdf.js shows and searches for copies of the removed
   words.

A third review found a page tree pdf.js and pdf-lib walk differently. pdf.js trusts each
/Pages node's /Count and showed two pages; pdf-lib walked every kid and found a third, which
kept the removed text. Every page the user saw matched, so the proof passed. Two checks close
it:

1. `pageTreeProblem` (in `readersDisagree`) refuses a /Count that differs from the leaves
   under it, a kid that is not an indirect /Page or /Pages (pdf.js takes a dictionary without
   /Kids as a page; pdf-lib skips it), a node reached twice (a cycle or a shared kid), and a
   /Page with /Kids. It also refuses a page with /Annots anywhere up its /Parent chain (the
   review of #57, B1): pdf.js reads /Annots as inheritable (`Page.annotations`, up the /Parent
   chain to an object met before), pdf-lib only from the page, so a link or comment on a
   /Pages node showed in the preview under a text-only box that core judged empty, and stayed
   in the download. Refused whether or not the page has /Annots of its own, so an edit that
   empties the page's own can't uncover the inherited ones.
   The review of #68 found three more in the same class, all on main. (B1) pdf.js merges
   /Resources up the chain key by key (`Dict.merge`, top level); pdf-lib takes the first
   whole. A font only in the parent's /Resources was invisible to core, and painting a box
   made pdf-lib normalise the page (empty /Font, /XObject and /ExtGState in its own
   /Resources), which stopped pdf.js merging: text drawn invisibly in the preview (a Type 3
   font with blank glyphs) showed in the download in pdf.js's fallback font. The proof copy
   was not painted, so not normalised, and passed. Now a page is refused when a /Resources up
   the chain has a top-level key the first one lacks (the same object on page and /Pages, as
   LibreOffice writes, passes); the picture way gives the page an empty entry for every such
   key; and the proof copy gets everything drawing the box does but the box
   (`page.pushOperators()`: the same normalisation and an empty content stream), so the
   editor renders a page with a box even when the box took nothing, instead of comparing it
   operation by operation. Such a page (a box and no removed text) loses what comparing the
   drawing checks (`readDrawing`: font and image digests, optional content shown or hidden,
   pdf.js's transparency flag) and relies on the pixel compare outside the boxes and the text
   and annotation comparison; its crop box, unit and turn are still compared
   (`proofDifference`). Drawing also normalises the /Resources the page inherits, so a page
   with none of its own first gets a copy (`ownResources` in ops/edit.ts): normalising the
   shared dictionary had added keys a sibling with its own /Resources then took from the page
   tree, and the saved file was refused (the second review of #68). (F3) An inheritable entry set to `null` stops pdf.js and not
   pdf-lib, so /Rotate, /CropBox or /MediaBox `null` over an inherited value gave core another
   geometry: refused anywhere on the chain, as is a /MediaBox or /CropBox pdf.js rejects
   (empty or unreadable; it then uses Letter or the media box).
2. For every removal, not only redaction boxes, the editor sends pdf.js's page count and every
   page's object, and core refuses unless they are its own list (`checkPages`). Core requires
   the list on every removing edit, covering every page once.

The fourth review found a stream the two readers end in different places. Its /Length was an
indirect object; pdf.js used it, while pdf-lib 1.17 ignores an indirect /Length and scans for
`endstream`, counting a `%stream` comment as nesting. So pdf-lib kept a hidden line on a page
the user never edited, and its full rewrite showed that line to pdf.js on the download.
Three checks close the class:

1. `lengthProblem` (in `readersDisagree`, on the original and the saved file) refuses a
   reached stream whose /Length, direct or indirect, is not a non-negative integer equal to the
   data pdf-lib read.
2. The proof compares text and annotations on every page.
3. `checkRemoved` searches all of the saved file's text on every page for the removed words,
   not only text pdf.js had read there in the original. Text the user added is left out.

The fifth review (code reading) found that pdf-lib 1.17 decodes object streams without
`/DecodeParms` predictors, while pdf.js reverses PNG and TIFF predictors. `tableObject` decoded
them with pdf-lib's own decoder, so the comparison was pdf-lib against pdf-lib. A file was
built where pdf.js reads an ExtGState as `<</ca 0>>` and pdf-lib as `<</ca 1 /Z 0>>`. Removing
a line on page 1 passed every gate, and the download showed a black box on page 2. The
every-page proof can't see it, because graphics on unedited pages aren't compared. Now:

- `decodeMismatch` (`content/page.ts`) names a stream pdf.js may decode differently from
  pdf-lib and core: one with `/F` or `/DP` (pdf.js reads them before `/Filter` and
  `/DecodeParms`), or a `/Predictor` other than 1 in its parameters, as a dictionary or an
  array. `readersDisagree` refuses when an object's object stream has one. Core's own decoder
  (content streams, font maps) refuses the same streams; before, it missed array parameters,
  `/F` and `/DP`.
- Core's xref-stream reader refuses `/F`, `/DP`, parameters it can't resolve, and colours or
  bit depths its predictor code doesn't handle. A one-entry parameter array beside a
  one-entry filter array is read.
- pdf-lib copies every other stream (pictures, fonts, forms) as stored, so its parameters
  reach the download unchanged. A filter name pdf-lib doesn't know (such as `/Fl`) leaves it
  without the objects, which is already refused.

The sixth review found two tokens pdf-lib reads differently from pdf.js and writes back in
its own spelling: a name with a lowercase `#6a` escape (pdf-lib 1.17 decodes only uppercase,
and writes `/G#236a`), and `[truefalse]` (pdf-lib matches keywords without a delimiter). On a
page nobody edited, an ExtGState turned black, a form vanished and an image mask inverted;
every gate passed. Reviews 5 and 6 both leaked through the same residual: graphics on
unedited pages. So the class is closed in the proof, not token by token:

1. `syntaxProblem` (in `readersDisagree`) reads each reached object's source as pdf.js's
   lexer does and refuses those two shapes. It is the cheap first gate.
2. The proof compares what every page without removals draws: `readDrawing` (core
   `proof.ts`) turns pdf.js's operator list into one string per operation, with every font,
   image, mask and pattern replaced by a SHA-256 digest of its content (ids name the document
   and count in load order, so they can't be compared). Any reader mismatch that changes what
   a page draws changes that list, without modelling tokens. Pages with removals keep the
   render comparison. Images must arrive as bytes, so the proof opens both files with
   `isOffscreenCanvasSupported: false`.

A long decimal such as `0.30000000000000000000000001` is refused by (2): pdf-lib writes it
back as `0.3`, and pdf.js's own number parsing is one rounding step away. Up to 15
significant digits both read the same value.

The seventh review found the gap in both: `[8 0 R0]` is `[8 0 R, 0]` to pdf-lib (it takes
`R` without a delimiter) and `8`, `0` and an unknown word `R0` to pdf.js, and pdf-lib writes
`[8 0 R 0]`. In a catalog's `/OCProperties /D /OFF`, that switched off an optional content
group only in the download: a box on a page nobody edited vanished. The page's operator list
was the same, because pdf.js decides optional content visibility when it renders, from the
catalog, not in the list. Both halves are closed:

1. **Lexical.** `syntaxProblem` no longer lists shapes. It reads each reached object's
   source with a mirror of pdf.js 6.5's lexer and parser (`content/pdfjs-syntax.ts`, kept
   line by line close to `pdf.worker.mjs` so a review can diff it), parses the same source
   with pdf-lib, serializes what pdf-lib read as `save` would, reads that with the mirror too,
   and refuses unless the two readings are the same (numbers within 1e-12 relative, since the
   two readers round decimals differently; a stream's dictionary without /Length, which
   `lengthProblem` checks). A token pdf-lib reads in a way that changes what pdf.js reads
   after the rewrite is refused whatever its shape. That covers every object pdf-lib
   re-serializes; streams' data, which pdf-lib copies, are covered by `lengthProblem`,
   `decodeMismatch` and the proof. A bare `stream` inside a dictionary, and a nested
   dictionary that pdf.js's parser ends early before `stream`, are read as pdf.js reads them.
2. **What a render reads besides the operator list.** From pdf.js 6.5's render path
   (`PDFPageProxy.render`, `CanvasGraphics`), and how each is covered:

   | Input | Covered by |
   | --- | --- |
   | Operator list (`AnnotationMode.ENABLE`): content, annotation appearances, Hidden and NoView flags (applied in the worker), form appearances pdf.js generates for `/NeedAppearances` from `/V`, `/DA`, `/DR` | `readDrawing` |
   | Fonts, images, masks, patterns, Type 3 glyphs, sent outside the list | `readDrawing`, by digest |
   | Optional content config: `/OCProperties /D` (`/BaseState`, `/ON`, `/OFF`), each group's `/Usage /View /ViewState`, membership dictionaries (`/P`, `/VE`), for page content and annotations with `/OC` | `readDrawing`: each `OC` marker reads `oc:shown` or `oc:hidden` from `getOptionalContentConfig({ intent: 'display' })`, the object the canvas asks |
   | Viewport: crop box, `/UserUnit`, `/Rotate` | `readDrawing`'s first entry; size and turn also in `proofDifference` |
   | `transparency`, sent with StartRenderPage (`hasBlendModes`: the ExtGStates and forms the page's resources reach, its content streams' own /Resources merged in, name a blend mode, used or not, skipping any pdf.js can't fetch, and skipping any an earlier page's check cached as having none: not a property of the page alone, review 9). When set, pdf.js draws on a transparent canvas and composites it on white, so a blend mode drawn anywhere, a Type 3 glyph's own resources included, blends differently | `readDrawing`'s second entry: pdf.js's own flag, read by wrapping `PDFPageProxy._startRenderPage` (not public API; a page whose flag doesn't arrive is refused). Review 7 left it uncompared, reasoning that a blend mode that matters is in the list; review 8 showed an unused ExtGState flips the flag |
   | The rest of StartRenderPage (`pageProxyId`, `cacheKey`) and the operator list chunks' `separateAnnots` | Internal ids; `separateAnnots` matters only with an `annotationCanvasMap` or the HTML form layer, which the preview doesn't use |
   | pdf.js's renderer worker (`RenderFrame`, `InitializeGraphics`, `ExecuteOperatorList`), where the browser has one | Executes the same inputs elsewhere: the list, the flag, the optional content config and the objects above |
   | Standard font and CMap data (`FetchBinaryData`), annotation storage | The app's own files, the same for both; the proof's documents are fresh, so their annotation storage is empty |
   | Annotation fields the HTML layer uses (form values, links) | `proofDifference` compares annotations on every page; the preview doesn't use the HTML form layer |
   | Render options (scale, background, page colours) | The app's, the same for both files |

   Pages with removals are rendered, so all of these reach the pixel comparison there.

The eighth review found four ways for pdf.js and pdf-lib to read a resource differently, each
used to flip `transparency` through an ExtGState page 2 lists and never uses, while the
operator list stayed the same (a Type 3 glyph filled white with blend mode Difference: black on
the white page, white on the transparent one):

1. pdf.js parses object stream member *i* only up to member *i + 1*'s offset
   (`fetchCompressed`); pdf-lib reads on. `/Normal1` was `/Normal` to pdf.js.
2. Offsets out of order make pdf.js throw for every member of the stream, and `hasBlendModes`
   skips what it can't fetch; pdf-lib reads them.
3. The last member of an object stream with no filter runs, in pdf.js, to the end of the file
   (`makeSubStream` with no length): `/Normal` + `endstream` was one name.
4. The gate read a classic trailer's `/Prev`, `/Root` and `/XRefStm` with regular
   expressions, so `/Note (/Prev N)` counted.

Fixed in the gate: object stream members are read as pdf.js bounds them, and `syntaxProblem`
compares pdf.js's reading of those bytes (for the last member of an unfiltered stream, the file
to its end) with pdf.js's reading of pdf-lib's rewrite; offsets that don't increase, and an
object listed twice in one stream, are refused; object headers (an `obj.5` or `obj5` word is
refused), classic tables with their trailers, and cross-reference stream dictionaries are read
with the mirror (`pdfjsHeader`, `pdfjsXrefTable`, `pdfjsObjStmHeader`), and a /Prev,
/XRefStm, /W, /Index, /Length or decode parameter that pdf.js would resolve as a reference is
refused. And in the proof, independently: pdf.js's own `transparency` flag is compared on every
page without removals, so each of the four is also refused by the proof alone.

Text and annotations are compared on every page, and drawings on every page without
removals. Cost of the proof (`perf:edit`, 2 runs): 500 pages 1.6–1.8 s in Chromium and
5.7 s in WebKit; 1,000 pages 3.3–4.1 s and 10.5–10.8 s; the 200 MB file of 183 scanned pages
2.2 s and 32.5 s. WebKit has no `ImageDecoder`, so pdf.js decodes every JPEG in JavaScript,
twice per page. The renderer's peak on the 200 MB file in Chromium is 2,126–2,157 MB. Pages
are read 8 at a time, which bounds decoded images in memory. Progress is shown.

The ninth review found that pdf.js 6.5's `hasBlendModes` keeps one cache for the whole
document (`nonBlendModesSet`): a page whose check finds no blend mode caches every object it
walked as having none, and later pages skip those objects whatever role they play there. An
ExtGState R with `/BM /Normal` that also carries an `/ExtGState` naming `/Difference` is cached
from page 1's list; page 2 draws a form whose /Resources is R, and its flag is on when read
alone, off after page 1. The proof read page 2 fresh in both files, so an edit that stopped page
1 reaching R (a picture page, or a removal when R sat in page 1's content stream's own
/Resources, which pdf.js merges and core drops) flipped page 2 for any viewer showing page 1
first: a 22,500 px black square. Gate holes the proof caught: a hybrid file's `/XRefStm` was
read before `/Prev` (pdf.js appends it), an object stream with generation 1 (pdf.js fetches
generation 0), and `/First` plus the first offset below 0.

Fixed: the first gate (`orderProblem`) refuses the shapes that make a per-document cache in
pdf.js 6.5 depend on page order, and the proof reads every page's operator list, edited pages
included, in order 1 to N in both documents (`inOrder`), so the transparency flags are
computed as in a viewer opened at page 1, and compares flags and readings in that order. Only
the flag is ordered: fonts, colour spaces and images of up to 8 pages load at once, so for the
other caches the proof's order is a race; those are covered by the gate alone (review 10). A
viewer opened at another page is covered by the gate, not the proof. The caches, from pdf.js
6.5's worker (review 10 completed the list):

| Cache (per document) | Order-dependent when | Covered by |
| --- | --- | --- |
| `nonBlendModesSet` (`hasBlendModes`) | an object is walked in two roles: an ExtGState (only its /BM read) and a resources dictionary (its /ExtGState and /XObject read) | `orderProblem` refuses an object that is both; the proof's in-order flags |
| Content stream /Resources (`#getMergedResources`) | always: pdf.js merges them into the page's, core and pdf-lib ignore them, core's rewrite drops them | `orderProblem` refuses any page content stream with /Resources (none in the corpus) |
| `fontAliases` on a /FontDescriptor, keyed by `preEvaluateFont`'s hash (leaves out /BaseFont and /Subtype) | two different fonts share a descriptor and a FirstChar-LastChar, and their /Encoding hashes alike (pdf.js hashes a name's text, a reference's `toString()`, a dictionary's values: `/WinAnsiEncoding` and `<< /BaseEncoding /WinAnsiEncoding >>` match) | `orderProblem` refuses two fonts sharing a descriptor and a range, whatever their /Encoding (review 11), and takes as a font whatever a font position names, /Type unread: a /Font map, an ExtGState's `/Font [ref size]`, a Type 0's /DescendantFonts as an array or not. Fonts whose range differs pass (pdfLaTeX and Chromium write them) |
| `systemFontCache`, keyed by the name pdf.js settles on (subset prefix stripped) | two different fonts reach it under one name: the first to guess a fallback appends it to the cached CSS. pdf.js's class comes from the widths (all equal: monospace, whatever /Flags says), the flags and the name, and its name is /FontName or /BaseFont by rules of its own (review 11) | `orderProblem` refuses two different fonts that may reach it under one name, the class not modelled: no font file or an empty one, not one of pdf.js's standard names (`PDFJS_STANDARD_FONT_NAMES`, checked against the worker), /FontName and /BaseFont both counted. Standard fonts repeated across dictionaries and embedded fonts of one name pass |
| `fontCache` by reference | not order-dependent: one object, one font | — |
| Type 3 glyphs (`loadType3Data`, built once and kept in `fontCache`) | without /Resources: a glyph names a resource (the loading page's are used). With them: the glyphs are built with the first loader's circular-reference set (a form drawn by a glyph is skipped when the font was first met inside it) and `ignoreErrors: false` for the fonts they load (a broken one becomes an ErrorFont for the document; review 11) | `orderProblem` reads each glyph with the content tokenizer and refuses a resource named without /Resources, and with them a `Tf`, or a `Do`, `gs`, `scn`/`SCN` or `sh` whose object reaches a font. Images, paths, colours and fontless forms pass (pdfTeX's bitmap fonts, Chromium's colour emoji) |
| `globalColorSpaceCache` by reference, nested spaces included (`#subParse`: an Indexed or Pattern base, a Separation or DeviceN alternate, an ICC /Alternate) | a reference anywhere inside a colour space leads to a name the page's resources resolve (`/A [/Indexed 30 0 R …]` with object 30 `/CSX`, review 10) | `orderProblem` walks every colour space (resource maps, images' /ColorSpace, shadings' /ColorSpace, groups' /CS) and refuses one whose reference leads to a non-device name |
| `globalImageCache` by reference, and its `#decodeFailedSet` | an image's colour space depends on resources; otherwise an image decodes (or fails to) the same on any page | `orderProblem` refuses an image whose own /ColorSpace is a named (non-device) space |
| Per-page image caches (`LocalImageCache`, `_regionalImageCache` on each page's evaluator), inline images | not document-wide | — |
| `pageKidsCountCache`, `pageIndexCache` (page tree walks) | a tree that lists a node twice or miscounts | `pageTreeProblem` refuses such trees; `checkPages` compares pdf.js's page list |
| `standardFontDataCache`, `builtInCMapCache`, by name | not order-dependent: the app's own font and CMap files | — |

Cost of reading every page in order (`perf:edit`, 2 runs of 3, proof / save): Chromium is
unchanged (500 pages 1.4–1.5 / 3.0 s, 1,000 pages 2.7 / 5.4 s, 200 MB 2.0–2.1 / 5.0–5.1 s,
renderer peak 2,087–2,107 MB). WebKit is slower on many small pages, where each page now
waits for the page before it to get its flag from the worker: 500 pages 8.2 s / 12.2–12.4 s
(was 5.7–5.9 / 9.6–10.1 s), 1,000 pages 16.0 s / 23.1–23.9 s (was 10.5–11.0 / 18.2–18.7 s);
the 200 MB file is unchanged (30.6–31.3 / 34.3–35.0 s). Only asking for the operator list is
ordered; the lists, text and digests still load 8 pages at a time.

The tenth review swept 105 real files (LibreOffice, the TeX engines, Chromium, Word, Google
Docs, Illustrator, FOP, Ghostscript and Paperhold's own outputs): `orderProblem` refused none.
It found four shapes it missed, each through the picture way on page 2 and a viewer that shows
page 1 after it: fonts aliased through an ExtGState's `/Font` or a Type 0 whose
/DescendantFonts is not an array (B1); a colour space nested in a direct array whose reference
leads to `/CSX` (B2); two non-embedded `/Foo` fonts, one serif (B3, `systemFontCache`); and a
content stream with /Resources that the walk met first as a form. Fixed in `orderProblem`: fonts
are gathered from every dictionary the walk reaches, colour spaces are walked at any depth, the
system-font rule is added, and each page's /Contents is checked directly. The reviewer proposed
refusing any two fonts sharing a descriptor; the sweep found pdfLaTeX and Chromium files that do
so with different character ranges (never aliased), so the key keeps the range and encoding.
Also: the proof refused a removal under Paperhold's diagonal watermark ("text … changed where a
run was removed"). The watermark's box crossed the removed title's and its middle lay inside
it, so it was taken as what was left of the title. A piece of a split item must now keep its
matrix and baseline.

The eleventh review found the same family again, through the font caches: /Encoding spellings
pdf.js hashes alike but the gate keyed apart, fonts whose /Type is not /Font, the system-font
class (pdf.js derives it from the widths as well as the flags, and keys by a name of its own
choosing), and Type 3 fonts with /Resources (circular references and `ignoreErrors` follow the
first loader). The gate is now stricter rather than closer: the encoding is out of the alias
key, any two fonts that may share a system-font name are refused, and a Type 3 glyph may not
reach a font. The review 11 sweep (43 real files and Paperhold outputs) refuses none. The
review also found the watermark fix refusing Paperhold's own OCR text: each OCR word has its own
horizontal scale, and pdf.js gives a joined line the first word's. A piece of a split item now
keeps the item's direction and vertical size, not its horizontal scale.

The twelfth review found three more ways around the font caches: pdf.js's alias hash
(MurmurHash3_64) can be steered with a 4-byte /ToUnicode block, so fonts with different ranges
on one descriptor alias; a font file pdf.js can't parse falls back to a system font like a
missing one; and a Type 3 glyph drawing a form with no /Resources draws it with the caller's
resources, which the walk didn't follow. Modelling pdf.js more closely was dropped. For the
picture way, strict rules now hold between each pictured page and the rest of the document
(every other page, and whatever else the catalog reaches, such as the form fields' /DR), in
`pictureProblem`:

1. no font the pictured page reaches shares a /FontDescriptor with a different font the rest
   reaches, whatever the ranges;
2. none shares a name (/FontName or /BaseFont, the subset prefix stripped) with one, unless the
   name is one of the standard 14 and neither has any font file;
3. no Type 3 font the pictured page reaches has a glyph that loads a font, names a resource the
   font lacks, or draws something that reaches a font or a form without /Resources.

The same font object on both sides passes. The removal gate (`orderProblem`) keeps its rules;
for B2 only, a font file now counts as embedded only when it starts as a font program pdf.js
recognises (`fontFileKind`, after `getFontFileType`). That is a header check and no more: a
file that starts right and then fails to parse falls back to a system font, so rule 2 reads no
font file at all.

The thirteenth review found two more ways in, both through the picture way: font names written
as strings (pdf.js turns a string /FontName or /BaseFont into a name, and the rules read only
names), and a widget on the pictured page with no appearance stream, which pdf.js draws from
its /DA with a font from its field's /DR (inherited through /Parent) or the form's /DR, fonts
the page's walk never reached. Both rules now read a string name as a name, and a page with a
widget counts the form's /DR and its fields' /DR fonts as its own.

The fourteenth review found two more:

- **Where a stream's data starts.** pdf-lib 1.17 starts it after `stream` and SP CR LF, CR LF,
  CR or LF if there, else right after the keyword; pdf.js (`Lexer.skipToNextLine`) after the
  next line end, wherever it is. After `stream(`, each read a different zlib stream, and with
  /Length equal to pdf-lib's length the gate passed: removing a line made the saved page draw
  what only core had read. This was older than 1.6.1's other checks. `syntaxProblem` now
  refuses any stream the two start at different bytes (`pdfLibStreamData`,
  `content/pdfjs-syntax.ts`).
- **String font names.** pdf.js keeps a string's bytes one per character, so `(Foo\240)` is
  "Foo" once its name normalizing strips U+00A0; core had decoded it as PDFDocEncoding
  ("Foo€"). Both rules now read string names byte for byte, and compare every key pdf.js may
  cache a name under (subset prefix stripped or not).

The test helper's proof model now renders pages with removals as the editor's proof does, so a
core test can't pass where the app would refuse.

The fifteenth review found the stream checks ran only on objects reached by reference. An object
stream is reached through the table, and its container was read as pdf-lib reads it: with the
same `stream(` trick on a Flate object stream, a page's /Contents was one object to core and
another to pdf.js. Now every stream either reader parses goes through one check,
`streamProblem` (`content/versions.ts`): every object header in the file, object streams and
cross-reference streams included, reached or not. The two readers must start its data at the
same byte, take the same length (an indirect /Length's object is compared too), find
`endstream` right after it, and, for an object stream, decode it alike (`decodeMismatch` now
also refuses one filter with an array of /DecodeParms, several filters with one dictionary, and
an /EarlyChange other than 0 or 1). It also found hex-string font names read unlike pdf.js:
pdf.js's lexer skips white space and other non-hex characters in `<...>` and pads an odd last
digit, so `<46 6F 6F>` is Foo; `fontName` now reads them with the mirror of that lexer
(`pdfjsHexString`).

The sixteenth review found two ways past those checks:

- **A header the scan missed.** `definitions` wanted white space before `obj`; pdf-lib and pdf.js
  both read `10 0obj`, so an object stream with such a header escaped `streamProblem`. The
  scan now takes `obj` right after the generation, and `streamProblem` also runs on every
  object the cross-reference tables name (in-use entries, object streams' holders, the
  cross-reference streams themselves), so what is checked no longer hinges on one scan.
- **Decoding past a predictor.** Type 3 glyphs and font files were decoded with pdf-lib's
  decoder, which applies no predictor: a /Predictor 10 glyph's row bytes split `Tf` for pdf-lib
  while pdf.js read `/F 500 Tf`, hiding a font load from the Type 3 rules. Every decode core
  does of file data now goes through `decodeStream` (page content, font maps, programs) or
  `decodeChecked` (`content/page.ts`: `decodeMismatch` first, else nothing), so a stream pdf.js
  may decode differently counts as unreadable: a glyph is refused, a font file counts as not
  embedded.

The seventeenth review found core reading Flate data pdf.js doesn't: `inflateCapped` fell back
to raw deflate when the zlib header was invalid, where pdf.js's FlateStream throws on a bad
method, FCHECK or FDICT and reads the stream as empty. A page whose content held raw deflate
was blank in the preview and editable text to core; any edit rewrote it as proper zlib, so the
download showed what the preview never did. This was live in 1.6.0. `inflateCapped` now
inflates only what FlateStream accepts (a valid header; a missing or wrong checksum is still
read, as pdf.js never reads it), so such a page is unreadable and nothing on it can be removed,
and a cross-reference stream without a valid header makes the table unreadable (refused;
pdf.js would rebuild its table instead).

The eighteenth review found the decoder itself was the last place core read file data with a
different implementation than pdf.js: a stored block whose NLEN doesn't match its LEN stops
pdf.js's FlateStream (it catches its own FormatError and keeps what it has), while fflate
ignores NLEN and reads on, so a red bar in a final stored block was invisible in the preview
and in the download after removing a line. Rather than patch fflate's differences one at a
time, core's Flate decoder is now pdf.js 6.5.438's FlateStream, ported (`content/flate.ts`,
Apache-2.0, its header kept), with every error pdf.js would swallow turned into a refusal: a
bad stored length or block header, a bad code, an unknown block type, input running out, and
three cases where pdf.js reads on without an error into bytes the data doesn't define (a stored
block cut short, distance codes 30 and 31, a distance before the start). One quirk of pdf.js's
own makes it read a stream two ways: after a Huffman block it may hold whole input bytes in its
bit buffer and drop them before a stored block's length, where zlib (which pdf.js uses for
content streams of 1 KB or more, through DecompressionStream) reads them as the length; core
refuses a stored block in that state. Every Flate decode of file data uses it: page content,
fonts and CMaps (`decodeStream`), cross-reference streams (`readStream`), and object streams,
glyphs and font files (`decodeChecked`, which until now used pdf-lib's port of an older
FlateStream). The cross-reference stream reader also follows pdf.js's predictor reading: /BPC
before /BitsPerComponent, and predictors above 15 refused. fflate stays for data that isn't
from the file being edited (the user's PNGs and ICC profiles, the editor's picture) and for
Compress. A differential test decodes 400 random and mutated deflate streams with both
decoders, pdf.js's through a real document (`getAttachmentContent`), and requires core to
return exactly pdf.js's bytes or refuse, and to refuse whenever pdf.js stops early; a test pins
the pdf.js version the port came from.

**The cost is plain: picturing is refused on many ordinary files.** In the reviewer's sweep of
106 real files, 18 are refused: Chromium and Google Docs 7, TeX 4, Paperhold's merged outputs
6, Word 2016 1, Microsoft Print to PDF 1. These producers share one font descriptor across
fonts on different pages, or merge copies of one font under one name. In my sweep (78 files:
the samples, the watermarked copies and the fixtures), every multi-page Chromium, pdfLaTeX,
LuaLaTeX and XeLaTeX file is refused on every page. Refusing is safe: those files keep the
text-only way, and the picture way for them is left for a later release.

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

## Amendment 1 (2026-12-15): annotations under a box

### Context

Annotations (links, form fields, comments, attached files, media) are not page content: viewers
draw them on top, and each one carries what it shows and more (a link's address and actions, a
field's value, a comment's text and replies, an appearance stream that can draw any text). The
text-only way refused any annotation under a box, so one link over a line of text forced the
whole page into a picture, losing its text layer and every other link and field on it. A cover
box hides none of them: it gets a warning and nothing more.

### Decision: redaction boxes

**Text-only way: links and standalone comments only.** This was narrowed after the second review
(see Review). The first version took every kind of annotation, with its pop-up, replies and form
field. Two reviews found edge cases in the field tree and in threads, each fixed in turn, so the
text-only way now takes only what stands alone. Everything else under a box needs the picture way,
which takes every annotation of the page (see below).

An annotation whose `/Rect` touches a box (padded by one point, as for content) is taken out of
the file whole, shown or hidden, referenced or written inside `/Annots`, when all of these hold:

- its `/Subtype` is the name `Link`, or a comment: `Text`, `FreeText`, `Line`, `Square`,
  `Circle`, `Polygon`, `PolyLine`, text markup, `Stamp`, `Caret`, `Ink` or `Redact`. Pop-ups,
  widgets, attachments, media, other kinds and a `/Subtype` that isn't a name are refused;
- it has no form field key (`/FT`, `/V`, `/DV`, `/Ff`, `/Opt`, `/Kids`, `/MK`, `/RV`, `/TU`,
  `/TM`, `/MaxLen`, `/Lock`, `/SV`). A comment's `/T` is its author, not a field name;
- it has no `/Parent`, `/Popup` or `/IRT`, and nothing anywhere in the file names it by one of
  those keys. So it is not a pop-up, has none, is not a reply and has none, wherever the other
  side is listed or not;
- no other page lists it in its `/Annots`, and no other page shares the page's `/Annots` array.

**Both readers must agree on every object (PR #61, the 1.6.1 stopgap).** pdf-lib resolves
`N G R` only to `N G obj`, and keeps the last definition of each number in the file. pdf.js
follows the cross-reference table. For an object in an object stream it doesn't compare the
generation, and it caches by number. For a plain object reached through a wrong generation it
throws. So a reference with the wrong generation could be nothing to the op and a real
annotation or page to the viewer (third review), and the table could point at a different copy
of a number than the one pdf-lib kept (the review of #61). Any removal from such a file is
refused (see "After release: readers that disagree on an object" above); nothing is
rewritten. As a second line, `pageAnnotations` treats an `/Annots` entry with a wrong
generation as unreadable, so the editor asks for the picture way before core refuses.

Flattening it into the page would put its appearance into page content under the box. The
text-only way would then have to remove it again, and can't, because an appearance is a form
XObject. That is what the picture way is for. A refused annotation makes the box's settings say
the page needs the picture way, and the op refuses the text-only save. `inspectText` gives each
annotation its `kind` and whether it is `locked`, so the editor says before saving what will go.

| What is under the box | Text-only way |
| --- | --- |
| `Link` | Removed, with what only it reaches: its action, the `/Next` chain, `/AA` actions, its destination and its appearance. |
| A standalone comment | Removed, with its `/Contents`, `/RC`, `/T`, `/DS`, appearance and anything else only it reaches. |
| A form field or widget, however its `/Subtype` is written | Refused: picture way. |
| A pop-up, a comment with a pop-up or replies, a reply | Refused: picture way. |
| An attachment, media, `Watermark`, `PrinterMark`, `TrapNet`, an unknown kind | Refused: picture way. |
| Anything also on another page, or unreadable | Refused: picture way. |

**Nothing else may keep it.** After it is taken off the page, every other reference to it is
taken out of the file: an array drops the entry, a dictionary the key, and a structure tree
object reference (`OBJR`) to it is dropped. A structure element that tags it also loses its
descriptions (`/Alt`, `/ActualText`, `/E`, `/T`), which for a link are often the address. The
op finds these elements before it changes anything, by two routes: an `OBJR` naming the
annotation in the element's `/K` (direct, or an indirect array), and the annotation's
`/StructParent` key in the `/ParentTree`. Each such element loses all four keys, even if it also
describes other content (malformed tagging can do that; an element given only by an ancestor or
by `/P` is not reached). The tree stays, without them. A destination or an action that names it (Hide,
Rendition) loses that name. The walk is bounded (5 million nodes, then `too_large`). The sweep
before saving then drops the annotation and whatever only it reached.

**Checked after saving.** Three checks use the op's own lists: no annotation of the page touches
a box; none of the removed annotations or object references is in the file; and, as for every
removal, every object in the file is reachable. A fourth, the value check, catches copies of a
removed annotation's values made by value, not leaks by reference. Before saving, the op records
every string and stream reachable from the removed annotations, plus the descriptions it took
from structure elements. It then leaves out every value still reachable from the trailer once
the annotations are cut loose (the keep-set), and scans every object of the saved file for the
rest. A string matches another string with the same text in any encoding (literal, hex,
UTF-16); a stream matches a stream with the same raw or decoded bytes. What it can't catch:

- a leak by reference. If the op wrongly kept a removed annotation, or anything that leads to
  it, its values are in the keep-set and are left out of the scan. This is why the other checks
  exist;
- partial copies. It compares whole values only, so the same words as a name, inside a longer
  string, split across strings, or in a content stream are not found.

Two more checks catch the two kinds of bug the reviews found: no object holding a form field value (`/V` or `/DV`,
indirect or written inside another object) is left with nothing on any page showing it, unless
it was already so; and no annotation kept on the page lost a `/IRT`, `/Parent` or `/Popup`
link. The editor's pixel check renders the page with annotations, so one left under a box would
show there too. The op reports what it removed, by kind (`EditResult.removedAnnotations`).

**Picture way: unchanged, and it is the flattening.** The editor's picture includes annotations
as pdf.js draws them (black under the boxes). Every annotation of the page, every form field
whose widgets were all on it, `/XFA` and the structure tree are dropped and checked gone (see
above).

**Limits, said in the docs.**

- Annotations are matched where pdf.js shows them (`shownRect`, fifth and sixth reviews),
  which is their `/Rect` unless they have no appearance stream:
  - a Text note is a 22 pt icon hanging from the `/Rect`'s top-left corner, whatever the
    `/Rect`'s size (Acrobat draws it the same way), so it is matched by that icon;
  - a Highlight, Underline, Squiggly or StrikeOut is drawn at its `/QuadPoints`, which pdf.js
    does not check against the `/Rect`, so it is matched by the quads' box (a Squiggly's wave
    reaches a third of each quad's height below and above its bottom edge). Quads that can't be
    read make the page unreadable;
  - a Line, Polygon, PolyLine or Ink comment is drawn from its own points, clipped to its
    `/Rect`, unless the points padded by two border widths miss the `/Rect`; then pdf.js draws
    them in that padded box, and it is matched by that box. A Line's box grows by a border
    width. The border width is pdf.js's (`/BS /W`, else `/Border`).

  Some viewers draw a note icon with NoRotate turned on a rotated page, a little outside it.
- A link LibreOffice writes with an underline draws that underline in the page content, as a
  path, not in the link. A box over the link meets a drawing, so it needs the picture way.
- A removed annotation goes whole, also the part outside the box (as for text runs).
- Most sticky notes and highlights made in Acrobat carry a `/Popup`, so they take the picture
  way. The text-only way mostly helps with links and with comments made by tools that don't add
  pop-ups. The editor's notes say so.
- Something kept that shares an object with a removed annotation keeps that object, because the
  kept one still uses it. For example, an appearance stream another annotation also draws, or an
  action object that another link also runs, that the page's `/AA` runs, that the document's
  `/OpenAction` runs, or that the document's `/Names /JavaScript` tree lists. Or a comment appearance whose sub-resources (a nested form,
  an image, a font) are also in the page's `/Resources`, or another page's. That value is no
  longer under the box, but it is still in the file. The value check leaves such values out on
  purpose.
- The same for a bookmark: an outline item whose `/A` is the link's own action dictionary keeps
  it, with the address.
- A link that goes to a named destination (`/Dest` as a name or string) loses the link, but the
  name and its destination stay in the catalog's `/Names /Dests` tree (or `/Dests`), which other
  links and bookmarks may use.
- The same words in other annotations, other pages, bookmarks, attachments and metadata are not
  touched.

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

**First review (2026-12-15): failed.** At the time the text-only way took form fields and
threads. An independent agent found five ways a save kept a secret while the op's own checks
passed:

- a widget's field with `/V` and an empty `/Kids` stayed in `/Fields`, and the widget inherited
  the value;
- a field referenced from `/CO`, or from a kept link's Hide action, but not from `/Fields`, was
  never cut loose (two cases);
- a widget whose `/Subtype` was a string was not treated as one, so its field stayed;
- a pop-up under the box, named only by a kept comment's `/Popup`, left the comment and its text.

They were fixed case by case, and two checks that don't use the op's lists were added.

**Second review (2026-12-15): failed.** It found four more leaks and an overclaim, with every
check passing:

- `/Opt` inherited from a kept ancestor field;
- a merged field and widget written inside `/Annots`, which left `/XFA` holding its value;
- a pop-up whose parent comment no page listed, but which a reply on another page kept;
- a tagged link whose structure element kept its `/Alt`;
- the overclaim: a second widget of the field, on another page, outside `/Kids`.

It noted that two rounds had found field and thread edge cases, and advised narrowing the scope
rather than patching each one. Done:

- the text-only way now takes only links and standalone comments (see Decision); everything
  that is a field, part of the field tree, a thread or another kind needs the picture way;
- a tagged link's structure element loses its descriptions;
- the value check described above was added.

The second review's leaks are now refusals, and its tagged link passes.

**Third review (2026-12-15): failed.** It found one break in two forms, and overclaims:

- an `/Annots` entry `N 3 R` naming object `N 0`. pdf-lib resolved nothing, so the op planned
  nothing; pdf.js showed the link. A structure tree `OBJR` named it exactly, so the sweep kept
  it, and the value check left its address out as "still held by the rest of the file". The
  link survived under the box. With an uncompressed input, the saved file's object stream made
  it resolvable to pdf.js;
- the value check was described as finding "a copy anywhere, under any object number or
  encoding". It depends on the keep-set and compares whole values only;
- "taken out whole … written inside `/Annots`" held only for exact references;
- a comment appearance sharing sub-resources with the page was missing from the limits.

Fixes: both readers must agree on every object (see Decision, and PR #61). The value check is
described as what it is, and the limits name the shared appearance and Acrobat's pop-ups. The
reviewer asked for the same mismatch to be looked for everywhere else redaction follows a
reference. That search found leaks in the released editor (1.6.0), confirmed by e2e tests on
main:

- a link listed with a wrong generation stayed under a text-only box, with its address;
- after #61's own review: a stale twin in an object stream, an object both packed and plain, and
  a table entry inside another stream's data each made core redact a different copy of the page
  than the one shown, and the saved file showed the secret.

A page tree naming a page with a wrong generation was refused by the editor's page-number check.
They are fixed apart from this amendment, in PR #61, which this one builds on.

**Fourth review (2026-12-15): failed.** One break: a structure element whose `/K` was an
indirect array with a lower object number kept its `/Alt` and `/ActualText`. The op's single
walk cut the `OBJR` out of the array before it reached the element, which then looked
untagged, and the value check had never recorded those values. Now the tagging elements are
found before anything changes. The reviewer also noted that a link tagged only through
`/StructParent` and the `/ParentTree` kept its element's `/Alt`; that route is now cut too.
Overclaims fixed: the changelog now names what can stay (a shared action, a named destination)
and what the value check skips. The limits add bookmarks sharing the link's action and named
destinations. The editor now pads a box by one point of the real page, as core does, instead
of a fixed share of the page.

All four reviews' attacks are tests, in `packages/core/test/redact-annotations-review.test.ts`,
`redact-annotations-review2.test.ts`, `redact-annotations-review3.test.ts` and
`redact-annotations-review4.test.ts`. That includes the
ones that held, the documented shared-object limits and the value check's blind spots. Where the
narrowing turned an expected removal into a refusal, the test says so. The amendment's own
attacks and refusals are in `redact-annotations.test.ts`, including doctored files the value
check must catch. The reference cases are in `redact-generations.test.ts`. The fuzzer redacts
over random annotations of an annotated file (`auto: 'annots'`).

**Fifth review.** One blocker, also on main: pdf.js reads `/Annots` as inheritable, so a link
or comment on a `/Pages` node was on the page to pdf.js and not to core. The first gate now
refuses such files (#68, before this amendment), and an emptied `/Annots` stays as an empty
array, so taking off a page's last annotation can never let it inherit any. Where an
annotation is shown is now pdf.js's (`shownRect`, in the limits above): a Text note with no
appearance stream was matched by its `/Rect`, so a note whose icon sat over the box stayed with
its text, and one whose large `/Rect` touched the box was taken off and the proof refused; an
Ink comment drawn across the box from its points, its `/Rect` elsewhere, stayed. The proof's
pixel step had two holes. It masked every annotation a box met, padded 1.5 pt where core pads
1 pt, so a kept annotation near a box was masked; and a removed annotation's mask could cover
the whole page (a full-page Square comment), so a change anywhere on it went unseen. Now the
proof pads as core does (`PROOF.annotationPadPt`, kept equal to `REDACT_PAD` by a test), masks
only the annotations pdf.js no longer reads (`goneAnnotations`), and when any are gone renders
the page a second time without annotations, masking only the removed runs (`renderChecks`).
The core test helper's proof model now renders every page with removals or covered annotations
the same way; it had rendered only pages with removed runs. The attacks are in
`redact-annotations-review5.test.ts` and `redact-annotations-review5b.test.ts` (the reviewer's,
with real MiKTeX hyperref and LibreOffice files when `R57_DIR` is set).

**Sixth review.** Two blockers. Text markup with no appearance stream (Highlight, Underline,
Squiggly, StrikeOut) is drawn at its `/QuadPoints`, so one drawn over the box with its `/Rect`
elsewhere stayed with its text, and the converse was a false refusal; it is now matched by its
quads (the limits above). And a removed link that was also an optional content group (in
`/OCProperties`, off), named as a kept comment's `/OC`: the sweep cut the kept comment's `/OC`,
so the comment showed, and the proof passed (`getAnnotations` lists no optional content, render
1 masked the link's box and render 2 draws no annotations). Now an annotation whose `/Type` is
not `/Annot`, or that something names from a place the sweep isn't meant to cut (anything but
a page's `/Annots`, a structure `/K` or `/Obj`, a form's `/Fields` or `/CO`, an action's
`/Annotation`, `/AN` or `/T`; `expectedRef`), is locked; and render 1 masks a removed
annotation's box less where a kept annotation draws (`subtractBox`). The nit: a no-appearance
Ink, Line or polygon comment whose padded points meet its `/Rect` is clipped to it by pdf.js,
and is now matched by its `/Rect` alone, not padded past it. The attacks are in
`redact-annotations-review6.test.ts`. The seventh review (2026-12-16) found no blocker, and
amendment 1 shipped in 1.6.1. It found one false refusal (a kept annotation's box unmasks a
removed one's pixels even where the kept one draws nothing, such as a link with no appearance)
and nits; the false refusal (for annotations with no appearance stream) and the nits below
were fixed in 1.6.2; one narrower case remains, below.

**Seventh review** (blocker-free; fixed in 1.6.2). The places a reference may be were
matched by key name anywhere, so a resource named `/T` (an ExtGState that was the link)
counted as a Hide action's target and the sweep cut it (the proof caught it). `expectedRef`
now checks the container's role: /Annots of a page, /K of a structure element, /Obj of an
object reference, /Fields and /CO of the document's form, /Annotation of a Movie action, /AN
of a Rendition action, /T of a Hide action; an indirect array counts where it is named. A
SubmitForm or ResetForm action's /Fields no longer counts: cutting the link left `/Fields []`,
which a viewer may read as every field. A /Dests entry named `T` is now stray too. And
`subtractBox` cut out every kept annotation, so a removed highlight with a link further along
the line was a false refusal; now only kept annotations that draw on the canvas are cut out
(with an appearance stream, or of a kind pdf.js draws without one; a link, pop-up or note
with no appearance stream draws nothing). A kept annotation whose appearance stream draws
nothing still counts as drawing (a false refusal, not a leak). The attacks are in
`redact-annotations-review7.test.ts`.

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
