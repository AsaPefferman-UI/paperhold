# Changelog

All notable changes to this project are documented here. The format is based on
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project adheres to
[Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## [1.8.3] - 2026-12-30

### Fixed

- **Images to PDF** and **Workspace**: AVIF photos are converted, in browsers that can show AVIF.
  They were offered before but always ended in an error. In a browser that can't show them, the
  error now says so.
- **Images to PDF** and **Workspace**: when the part that reads HEIC photos can't be loaded, for
  example just after an update, the error says that and what to do. It used to call the photo
  damaged.
- **Make searchable** (also in **Workspace**) and **PDF to images**: **Cancel** works at once. It
  waited for the page being drawn, and sometimes that never finished.
- **Edit PDF** (also in **Workspace**): **Cancel** can't get stuck in the same way while a file with
  something redacted or removed is being saved.

## [1.8.2] - 2026-12-29

### Fixed

- A task you stopped, with **Cancel** or by choosing another file, no longer shows an error if it
  fails after that.
- **Edit PDF**: the offer to restore kept edits now says that restoring takes away the saved file's
  Download link.
- **Workspace**: the notice about files left out counts them right when more are added while a PDF
  is still opening, and shortens long file names so they leave room for the document.
- **Images to PDF**, **Edit PDF** and **Sign**: some damaged PNGs kept the task busy instead of
  giving an error. They are now refused, or used without the damaged part if the picture itself is
  complete. A PNG that holds more image data than its picture needs is now refused as damaged, and
  of an animated PNG the still picture is used.

### Security

- **HEIC photos**: the decoder (libheif) is updated from 1.23.5 to 1.23.7. Among other security
  problems this fixes ways a crafted photo could keep it busy for a very long time.

## [1.8.1] - 2026-12-25

### Fixed

- **Offline copies**: in browsers built on WebKit, Safari's engine, a file cut off by a dropped
  connection could be kept as if it were complete, and the page or tool that needs it stayed
  broken. After a first visit cut off that way, pages could also be missing offline. Files are now
  checked before they are kept, and incomplete tool files kept earlier are replaced.

## [1.8.0] - 2026-12-25

### Changed

- **Header**: now **Open a PDF** (the workspace), **All tools** (one menu of every tool, in groups)
  and **Is it private?** (the privacy page), in full on phones too. It replaces the Workspace, Edit,
  Arrange, Convert and Sign & secure tabs.
- **Tool groups**, in the header and on the home page: Edit and sign, Pages, Convert and compress,
  and Password.
- **Workspace**: while a file is open the header shows only the logo and the theme button, and
  leaving the page asks first even when nothing was changed.
- **Open in another tool** offers the workspace first.
- **Workspace tools** are in three groups: Edit and sign, Pages, and Export. Some have clearer
  names there: Add PDFs (was Merge), Make searchable (OCR), Page numbers (Numbers), Add password
  (Protect), Split into files (Split) and Save as images (Images).
- **Workspace**: a tool that can't be used until something is applied or undone looks closed before
  you choose it. On phones and in short windows the list of tools closes once one is open;
  **Change tool** brings it back.

### Fixed

- **Updates**: pressing **Reload for update** in one tab could break Paperhold in another open tab:
  a tool not used yet there failed to open, and its own **Reload for update** did nothing. Other
  tabs now keep working on the version they have, and their button reloads them.
  While updating from 1.7.1, the button in those other tabs still does nothing: reload the page
  there instead.
- **Updates**: pressing **Reload for update** with unsaved changes and then choosing to stay could
  break the page: opening a tool not used yet replaced the open PDF, changes included, with an
  error.

## [1.7.1] - 2026-12-24

### Changed

- **Home page**: the workspace's drop target replaces the "Add your PDF" and "Choose a tool"
  buttons and the "Check it yourself" link. Drop or choose one or more PDFs, or images, and they
  open in the workspace. "all on your own device." links to the privacy page.

### Fixed

- **Edit PDF**: kept edits restored after or during a save could be deleted and lost.
  **Restore edits** now brings them back as unsaved changes, and they stay kept until saved.
- **Workspace**: when files chosen or dropped together don't all open, a notice above the open
  document says so. An image dropped with a PDF was left out without a word.
- **Update banner**: a new version that was already waiting when a page loaded was not offered in
  Chrome and other Chromium browsers, so an old version could stay in use.
- **Update banner**: in browsers built on WebKit, Safari's engine, a first visit could be told that
  a new version was ready when there was none.
- **Workspace**: a banner that appeared while a PDF was open pushed Download partly out of view.
- **Workspace**: notices and the line about files staying on your device were missing some of their
  styles until Edit was opened.

### Security

- **Organize, Split and the workspace**: pictures and graphics from a page you took out no longer
  stay in the file because the drawing instructions of a page you keep are over 32 MB unpacked.
  A file with more than 2 GB of them past that size is refused. When the instructions can't be
  read at all, such graphics can still stay if the two pages share one list of them.
  Files made earlier from such pages, with 1.7.0 too, may still hold them: before sharing one,
  make it again from the original.

## [1.7.0] - 2026-12-22

### Added

- **Workspace** (`/workspace`): open one PDF and use several tools on it without opening it
  again. The pages stay on the left; the tools, the chosen tool's settings and Download are on
  the right. Edit, Organize, Page numbers, Watermark, OCR, Fill form, Sign and Compress change
  the open PDF in place, with undo and redo, and Protect adds a password to the download. Edit
  adds text, images, shapes, marks and covers to any page, and removes, redacts or edits
  existing text with the same checks as the Edit PDF page, run on the version shown. Whether
  text can be removed at all is decided when a file is opened, and adding a PDF that can be read
  in more than one way turns removal off. Before any download after a removal, the file is
  checked again and searched for the removed words, and the pages where any are found are named
  before it is saved (the first 2,000 pages are searched). Form fields are filled in on the page
  itself, and a signature is dragged to its place on any page. Signing is the last change: undo
  it to change the document again. Merge adds the pages of other PDFs, and Images to PDF adds
  pictures as pages, before the first page or after the last. A protected PDF asks for its
  password when opened, and the unlocked copy is what you work on (Protect adds a password back
  at download). Several PDFs dropped at once open as one, and images open as a new PDF. Split
  and PDF to images make files from the PDF as it is now and leave it open. Earlier versions
  stay in this tab's memory only. **Add your PDF** on the home page opens it here, and the
  header has a Workspace tab.
- **Open in another tool**: when a tool's result is one PDF, it can be opened straight in another
  tool that takes one PDF, which then runs all of its own checks on it. The file stays in this
  tab's memory and is never stored, and can still be downloaded from the tool that opened it; a
  password-protected result isn't offered.

### Changed

- **Privacy page:** "Things we cannot see" now says exactly what Keep my edits stores in this
  browser: the boxes, shapes and highlights you draw, the words you mark for removal and the
  original words of any line you change with Edit text, besides the text and images you add, with
  a fingerprint (SHA-256) of the file and its page count. After 7 days kept edits are no longer
  offered and are deleted the next time a file opens in Edit PDF. Saving doesn't delete earlier
  edits still offered back until you restore or discard them. It also says that Edit in
  the workspace never keeps edits, and that the browser remembers which tools you have rated.
  The hint under Edit PDF's Keep my edits box says the same about the words and the 7 days.
- **Organize** keeps the rest of the document: form fields and their values, bookmarks,
  attachments, page labels, layers and properties (title, author). Before, only the pages were
  kept, without saying so. A page used twice shows the same form fields twice. Taking a page out
  takes its fields, comments and bookmarks with it, and the document's accessibility tags.
  Merge and Images to PDF in the workspace keep all of this for the open PDF too; from added PDFs
  only the pages are kept.
- The header's **Edit** tab goes straight to Edit PDF instead of opening a menu with one item.

### Security

- **Organize and Split** could leave a page you took out inside the saved file, unseen, when a
  page that was kept linked to it, shared a form with it, or shared one list of pictures with
  it. The page, its comments and the form fields shown only on it are now left out of the file.
  Not searched: words from it that the rest of the document repeats, such as in attachments,
  scripts, properties, layer names or a bookmark that has others under it. Fonts are kept whole.
  If the drawing instructions of a page you keep can't be read, or are very large (over 32 MB
  unpacked), pictures and graphics from the removed page, with any text in them, can stay in the
  file when the two pages share one list of them. Files made before with these tools may still
  hold such pages: before sharing one, make it again from the original.
- A crafted PDF can no longer freeze the tab by declaring a huge cross-reference stream. The
  check before opening now reads a NUL byte as a space, and the PDF library Paperhold uses is
  patched to read only what it needs from such a stream and to stop when its data runs out.

## [1.6.2] - 2026-12-17

### Security

- Edit PDF: **Redact area** checks more strictly what else in the file names a link or comment
  it takes off. A name that only looked like an expected one (a picture setting called `T`, an
  entry in the list of named places) now stops the removal. So does a form's send button that
  lists the link: taking it out would leave the button sending every field.

### Fixed

- Edit PDF: **Redact area** no longer refuses to save when a highlight or comment under the box
  has a link further along it.
- Edit PDF: **Redact area** no longer refuses to save a page that shares its fonts with the rest
  of the document while another page has its own.
- Edit PDF: after saving, the warning that the removed words can still be read on other pages
  no longer breaks into narrow columns around its page links.
- On narrow phones the fourth tool tab in the header ("Sign & secure") was cut off at the
  screen edge. It now shows as "Sign" there, its full name is still read out, and the tabs
  sit closer together so all four fit down to 320px wide.

### Changed

- Edit PDF: after saving, what the checks of the saved file found now comes straight after
  "Done", before the download button. The warning that the same words can still be read
  elsewhere comes first, styled as a warning, and the feedback buttons come last.
- Edit PDF: the tools are in three groups (add, fill in, hide or remove) with an icon each, and
  fit one row on a laptop, so the bar that stays at the top while scrolling is about a third
  shorter. Rectangle, Ellipse, Line, Highlight, Tick and Cross show only their icon; their
  names are unchanged for screen readers and show as a tooltip. On narrow screens each group
  has its own row, with a line between them.
- Every tool now says "Done" to screen readers through one live region that is always on the
  page, so it is read out reliably; the Edit PDF warning about copies left elsewhere is a
  separate alert.
- Edit PDF: the warning at the top is short: removing text takes it out of the page itself, not
  copies elsewhere in the file, form fields, comments, bookmarks, attachments or properties; a
  cover only hides what is under it; neither is certified redaction. The full list of what
  removal does and does not reach is one click away under it, and choosing "Existing text"
  shows what removal does not reach in the settings beside the page.
- Edit PDF: when the settings beside the page are taller than the screen, a fade at their
  bottom edge shows there is more to scroll; a control reached with the keyboard is scrolled
  clear of it.
- Buttons without a colour of their own (the Edit PDF tools, Find, Remove, Restore edits) use
  the folder's colours instead of the browser's grey, also in dark mode, and disabled buttons
  such as Undo with nothing to undo now look disabled (no fill and a dashed edge). A button
  that becomes usable changes colour at once instead of fading, so its text never passes
  through too little contrast.
- Merge PDFs and Images to PDF: when one file stops the run, its row is marked with the reason,
  and the message says what to do next (remove or replace it); if two files share that name,
  neither is marked. Other errors also say what to try next, such as another copy of a damaged
  file.
- Organize pages: bigger thumbnails, and Delete sits apart in each page's corner, away from
  move and rotate. On phones the move and rotate buttons go two by two, each full size. Page
  number tabs take the file's colour.
- The footer no longer repeats the privacy promise already shown under every tool's name; it
  links to how to check it. The feedback box says "we", like the rest of the site.

## [1.6.1] - 2026-12-16

### Security

- Edit PDF: **Redact area** could miss text drawn in a font the file doesn't include. The
  preview draws such text in a font of its own, wider than Edit PDF's estimate, so a box over
  its end removed nothing. A box near such text now needs the page turned into a picture.
- Edit PDF: the check of a **Redact area** save now reads a copy with every change the saved
  file gets except the black boxes themselves, so a change made only while painting the boxes
  can't slip past it.
- Edit PDF: **Redact area** and text removal could leave the secret in the saved file when
  the file's parts can be read two ways. Edit PDF read one version of a page or link and the
  preview showed another, so the box removed the wrong one. Examples: a page or link listed
  under the wrong generation number (`5 3 R` for object `5 0`); an object written twice, once
  packed in an object stream and once plainly; a cross-reference entry that points into
  another object's data; a damaged table the preview rebuilds its own way. Edit PDF now
  refuses to remove anything (redaction, either way, and text removal or editing) when one of
  these is true:
  - something comes before the `%PDF-` header;
  - the cross-reference table can't be read, or its newest section names no catalog;
  - an object number is written more than once, in any generation (this includes a freed
    number reused by a later update);
  - an object header can be read more than one way (split by a comment, or a number too long);
  - the table points somewhere other than the object Edit PDF read;
  - the page tree could list different pages to different readers (a page count that doesn't
    match the pages under it, a page without its type, or the same page listed twice);
  - a page takes links or comments from the page tree above it (`/Annots` on a `/Pages`
    node): the preview shows them on the page and Edit PDF didn't see them, so a text-only
    Redact box over one kept the link or comment, address and text included, in the download;
  - a page takes fonts, pictures or other resources from the page tree above it that its own
    list lacks (the preview adds them to the page's; Edit PDF didn't). Text drawn invisibly in
    the preview could appear in the download, because drawing the black box gave the page its
    own empty font list and the preview stopped borrowing the invisible font;
  - a page or the page tree above it sets its size, crop, turn, resources or annotations to
    `null` (the preview stops there and Edit PDF read on), or gives an empty or unreadable page
    size or crop (the preview replaces it), so Edit PDF placed the box somewhere else;
  - a stream's stated length is missing, or differs from the data Edit PDF read (the two can
    then end the stream in different places);
  - a stream's data doesn't start on the line after the word `stream` (a space before the line
    end, or no line end): the preview starts the data on the next line, Edit PDF's PDF library
    right after the word, so the two could read different content. Every stream in the file is
    checked this way, and for its length, including the compressed groups of objects and the
    cross-reference streams;
  - a Type 3 font's glyph is stored with decoding settings the preview applies and Edit PDF's
    PDF library doesn't (a predictor), so the two would read different drawing instructions;
  - (text on a page) the page's compressed content has no valid compression header: the
    preview shows nothing there, while Edit PDF read the data anyway, so any edit made the
    hidden content visible in the download. Such a page's text can't be edited now;
  - (text on a page) the page's compressed content is damaged in a way the preview stops
    reading at, while Edit PDF read on: Edit PDF now decompresses with the preview's own
    method, and refuses wherever the preview would stop early;
  - a compressed group of objects (an object stream) or the cross-reference table is stored
    with decoding settings Edit PDF's PDF library doesn't apply but the preview does (a
    predictor, or the short keys `/F` and `/DP`), so the two could read different objects;
  - a reference names an object the file doesn't have;
  - any part of the file that Edit PDF's PDF library would write back in a form the preview
    reads differently: Edit PDF reads each part as the preview does, before and after its own
    library writes it, and the two must match (for example a name like `/G#6a` with a lowercase
    `#` code, `true`, `false` or `null` run into other letters, or `8 0 R0`, which only Edit
    PDF's library reads as a link);
  - an object stream whose objects the preview reads differently: offsets out of order, an
    object listed twice, or an object the preview reads only up to the next one, or past the
    stream's end;
  - a cross-reference table, trailer or object header the preview reads differently (such as
    `/Prev` inside a text string), or sections read in another order, or an object stream with
    a generation other than 0;
  - a structure that makes the preview draw a page differently depending on which pages it
    drew before: a graphics state that is also used as a resource list, a page content stream
    with its own resources, two fonts the preview could mistake for one, a Type 3 font or
    colour space that borrows resources from whichever page loaded it first, a Type 3 font that
    loads other fonts, or two different fonts of one name that aren't embedded (a font file
    the preview can't read counts as not embedded).

  Turning a page into a picture (Redact area) is also refused when that page's fonts could be
  mistaken by the preview for fonts elsewhere in the file: a different font sharing its
  description or its name (a widget's form fonts included), or a Type 3 font that loads fonts or
  borrows resources. This refuses many ordinary files: 18 of 106 real files tested, from
  Chrome and Google Docs, LaTeX, Paperhold's own Merge, Word 2016 and Microsoft Print to PDF.
  Remove text with text-only boxes in them instead.

  Edit PDF also checks that the preview's page list is its own: the same number of pages, each
  the same page. Before it offers the download, the editor reads the original and a copy of the
  result with the preview's own reader. Every page must keep its size and turn, and its text
  and links, apart from the text Edit PDF removed. If anything else differs, nothing is saved.
  Every page you didn't edit must also draw exactly the same things: the preview's list of
  drawing operations, with fonts and pictures compared by their content, each layer (optional
  content) shown or hidden as before, the same visible area of the page, and the same choice the
  preview makes about drawing the page with transparency, with every page read in order, as
  the preview does when it opens at page 1. These checks take time on large files: in Safari, a 1,000-page file takes about 24 s to save
  with text removed, and a 200 MB file of scanned pages about 35 s, with progress shown. The editor then
  checks the removed words are gone from all the text of every page of the saved file, apart
  from text you added. Saving the file again in another PDF app usually fixes a refused file, including
  one with a wrong page count, a page listed twice, a wrong stream length or an unusual object
  stream. Adding text, images and shapes to such files works as
  before.

- Edit PDF: **Redact area**, turning a page into a picture, left parts of the old page in the
  file for LibreOffice Impress and Draw files with transparent objects or form fields and more
  than one page. The page showed clean, but its transparent shapes, with their text, and its
  pictures were still in the saved file, where another program could read them. LibreOffice
  lists every page's parts in one place that all pages share, and Paperhold kept whatever
  another page's list, or one of its form fields, mentioned. It now keeps only what another page
  actually draws, checks the saved file again for anything of the old page, and checks that
  every page sharing those parts still looks exactly as before, before offering the file.

### Fixed

- Edit PDF: removing a title under a watermark made with the Watermark tool no longer fails the
  check before download (the diagonal watermark was taken for what was left of the title).
- Edit PDF: **Redact area** could not remove text from a one-page file watermarked with the
  Watermark tool, such as a LibreOffice document. Saving stopped with "an old copy of the page
  is still in the file", although nothing of the page was left: painting the box adds two tiny
  streams that only save and restore the drawing state, the same as two the watermark added, and
  the check took them for copies of the old page. Only the old streams that held something
  removed count now, unless the same bytes are still drawn on purpose (on another page, or
  untouched on the same one). A stream of up to 1 MB that holds one of them (8 bytes or longer)
  inside it is now caught too.
- Edit PDF: **Redact area** could not turn a page into a picture in many LibreOffice files
  (Impress slides, Writer pages with transparent objects, and files watermarked with the
  Watermark tool). Saving stopped with "something only the old page drew is still in the file"
  or "shares images, fonts or other parts with a page that can't be read", although nothing of
  the page would have been left. Anything of the old page that stays in the file still stops
  the save.
- Edit PDF is faster on long and large files. In Safari (WebKit), saving a 500-page file with
  text removed took about 30 s and now takes about 10 s, including the new checks under
  Security (about 3 s without them), and Find across the document is faster
  for the same reason. On a 200 MB file, showing a page's existing text takes about half as long, and
  the tab needs about 400 MB less memory while saving.
- Edit PDF: a box dragged over the page right after showing its existing text, before that text
  was read, said "No text was picked". It now picks the text in the box once it is read.
- Edit PDF: a field chosen right after adding text from the keyboard no longer loses focus to
  the text box, which then took what was typed.

- Images to PDF keeps the colours of iPhone photos. Their HEIC files, AVIF files, and JPEGs
  and PNGs from many phones and cameras carry a colour profile, often wide-gamut Display P3.
  The PDF used to drop it, so reds and greens came out duller. The photo's colour profile is
  now embedded with the image, and PDF viewers show the original colours. Grey-scale profiles
  are kept too: a black-and-white JPEG with a Gray Gamma or Dot Gain profile now renders as
  its profile describes, which can be lighter or darker than before. Images without a
  profile, or with a standard sRGB profile, are embedded exactly as before. Some sRGB
  profiles describe the colours with lookup tables only, and those are embedded with the
  image; they look the same.

### Changed

- Edit PDF: a **Redact area** box over a link or a simple comment no longer needs its page
  turned into a picture. Saving takes the link or comment out of the file whole, with what only
  it holds (the link's address and the description a tagged file gives it, the comment's text),
  and reads the saved file back to check it is gone. The box's settings say what will go before
  you save. Some things can stay in the file. A web address or action that the link shares
  with a bookmark, the page's open or close action, the action the document runs when it
  opens, another link, or the document's JavaScript stays, because those still use it. A named destination stays in the document's list of names.
  The check afterwards looks only for whole copies of what was removed (the same text or the
  same stream) and skips what the file still holds elsewhere. Form fields, comments with pop-up notes
  or replies (most sticky notes and highlights made in Acrobat have one), attachments and other
  annotations under a box still need the page turned into a picture, and so does a link
  LibreOffice underlines (the underline is a drawing on the page). A note, highlight or drawn comment is
  taken where the preview shows it, which for one without its own drawing can be away from its
  area: a fixed-size icon at a note's corner, a highlight's marked text, a pen stroke's line. A **Cover** box still only
  hides: links and fields under it keep working, and the warning now points to Redact area.

## [1.6.0] - 2026-12-14

### Added

- Edit PDF: **Keep my edits on this device until I save** (off by default). When ticked, the
  edits you make (the text you type, the images you place, the text you remove or edit) are kept
  in this browser, never the PDF itself. Open the same file again, after a reload or a closed
  tab, and Paperhold offers to restore them. They are deleted when you save that file, press
  "Forget kept edits", turn the option off, or after 7 days.

- Edit PDF: **Edit text** can use a font installed on this computer when the line's own font in
  the file lacks a character you typed (Chrome and Edge on desktop). Press "Use fonts installed
  on this computer"; the browser asks first. The same font as the original is used when it is
  installed, otherwise a close match (Arial for Helvetica, for example), and the line under the
  text says which. The preview draws with that font, and only the characters used are added to
  the file. Fonts that don't allow being added to documents, or aren't TrueType, are not used.
  Wider words can be squeezed to fit, down to 90%, as in the line's own font.

### Fixed

- Edit PDF: choosing the Text field in the settings right after pressing Escape in text typed on
  the page could move focus back to the text box a moment later, so what you typed next went
  nowhere. The field now keeps focus.

### Security

- The site now declares `local-fonts=(self)`: only Paperhold's own pages may ask for the fonts
  installed on your device, and only after you press the button and accept the browser's prompt.
  The font list never leaves the page.
- New dependency: `harfbuzzjs` 1.6.4 (MIT, no dependencies), HarfBuzz's font subsetter as
  WebAssembly. It is downloaded only the first time an installed font is used.

## [1.5.0] - 2026-12-11

### Added

- Edit PDF: **Edit text** (in place of Replace) changes a line's words in the font already in the
  file, in the same place and size, when that font has every character typed. Otherwise, or
  once the text box is moved or restyled, the words go in the closest standard font as before.
  A line under the text says which, and why. Wider words can be squeezed to fit, down to 90%,
  only when you choose it.
- Edit PDF: Find in this PDF (with Existing text shown) searches the text of every page, lists
  each piece of text holding the words by page (hidden text layers labelled, and why any can't
  be removed), opens a match on its page, and removes every removable match in one step.
- Edit PDF: pick several pieces of existing text (Shift-click, or drag a box over them), or a
  whole line, then remove them all or replace them with one text box.
- Edit PDF: when replacement text is wider than the text it replaces, the settings say so and
  offer Shrink to fit.
- Edit PDF: select several items (Shift-click, a box dragged on the page, or the new checkboxes
  in "Items on this page") to move or delete them together; Duplicate (Ctrl+D), copy and paste
  onto another page (Ctrl+C, Ctrl+V), and Repeat on pages (for example 2-5, 8).
- Edit PDF: a moved item snaps to the middle of the page, other items and existing text, with a
  guide line; hold Alt to place it freely.
- Edit PDF: Tick and Cross marks, Today's date (in the browser's language when the standard
  fonts can show it, otherwise as 2026-12-09), and Signature, which draws, types or uploads a
  signature (or uses the one saved in Sign) and adds it as a picture. It is not a certified
  digital signature.
- Edit PDF: Redact area. Draw a box: when only removable text is under it, that text is taken
  out of the file (whole pieces) and the area painted black; when anything else is (a picture,
  a drawing, embedded graphics, a form field or comment), the page can be turned into a picture
  of itself with the box burned in. Core checks the picture is black under every box, and the
  saved file is checked for anything left of the old page. Not certified redaction; reaches only
  the page it is on.
- Edit PDF: after a save, each page in "the same words can still be read elsewhere" goes back to
  editing on that page with the text holding those words picked.

### Changed

- Edit PDF: the text already on a page is read only when Existing text is shown, and only for the
  pages looked at, instead of the whole file when it is opened. On a 1,000-page file a page's
  text shows in about 0.2 s.
- Edit PDF: reading the saved file back after a removal shows progress, can be cancelled, and
  reads each page once.

### Fixed

- Edit PDF: removing text from a page whose content is also used by another part of the file
  (such as a comment's appearance) now says so plainly. It used to stop at the final check with
  "Removing text could not be verified". Either way no file was made with the text still in it.
- Edit PDF: in a text item's settings the font menu no longer runs into the size field. Font, size
  and colour share a row, with the size field sized to three digits.

### Security

- The site now declares `local-fonts=()`: no page may read the fonts installed on your device.
- Dependency pin: minimatch 11.0.10 (dev only, via ESLint) for GHSA-3924-r96c-gp9w. Nothing in
  the site or the self-host image uses it.

## [1.4.0] - 2026-12-09

### Added

- Edit PDF: choose a tool, then click the page where it goes, or drag to draw it. Choosing a
  tool with the keyboard still puts it in the middle of the page.
- Edit PDF: type text straight on the page, after placing it or by double-clicking it.
- Edit PDF: resize boxes from any side or corner, move either end of a line, and change the size
  of text by dragging its handle.
- Edit PDF: a Result view shows the page exactly as it will be saved: the real output, so a
  replaced piece of text reads cleanly instead of over the old one. After saving, the saved file
  is shown, and "Edit the saved file" carries on from it.
- Edit PDF: zoom up to 300% (also Ctrl or Cmd with the mouse wheel); Previous and Next page
  buttons, a page number field and Page Up / Page Down.

### Changed

- Edit PDF: the tools, view, page and zoom controls stay at the top of the screen while the page
  scrolls, on screens with room; the settings stay beside the page. The keyboard help is in a
  "Keyboard and screen reader help" section that opens on request.
- Edit PDF: "Start over" after saving is now "Keep editing" (it always kept the edits).
- Edit PDF: small existing text has a pointer target at least 24 px tall.
- Pages are drawn at most 16 million pixels (and 16,000 px a side), so zooming in on a phone or
  tablet, or opening a very tall page, no longer fails to draw; past that the page is scaled up.
- `/edit.md` describes the editor's own steps and what removal does and does not do.
- Home page index: each tool is marked with an icon from the Lucide set instead of its first
  letter.
- Light mode is the default for everyone, whatever the system setting; dark mode is chosen with
  the header toggle (a choice already saved is kept).
- Home page subtitle: "Edit, merge, split, compress, sign and OCR, all on your own device."

## [1.3.1] - 2026-12-07

### Fixed

- Edit PDF: long tagged documents (a long Word export, say) no longer have all their tagged text
  locked against removal. Checking which text the accessibility tags describe gave up on large
  trees well before reading them; each pass over the tree now has its own, larger limit, and an
  element is looked at once per pass instead of once per piece of text it owns. In a doubly
  malformed tree, an element the page index shows is described now has all its text locked.

## [1.3.0] - 2026-12-07

### Added

- A light / dark mode toggle at the right end of the header. Until it is used the site follows
  the system setting, as before; the choice is kept in this browser (explained on `/privacy`).

### Changed

- Home page index: Sign and secure now sits below Edit in the same box (Edit has one tool), so
  the index shows three boxes. The header menus keep all four groups.
- Node.js 26 for building, testing and the self-host image (was 24). The image now installs
  pnpm with npm, since Node 26 no longer ships corepack. Contributors need Node 26 (`.nvmrc`).
- Dependency updates: cross-spawn 8 (dev only), Vite 8.4, Vitest 5.1.2, ESLint 10.16,
  typescript-eslint 8.74 and type packages.

## [1.2.1] - 2026-12-07

### Fixed

- Edit PDF: removing an abbreviation drawn with expansion text (`/E`, such as "Conf." spelled
  out in full) now removes the expansion text too; before, the spelled-out words stayed in the
  file. Expansion text kept in a page resource keeps the text locked, as replacement text does.
- Edit PDF: text that the document's structure tree describes is now locked even when the tree
  is malformed: a reference to the text without its `/Type`, an element found only through the
  tree's index of pages, and descriptions given as expansion text (`/E`). Before, such text
  could be removed and its description stayed in the file.
- Edit PDF: selecting one piece of a very large group of linked text no longer freezes the page.
  Working out what else goes with it took seconds on every redraw for a group of 20,000 pieces;
  it now takes milliseconds and is worked out once.

## [1.2.0] - 2026-12-06

### Added

- Edit PDF can remove or replace text already on a page. "Existing text" outlines the text it can
  reach; Remove takes those words out of the page itself, and Replace removes them and adds new
  text in their place in the closest standard font. Before the download is offered, the saved
  file is read back twice (by Paperhold and by pdf.js) to check the selected text is gone from
  where it was, that the rest of the page is unchanged and that no old copy of the page is left
  in the file. pdf.js then searches the whole file for other copies of the removed words (a
  hidden OCR layer, say) and the editor lists the pages where they can still be read.
- Text drawn twice in the same place (a "fake bold") is listed and removed as one. Text drawn
  from content another page shares is flagged: removing it on one page leaves it on the other.
- Text Edit PDF can't remove is listed with the reason (for example Type 3 or vertical fonts,
  clipping text, or text the document's accessibility tags describe). Removal does not reach
  pictures of text, embedded graphics, form fields, comments, bookmarks, attachments, metadata or
  the letter shapes in embedded fonts, and the tool says so. It is not certified redaction.
- Edit PDF warns that any edit breaks a PDF's digital signature.

### Fixed

- Edit PDF: Undo no longer needs an extra press after a settings field was focused without a
  change.

## [1.1.0] - 2026-12-05

### Added

- Edit PDF (`/edit`) adds text (Helvetica, Times or Courier, bold and italic, Latin characters
  only), PNG or JPEG images, rectangles, ellipses, lines, highlights and cover boxes to pages,
  with undo and redo, full keyboard control and a `?page=N` link parameter. Everything is added
  on top: it does not edit or remove existing text yet (planned for a later release).
- A cover box hides page content visually, but the covered content stays in the file and can still
  be selected or searched. It does not hide form fields, comments or links, which show on top; the
  editor warns when a cover overlaps one. It is not redaction.
- Edit PDF: the editor asks before you leave with unsaved edits, flags characters the standard
  fonts cannot show as you type, and places text, shapes and phone photos (EXIF orientation)
  where the preview shows them.

### Changed

- The header and home page gain an "Edit" group, first before Arrange.

### Fixed

- Edit PDF: a cover box no longer makes the save fail on a PDF with slightly malformed
  annotations (a dangling reference, a non-dictionary entry, or a bad /F, /Rect or /Subtype).
  Entries that cannot be read are left out of the "covers overlap a form field or comment" count.

## [1.0.2] - 2026-12-04

### Fixed

- Images to PDF refuses an image whose header claims an enormous size (a 1×1 GIF whose frame
  claimed 4306×105174 pixels) before decoding it, instead of trying to allocate the full canvas
  and hanging. GIF, WebP and BMP headers are now checked before decoding.
- Three damaged PDFs found by the nightly fuzzer are now refused in milliseconds: a
  cross-reference stream with a negative field width made Fill form hang forever, and one with
  `/Size 999999999` and no `/Index` made Merge and Unlock take about 8 seconds before failing.
- The cross-reference pre-check no longer mistakes a font's glyph-width table (`/W [1 10 500]`)
  for a cross-reference stream, which could refuse a valid PDF as damaged.

## [1.0.1] - 2026-11-29

### Fixed

- Returning visitors got a browser error page on every page load: the service worker had cached
  the host's redirects (`/index.html` to `/`), which browsers refuse for navigations. It now
  stores plain copies, and an e2e test meets the same redirects locally.
- Tool URLs no longer redirect to a trailing slash (`/merge` used to answer 308 to `/merge/`),
  so canonical URLs, the sitemap and `/llms.txt` point at pages that answer directly. Routes are
  built as `merge.html`; the self-host nginx config and preview server match.

### Added

- Feedback after each tool: a thumbs up / down that sends nothing until clicked, then only the
  tool name, the vote, the app version and (after a failure) the error type, to `/api/vote` on
  the same origin. A Cloudflare Pages Function keeps daily totals in D1, with no IP, browser
  details or time. Thumbs down also offers a pre-filled GitHub issue or email to
  `feedback@paperhold.app`. The e2e network guard allows exactly that vote and nothing more.
  Explained on `/privacy`, in the README, SECURITY.md and ADR 0007.
- Pre-filled tool links: settings in the URL open a tool ready to use, e.g.
  `/split?mode=ranges&pages=1-3,4-6` or `/watermark?text=DRAFT`. Each setting is declared and
  validated; invalid values are ignored, and passwords are never accepted.
- A Markdown page per tool (`/merge.md`: steps, limits, pre-fill settings) linked from each tool
  page, and `/llms-full.txt` with everything in one file, for AI assistants and agents.

### Changed

- Brand pack: the folder-lock mark and "paperhold.app" wordmark (sources in `docs/brand/`) in the
  header, favicon (SVG plus `favicon.ico`), app icons, Open Graph images and landing screenshot.
  Browser theme colour and manifest colours follow the lighter manila.
- Home page: a folder tab rises behind the logo and joins the page, as the current tab does on
  tool pages (still under reduced motion; hidden on phones, where the logo has its own row).
  Active header tabs get a faint shadow; the header has 4px more room above the tabs.
- Switching to a tool in another group replays the same rise on its header tab.
- Home page: the hero screenshot is gone and the title, subtitle and buttons are centred;
  "Choose a tool" glides to the tool index (instant under reduced motion). The index heading is
  visually hidden, and tool rows get a hover fill.

## [1.0.0] - 2026-11-28

First public release.

### Added

- M1 foundation: Vite + React app, typed worker protocol and worker pool with timeouts and
  cancel, strict CSP and security headers, synthetic fixture corpus, CI pipeline, self-host
  Docker image.
- Merge PDFs tool (drag or keyboard to reorder).
- M2 page tools: Split (extract, per range, every N pages; zip for many files), Organize
  pages (thumbnail grid: reorder, rotate, delete), Page numbers, Watermark.
- Self-hosted pdf.js data files (fonts, CMaps, image decoders) under a versioned path.
- M3 convert tools: Images to PDF (JPG, PNG, HEIC/AVIF via libheif WASM, WebP/GIF/BMP via the
  browser; EXIF rotation honoured), PDF to images (PNG/JPG, zip), Compress (three presets:
  image re-encoding plus qpdf object streams).
- Canvas fallback for browsers without OffscreenCanvas in workers.
- M4: Fill form (all AcroForm field types, optional flatten), Sign (visual signature: draw,
  type or upload; drag or keyboard placement; opt-in saved signature with Forget), Protect and
  Unlock (qpdf, AES-256 only).
- M5: OCR (make searchable): tesseract.js-core WASM in a dedicated worker, self-hosted engine and
  language data (English, German, French, Spanish) checked against SHA-256 hashes compiled into
  the app, invisible text layer, progress with time left, cancel.
- M6 launch hardening:
  - Landing page and "How to verify we never upload your files" page; per-route titles,
    descriptions, canonical URLs, Open Graph images, sitemap, robots.txt, web app manifest.
  - Offline support: service worker precaches the app shell and caches engines on first use;
    "Reload for update" prompt that never swaps code while a file is being processed.
  - One site config (`apps/web/site.config.ts`) for name, domain, contacts and analytics;
    analytics off by default (optional Cloudflare Web Analytics, CSP widened only when enabled).
  - Mutation fuzzer over every operation (short pass in CI, nightly long pass).
  - Lighthouse gate in CI (performance >= 90, accessibility = 100 on every page).
  - Release workflow gated by a reviewed environment and a `main` check; Cloudflare Pages
    config, deploy runbook and launch checklist.
- AI assistant and crawler readiness: every page's HTML now carries its text and links for
  crawlers that do not run JavaScript (GPTBot, ClaudeBot, PerplexityBot and others), schema.org
  `WebApplication` data, and a new `/llms.txt` describing every tool. `robots.txt` points to it.

### Changed

- Product named **Paperhold** (paperhold.app): launch config, Cloudflare project, docs, icons and
  social images. Release artifact renamed to `paperhold-site.tar.gz`.
- Tool routes moved to `apps/web/src/routes.tsx`, with a test that every tool has a route.
- CI fixes from the first GitHub runs: reviewed gitleaks false positive ignored by fingerprint;
  self-host image on nginx mainline with `apk upgrade` (Trivy clean); Lighthouse retries only on
  tool crashes; axe scans quarantined in Firefox (page-process crash, see `docs/STATUS.md`);
  offline test skipped in Firefox (Playwright limitation); slower CI WebKit allowed more time for
  the 1000-page thumbnail test.

- Styles split by job: `src/styles/` (tokens, base, shared components, layout utilities) plus a
  CSS file beside each component that owns styles, ordered with cascade layers declared once in
  `src/styles/index.css`. Native nesting for states and children; `.stack` and `.cluster` layout
  helpers. Tool-only CSS now ships with its lazy tool chunk (home page CSS 18.6 KB to 12.9 KB).
  Pixel-identical on every page in light and dark at desktop and phone widths, except the
  primary hover colour, now derived with `color-mix(in oklab, ...)` (contrast 9.2 light, 10.0 dark).

### Fixed

- Protect now repairs slightly damaged PDFs (pdf-lib) before encrypting, instead of failing.
- Compress caps decompressed image size at the image's declared dimensions.
- Fill form handles field names such as `__proto__` safely.
- Two inputs found by fuzzing that made pdf-lib spin (a cross-reference stream with absurd
  field widths, a truncated PNG) are now rejected immediately with a clear error.

### Documentation

- New `docs/ARCHITECTURE.md` (maintainer guide: request flow, adding a tool, engine upgrades,
  testing layers) and `docs/README.md` (index of current vs historical docs). `SPEC.md` and
  `STANDARDS.md` marked historical. `docs/STATUS.md` and `docs/LAUNCH.md` brought up to date.
- Header navigation: three group tabs (Arrange, Convert, Sign & secure), each opening a menu of
  its tools, replace the sideways-scrolling row of 13 tool tabs. Groups live in `tools.ts`,
  shared with the home index.
- Lighter manila band and ground, with a faint paper grain (an inline SVG noise tile, no
  request). Focus rings on the band use the band's ink, which keeps 3:1 contrast in dark mode.
- Landing hero screenshot regenerated with the new header, now `merge-tool.webp` (67 KB; the
  grain made the PNG 323 KB).

[Unreleased]: https://github.com/AsaPefferman-UI/paperhold/compare/v1.8.3...HEAD
[1.8.3]: https://github.com/AsaPefferman-UI/paperhold/compare/v1.8.2...v1.8.3
[1.8.2]: https://github.com/AsaPefferman-UI/paperhold/compare/v1.8.1...v1.8.2
[1.8.1]: https://github.com/AsaPefferman-UI/paperhold/compare/v1.8.0...v1.8.1
[1.8.0]: https://github.com/AsaPefferman-UI/paperhold/compare/v1.7.1...v1.8.0
[1.7.1]: https://github.com/AsaPefferman-UI/paperhold/compare/v1.7.0...v1.7.1
[1.7.0]: https://github.com/AsaPefferman-UI/paperhold/compare/v1.6.2...v1.7.0
[1.6.2]: https://github.com/AsaPefferman-UI/paperhold/compare/v1.6.1...v1.6.2
[1.6.1]: https://github.com/AsaPefferman-UI/paperhold/compare/v1.6.0...v1.6.1
[1.6.0]: https://github.com/AsaPefferman-UI/paperhold/compare/v1.5.0...v1.6.0
[1.5.0]: https://github.com/AsaPefferman-UI/paperhold/compare/v1.4.0...v1.5.0
[1.4.0]: https://github.com/AsaPefferman-UI/paperhold/compare/v1.3.1...v1.4.0
[1.3.1]: https://github.com/AsaPefferman-UI/paperhold/compare/v1.3.0...v1.3.1
[1.3.0]: https://github.com/AsaPefferman-UI/paperhold/compare/v1.2.1...v1.3.0
[1.2.1]: https://github.com/AsaPefferman-UI/paperhold/compare/v1.2.0...v1.2.1
[1.2.0]: https://github.com/AsaPefferman-UI/paperhold/compare/v1.1.0...v1.2.0
[1.1.0]: https://github.com/AsaPefferman-UI/paperhold/compare/v1.0.2...v1.1.0
[1.0.2]: https://github.com/AsaPefferman-UI/paperhold/compare/v1.0.1...v1.0.2
[1.0.1]: https://github.com/AsaPefferman-UI/paperhold/compare/v1.0.0...v1.0.1
[1.0.0]: https://github.com/AsaPefferman-UI/paperhold/releases/tag/v1.0.0
