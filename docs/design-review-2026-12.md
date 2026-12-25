# Design review, December 2026

A design and UX review of the web app (`apps/web`) at 1.6.1 (`e88ac7a`). It checks the app against five
design skills the owner picked: Taste, Impeccable, Hallmark, Unslop and Oil UI. This is findings only.
Nothing in the app was changed. Fixes come later, once the owner picks which ones to do.

**How to read it.** Each finding has a severity, the skill rule it comes from, evidence (a screenshot in
[`design-review-2026-12/`](design-review-2026-12/) or a `file:line`) and a suggested fix. Severity:

- **High**: users can misread something important, or a screen is visibly broken.
- **Medium**: it slows people down or breaks the project's own design rules.
- **Low**: polish.

**The project comes first.** Where a skill disagrees with [DESIGN.md](../DESIGN.md),
[PRODUCT.md](../PRODUCT.md), the accessibility gate (WCAG 2.2 AA, axe clean, Lighthouse
Accessibility 100) or the privacy and client-only stance, the project wins. Those cases are listed
under [Where the skills conflict with the project](#where-the-skills-conflict-with-the-project) and
are not counted as findings.

## Top changes

These are the changes that would help users most, in order.

1. **Fix the broken "same words elsewhere" warning after saving an edit** (high). It is the one
   message that says removed text can still be read on other pages. The `.notice` style is a flex
   row, so the sentence and its page links break into three narrow columns.
   See [E1](#e1-the-same-words-elsewhere-warning-breaks-into-columns).
2. **Put the Edit save checks before the feedback buttons** (high). After saving, the order is:
   download, "It worked / Something's wrong", "Keep my edits", and only then the read-back checks and
   the warning above. Move the checks up to the stamp, and put feedback last.
   See [E2](#e2-the-save-checks-come-after-the-feedback-buttons).
3. **Group the Edit toolbar** (high). It is 13 equal buttons with no icons, and "Existing text" wraps
   onto a row of its own. The sticky bar is 177 px tall, 22% of a 1280×800 screen.
   See [E3](#e3-thirteen-equal-tool-buttons-and-a-177-px-sticky-bar).
4. **Give the Edit tool buttons real colours** (medium). They have no variant class, so they show the
   browser's default grey: `#efefef` in light mode and flat `rgb(107,107,107)` in dark mode. That
   breaks "every colour through a token". See [E4](#e4-tool-buttons-use-the-browsers-default-grey).
5. **Shorten the 5-line warning at the top of Edit** (medium). Show a short summary first and keep
   the full text one click away. The full caveats already appear in the panel when Cover, Redact
   area or Existing text is chosen. See [E5](#e5-a-five-line-warning-before-the-first-file).
6. **Show when the settings panel is cut off** (medium). Next to the page, the settings panel
   scrolls on its own and cuts buttons in half with nothing to show there is more.
   See [E6](#e6-the-settings-panel-cuts-off-without-a-cue).
7. **Point errors at the file that caused them** (medium). "not-a-pdf.pdf: This file is not a PDF."
   appears in step 2, but the file's row in step 1 isn't marked and no next step is given.
   See [T1](#t1-errors-dont-mark-the-file-or-say-what-to-do).
8. **Make Organize easier to use on a laptop** (medium). Its thumbnails are about 90 px wide in a
   wide sheet, with five icon buttons per page on two rows and Delete next to "move later".
   See [T3](#t3-organize-small-thumbnails-and-crowded-page-actions).
9. **Say the privacy line fewer times on tool pages** (low). A finished tool page says it four
   times. Keep the line under the title (a DESIGN.md rule) and shorten the others.
   See [T2](#t2-the-privacy-line-four-times-on-one-screen).
10. **Show that the header tabs scroll on phones** (low). At 375 px the fourth tab is cut off at
    the edge with nothing to show the row scrolls.
    See [G1](#g1-the-fourth-header-tab-is-cut-off-on-phones).

## What's already good

- **A real look of its own.** The manila folder, index tabs and "stamps" pass the Unslop and Oil UI
  "swap the name" test. This could not be any other PDF site. The look comes from the tokens, not
  from decoration.
- **No slop.** None of the five skills' banned signs show up: no gradients, glows, glass, emoji
  icons, eyebrows, tracked capitals, `transition: all`, invented numbers, testimonials or hype
  words.
- **Honest, plain copy** that does what Impeccable's clarify rules ask. Buttons say what they do and
  how much ("Merge 3 PDFs", "Convert 5 images to PDF", "Save edited PDF"). Disabled buttons say why
  ("Add at least two PDFs to merge."). Limits are stated, like visual signature versus certified
  e-signature, and cover versus redact.
- **Results are stamped onto the sheet, not shown as toasts.** Hallmark gate 16 and Oil UI both ask
  for this.
- **Keyboard and screen reader support** throughout: buttons as alternatives to drag, a slider for
  placing a signature, live announcements, and targeted `prefers-reduced-motion` rules instead of a
  global kill. That is the pattern Oil UI and Impeccable ask for.
- **Dark mode re-derives every token.** Nothing is inverted with a filter, the page stays white, and
  the primary button turns light with dark text. This matches the Hallmark and Unslop dark-mode
  rules.
- **One layout for every tool**: "1. Choose", "2. Run", side by side on desktop, stacked in reading
  order on a phone. There is no horizontal page scroll at 375 px (`html` and `body` use
  `overflow-x: clip`, as Hallmark gate 34 asks).
- **The landing hero shows the real proof**: `connect-src 'self'` comes from the same code that
  sets the header, and nothing is invented.

## Findings by area

### Edit PDF

#### E1. The "same words elsewhere" warning breaks into columns

- **Severity:** high
- **Skill rules:**
  - Impeccable: test real copy at every breakpoint and fix overflow (`craft-floor.md`).
  - Oil UI: split words and orphans are defects (`visual-language.md`).
  - Hallmark gate 73: text must not be broken by layout.
- **Evidence:** ![after saving](design-review-2026-12/edit-saved--desktop-light.webp)
  - The last box reads "The same words can still be | page , 2 page 3 | . They may be…" in three
    columns.
  - Cause: `.notice` is `display: flex` (`apps/web/src/components/ToolPage.css:37-48`). Every text
    node and `<span>` in the alert at `apps/web/src/tools/Edit.tsx:2614-2630` becomes its own flex
    item.
- **Fix:**
  - Give `.notice` one inner text element, so only the icon and one text block are flex items.
  - Or add a `.notice-text` wrapper inside the `<p>`.
  - The same risk applies to every `.notice` that holds inline links.

#### E2. The save checks come after the feedback buttons

- **Severity:** high
- **Skill rules:**
  - Oil UI: one focal point, and confirm a claimed result where it is claimed
    (`light-path.md` §3).
  - Impeccable: errors and warnings name the problem and the recovery, and say each idea once
    (`clarify.md`).
- **Evidence:** `edit-saved--desktop-light.webp`, and `apps/web/src/tools/Edit.tsx:2509-2640`. Below
  the done stamp the order is:
  1. Download and Keep editing.
  2. The feedback box (`RunPanel.tsx:77`).
  3. "Keep my edits on this device until I save", which still shows after saving.
  4. The read-back notes.
  5. The "still readable elsewhere" warning.

  A person who downloads and leaves never sees the warning.
- **Fix:**
  - Put the checks straight after the stamp, before the download button. The warning goes first,
    as `stamp-error` styling, since it changes whether the file is safe to share.
  - Hide the keep-edits checkbox once the file is saved.
  - Put feedback last.

#### E3. Thirteen equal tool buttons and a 177 px sticky bar

- **Severity:** high
- **Skill rules:**
  - Oil UI: match screen one to the task, and one focal point (`SKILL.md`, `direction-persuasion.md`).
  - Oil UI: visibly different states (`visual-language.md`).
  - Unslop §6: keep app proportions.
  - Impeccable: no identical repeated items.
- **Evidence:**
  - Screenshots: `edit-loaded--desktop-light.webp`, `edit-scrolled--desktop-light.webp`.
  - The bar is sticky (`apps/web/src/tools/Edit.css:13-25`). At 1280×800 it measured 177 px.
  - A fit-width page is 802 px tall, so a whole page never fits on a laptop screen.
  - Four different kinds of control look the same:
    - adding (Text, Image, shapes)
    - form marks (Tick, Cross, Today's date, Signature)
    - hiding and removing (Cover, Redact area)
    - a mode (Existing text)
  - Existing text wraps onto a row of its own.
- **Fix:** group the buttons by job, with a label or gap between groups.
  - **Add:** Text, Image, Shape ▾ (Rectangle, Ellipse, Line), Highlight.
  - **Fill in:** Tick, Cross, Date, Signature.
  - **Hide or remove:** Cover, Redact area, Existing text.
  - Add the lucide icons the app already uses.
  - Move the Edit / Result switch next to the page controls, so it reads as a view switch.
  - That fits one row at 1280 px and roughly halves the bar.
  - Keep the 44 px targets and the accessible names.

#### E4. Tool buttons use the browser's default grey

- **Severity:** medium
- **Skill rules:**
  - DESIGN.md: "Every colour through a token".
  - Hallmark gate 48: tokens only.
  - Unslop §2: one tinted neutral ramp.
- **Evidence:**
  - The "Add to this page" buttons are `className="button"` with no variant
    (`apps/web/src/tools/Edit.tsx:1865`). `Edit.css:74` only changes their padding.
  - Measured in dark mode: background `rgb(107,107,107)`, text white. That is the browser's
    `ButtonFace`, a cold grey that matches nothing else in the manila world.
  - In light mode it is `#efefef`.
  - Screenshots: `edit-cover--desktop-dark.webp`, `edit-loaded--desktop-light.webp`.
- **Fix:**
  - Use the existing secondary or `button-quiet` style: paper fill, `--paper-edge` border, ink
    text.
  - Or add an `edit-tool` style built from tokens. The current pressed style stays as it is.

#### E5. A five-line warning before the first file

- **Severity:** medium
- **Skill rules:**
  - Oil UI: tool pages open on real content, with no explanatory paragraph first (`SKILL.md`).
  - Hallmark gate 58: at most about 80 words on one screen.
  - Taste: line length at most 62 characters.
  - Impeccable: body measure 65-75ch.
- **Evidence:**
  - Screenshots: `edit-loaded--desktop-light.webp`, `edit-redact--mobile-light.webp`.
  - The `notice` is 82 words, in bold (`font-weight: 600`, `ToolPage.css:47`), about 130
    characters per line on desktop.
  - On a phone it is 17 lines, so the file picker starts below the first screen.
- **Fix:**
  - Keep one sentence visible, for example: "Removing text takes it out of the file; a cover only
    hides it. Neither is certified redaction."
  - Put the rest in a `<details>` ("What removal does and doesn't reach").
  - Make the notice regular weight, and cap its measure at about 70ch.
  - The honesty principle is kept: the same caveats already show in the panel when Cover, Redact
    area or Existing text is in use.

#### E6. The settings panel cuts off without a cue

- **Severity:** medium
- **Skill rules:**
  - Oil UI: double scrollbars and cut-off content are risks to check (`layout-and-viewport.md`).
  - Oil UI: clickable areas must not be hidden.
  - Hallmark gate 73: text must not be painted under another element.
- **Evidence:**
  - On wide screens `.edit-side` is sticky with `max-height: calc(100vh - bar)` and
    `overflow-y: auto` (`apps/web/src/tools/Edit.css:375-382`).
  - For an Edit text item the panel holds about 600 px of fields and notes, so "Bring to front /
    Send to back / Delete" are cut in half at the panel edge. Screenshot:
    `edit-edittext--desktop-light.webp`.
  - Nothing shows that the panel scrolls.
- **Fix:**
  - Add a soft fade at the bottom while there is more to scroll (a scroll-driven mask, or a sticky
    gradient using `--paper`).
  - Or move the item actions (front, back, delete, duplicate) to the top of the panel, so the
    common actions are never cut off.
  - Shrinking the sticky bar ([E3](#e3-thirteen-equal-tool-buttons-and-a-177-px-sticky-bar)) also
    gives the panel back about 90 px.

#### E7. The Redact and Cover panels: notes before the action

- **Severity:** low
- **Skill rules:**
  - Impeccable: say each idea once (`clarify.md`).
  - Oil UI: no repeated selling points or explanations in neighbouring blocks.
- **Evidence:**
  - Screenshot: `edit-redact--desktop-light.webp`.
  - The Redact area panel has three paragraphs, about 110 words, around one checkbox.
  - "It is not certified redaction" appears again here, after the top notice.
  - In the Cover panel, `Duplicate` sits alone on a row with the "Repeat on pages" label right
    under it and no gap (`edit-cover--desktop-dark.webp`).
- **Fix:**
  - Lead with the live result ("One piece of text is under the box. It will be removed.").
  - Put the "turn into a picture" checkbox next, with its cost as the hint.
  - Put the cross-page note in a hint under the checkbox.
  - Add a `--space-3` gap above "Repeat on pages".

#### E8. Edit text: the old and new text overlap on the page

- **Severity:** low
- **Skill rule:** Oil UI: states must look different, and readability is a delivery gate
  (`visual-language.md`).
- **Evidence:** `edit-edittext--desktop-light.webp`. The struck-through original and the new text
  are drawn on top of each other at the same size, which is hard to read.
- **Fix:**
  - Fade the original (for example 35% opacity with the hatch pattern), so the new text reads
    first.
  - Or hide the original while the text field has focus.

### Tool pages (merge, organize, compress, sign)

#### T1. Errors don't mark the file or say what to do

- **Severity:** medium
- **Skill rules:**
  - Impeccable: errors name the problem and the recovery (`clarify.md`).
  - Hallmark: errors give what, why and what to do (`craft.md` §6).
  - PRODUCT.md principle 3: "every failure gets a human sentence and a way forward".
- **Evidence:** `merge-error--desktop-light.webp`. The stamp says "not-a-pdf.pdf: This file is not a
  PDF." in step 2, while row 2 in step 1 looks like any other row. The Merge button stays primary
  as if nothing were wrong.
- **Fix:**
  - Add a way forward: "…is not a PDF. Remove it to merge the others."
  - Tint that row with `--danger` and an icon, so colour isn't the only signal.
  - Optionally add a "Remove not-a-pdf.pdf" button inside the stamp.

#### T2. The privacy line four times on one screen

- **Severity:** low
- **Skill rules:**
  - Oil UI: don't repeat selling points in neighbouring blocks (`reviewer-manual.md` §4).
  - Hallmark: say it once.
- **Evidence:** `merge-done--desktop-light.webp`. The same idea appears four times:
  1. The lock line under the title (`ToolPage.tsx:27`).
  2. "Done on this device. Nothing was uploaded." (`RunPanel.tsx:59`).
  3. "No tracking runs here…".
  4. The footer, "your files are never uploaded".
- **Fix:**
  - Keep the line under the title. DESIGN.md requires it.
  - Shorten the stamp to "Done. Nothing was uploaded.", or just "Done", since the line above
    already promises it.
  - Drop the repeat from the footer on tool pages.
  - Also, the feedback box switches to first person ("the only way **I** know…",
    `Feedback.tsx:84,89`) while the rest of the app says "Paperhold". Pick one voice. If the solo
    maintainer is a deliberate choice, say it once, for example in the privacy page.

#### T3. Organize: small thumbnails and crowded page actions

- **Severity:** medium
- **Skill rules:**
  - Unslop §6: apps keep real proportions and don't shrink into a narrow column.
  - Oil UI: one focal point; decorations and actions must be told apart.
  - Impeccable: destructive actions should not sit next to routine ones.
- **Evidence:**
  - Screenshots: `organize--desktop-light.webp`, `organize--mobile-dark.webp`.
  - On a 1280 px screen the three pages are about 90 px thumbnails filling half the sheet. The run
    sheet beside them is mostly empty.
  - Each tile has five icon buttons on two rows (earlier, rotate left, rotate right / delete, later),
    with Delete between them.
  - The page tab colours (1 red, 2 green, 3 blue) differ from the file tab colour (1 blue). DESIGN.md
    says colour is file identity, so on pages from one file it hints at a difference that isn't
    there.
- **Fix:**
  - Let thumbnails grow to the column: `minmax(10rem, 1fr)` on desktop.
  - Put rotate left/right on top, move earlier/later at the sides, and Delete alone in a corner.
  - Use the file's colour for all its page tabs, or a neutral tab, since the number already shows
    order.
  - Keep every action a labelled button (the M2 accessibility work).

#### T4. The results area is laid out differently in each tool

- **Severity:** low
- **Skill rules:**
  - Impeccable polish: consistent patterns across the full path (`polish.md`).
  - Hallmark: one radius per nesting level and equal things get equal sizes.
- **Evidence:**
  - The file size sits beside the download button in Merge (`merge-done--desktop-light.webp`) but
    on its own line in Compress (`compress-done--desktop-dark.webp`).
  - Compress shows its key result ("4.3 MB to 140.6 KB: 97% smaller.") above the stamp in small
    green text.
  - "Start over" is a full secondary button with the same weight as the download.
- **Fix:**
  - One `RunPanel` result layout: stamp (with the key fact inside it, such as "97% smaller"), then
    the download button with its size beside it, then a quiet "Start over" link-button.

#### T5. Merge: the drop zone stays full size after files are added

- **Severity:** low
- **Skill rule:** Oil UI: the first row of content in the first screen; extra panels are noise.
- **Evidence:** `merge-files--desktop-light.webp`. A 150 px dashed pocket stays above the list, which
  pushes the files down.
- **Fix:** once there are files, shrink it to a one-line "Add more PDFs" pocket. It stays a real file
  input and keeps its focus ring.

#### T6. The Sign and Edit notices don't line up with the sheets

- **Severity:** low
- **Skill rules:** Taste: equal left and right content edges. Hallmark: one container width.
- **Evidence:** `sign--desktop-light.webp`, `edit-loaded--desktop-light.webp`. `.notice` has
  `max-width: 60rem` (`ToolPage.css:43`), so its right edge stops about 80 px short of the sheets
  below.
- **Fix:** let the notice box span the full width and cap only its text measure, for example
  `max-inline-size: 70ch` on the inner text.

### Landing and navigation

#### G1. The fourth header tab is cut off on phones

- **Severity:** low
- **Skill rules:**
  - Hallmark gate 49a: primary nav labels never wrap or clip.
  - Unslop §6: links collapse into one menu on small screens.
- **Evidence:**
  - Screenshots: `home--mobile-dark.webp`, `merge-done--mobile-light.webp`.
  - At 375 px, "Sign & secure" is cut at the screen edge. The row scrolls sideways
    (`components/Layout.css:134`) with no fade or arrow.
  - Note: the extra strip on the right of the full-page phone screenshots is a capture artefact.
    The page itself does not scroll sideways (`scrollWidth` 375).
- **Fix:**
  - Use the short label "Sign" under 24rem.
  - Or add a fade at the right edge built from `--manila` while the row can scroll.
  - Don't switch to a hamburger menu. Four visible tabs are part of the folder look.

#### G2. Home: the "Choose a tool" button and uneven columns

- **Severity:** low
- **Skill rules:**
  - Oil UI and Hallmark: the hero's primary action must do something real (Hallmark: 1-2 actions).
  - Unslop: no fully stacked-and-centred "template" hero.
  - Hallmark gate 3 / Impeccable: identical icon-tile grids.
- **Evidence:** `home--desktop-light.webp`.
  - "Choose a tool" scrolls about 100 px to a grid that already shows at 1280×800.
  - The first column stacks Edit and "Sign and secure" while the others hold one group each, which
    leaves empty space at the bottom of columns 2 and 3.
  - Each tool has a coloured icon in a rounded tile. Hallmark lists that tile (F5) as a reflex.
  - The lede is held to `max-width: 34ch` (`landing.css:52`), so "OCR" lands at the start of a
    short second line.
- **Fix:**
  - Make the primary action the most used tool ("Merge PDFs" or "Edit a PDF") and keep "Check it
    yourself" as the second.
  - Or drop the button, since the index is right there.
  - Balance the index with CSS columns (`columns: 3` with `break-inside: avoid` per group), so the
    groups pack evenly.
  - Widen the lede to about 44ch.
  - The tiles can stay. They carry the index-tab colours and help scanning, and a tool index is a
    reasonable place to break Oil UI's "baseline" rule. Just don't add more decoration.

#### G3. The proof panel on the landing page is mostly empty

- **Severity:** low
- **Skill rules:**
  - Unslop and Oil UI: put the richness in one or two memorable moments.
  - Hallmark gate 77: a section needs mass.
- **Evidence:** `home--desktop-light.webp`. On the right, `connect-src 'self'` sits in a wide, short
  box. This is the page's main proof, but it looks like a code snippet someone forgot to fill.
- **Fix:**
  - Show the whole short CSP header line, with `connect-src 'self'` picked out by weight, not colour.
  - Or add a small "what your browser does" pair: "fetch('https://elsewhere…') → blocked by CSP".
  - Use real output only. The hallmark M6 note forbids invented material.

### Across the app

#### X1. Font sizes are one-off values, not tokens

- **Severity:** low
- **Skill rules:**
  - Hallmark gate 48: tokens only.
  - Unslop §1: remove one-off values.
  - Hallmark: a 1.25 ratio type scale.
- **Evidence:**
  - About 18 literal `font-size` values across the CSS (0.875, 0.9375, 1.0625, 1.125, 1.25rem and
    clamps), for example `FileDrop.css:34,39`, `Layout.css:168,309`, `ToolPage.css:32` and
    `landing.css:50,165,218,269`.
  - `tokens.css` has spacing tokens but no type tokens.
- **Fix:** add `--text-sm`, `--text-base`, `--text-md` and `--text-lg` (and the display clamps) to
  `tokens.css`, then switch the CSS over to them. No visual change is meant. It's housekeeping that
  makes later changes safe.

#### X2. Two colour literals outside the tokens

- **Severity:** low
- **Skill rule:** Hallmark gates 7a/48: no literals after the token block.
- **Evidence:**
  - `apps/web/src/tools/Edit.css:212` sets `#000000` for redaction boxes. Black on purpose,
    "as it will be saved".
  - `Edit.css:615` sets the backdrop colour of the signature dialog as `rgb(27 33 48 / 0.45)`.
- **Fix:** add `--redact-fill: #000` and `--backdrop` tokens. That's the only change. Both values
  are right.

## Where the skills conflict with the project

These were checked and left as they are on purpose.

- **System UI font as the only typeface.**
  - The skills: Hallmark reflex gate 1, Taste and Impeccable all flag a system face or Inter as the
    display voice.
  - Why the project keeps it: DESIGN.md picks the system stack. Loading a web font means shipping
    and caching another asset under a strict CSP, and it adds weight to a tool people often use once.
    A self-hosted display face for the landing headline alone would be the smallest change, if the
    owner ever wants one. It is not a finding.
- **Paper grain over the band and ground.**
  - The skills: Impeccable's Codex rules ban `feTurbulence` grain, and Unslop warns against grain as
    a trend.
  - Why the project keeps it: in DESIGN.md the grain is part of the manila world. It is faint, never
    over the work area, and inline (CSP-safe). It stays.
- **Sheets with both a hairline edge and a shadow.**
  - The skills: Hallmark F24 and Impeccable say a border or a shadow, never both.
  - Why the project keeps it: DESIGN.md defines the sheet as a hairline edge plus one soft shadow,
    to read as paper on a folder. It stays.
- **Warm, coloured app surfaces.**
  - The skills: Unslop says app surfaces stay neutral, and Impeccable names "warm cream ground" as
    an AI-look cluster.
  - Why the project keeps it: the manila ground is the product's world, not a reflex. It came from
    a brief, and the swap test passes. It stays.
- **Heavier weights (700) on buttons and headings.**
  - The skill: Unslop allows weights 400-500 only.
  - Why the project keeps it: the system stack at 700 is what keeps button labels clear at 44 px on
    the manila band, and the contrast gate is met. It stays.
- **Light by default, with a toggle.**
  - The skills: Hallmark says dark is opt-in, and Impeccable says choose by the use scene.
  - Why the project keeps it: DESIGN.md defaults to light for everyone and saves the toggle. That
    is compatible with both skills.
- **Long caveat text on Edit, Sign and Redact.**
  - The skills: Hallmark and Oil UI's word budgets would cut it.
  - Why the project keeps it: PRODUCT.md principle 4 ("honest labels") wins on content. Findings
    [E5](#e5-a-five-line-warning-before-the-first-file) and
    [E7](#e7-the-redact-and-cover-panels-notes-before-the-action) only ask to reorder and
    progressively disclose the text, never to delete a caveat.
- **No skill change may weaken accessibility.**
  - Every suggested fix above keeps 44 px targets, labelled buttons, live announcements and colour
    with a second signal.
  - Fixes that add a fade or mask (E6, G1) must leave the content reachable by keyboard and screen
    reader. They have to pass the axe and Lighthouse gates before they merge.

## How this review was done

- **Skill guidance.** The five skills' READMEs, SKILL.md files and rule files were read on GitHub
  with the read-only API. Nothing was cloned, installed or run.
  - Main sources:
    - Taste: `skills/taste-skill/SKILL.md`, `references/system.md`, `motion.md`, `copy-tells.md`.
    - Impeccable: `skill/reference/craft-floor.md`, `typeset.md`, `colorize.md`, `animate.md`,
      `clarify.md`, `audit.md`.
    - Hallmark: `skills/hallmark/SKILL.md`, `references/gates.md`, `craft.md`, `dark-mode.md`,
      `responsive.md`.
    - Unslop: `skills/unslop/SKILL.md`, `references/tokens.md`, `signs.md`.
    - Oil UI: `SKILL.md`, `references/visual-language.md`, `light-path.md`,
      `layout-and-viewport.md`, `motion.md`, `reviewer-manual.md`.
  - Not read: Hallmark's 50 theme files, Oil UI's motion pattern files, and some of Taste's
    reference files. Oil UI's Chinese rule files were read in translation.
- **The project's own intent.** DESIGN.md, PRODUCT.md, STANDARDS.md §8, `docs/ui-review.md` (the
  M1-M6 impeccable and hallmark passes), and the tokens and component CSS.
- **The running app.** The Vite dev server ran on `e88ac7a`. Playwright Chromium walked these
  screens in light and dark mode at 1280×800 and 375×812:
  - home, with a tool menu open
  - merge (empty, files, done, error)
  - organize
  - compress (and done)
  - sign
  - Edit (loaded, a text item, Cover, Redact area, Existing text → Edit text, Result, saved)
  - privacy and 404

  The fixtures are from `packages/core/fixtures/corpus`. The sticky bar height and the button
  colours were measured in the page, and the 375 px overflow was checked in the browser. The
  screenshots in `design-review-2026-12/` are a selection of the 80 taken.
- **Not covered:**
  - The other tools (split, page numbers, watermark, images and PDF conversion, fill form, protect,
    unlock, OCR) were not walked one by one. Their layout is the same shared sheet, so most tool-page
    findings apply to them too.
  - Firefox, Safari and real touch devices were not tested.
  - Lighthouse and axe were not re-run. They are CI gates and nothing here changes code.
  - The machine had Node 24, while the repo asks for Node 26. Dependencies were installed with
    `--config.engine-strict=false`, and Vite was started directly for this local look only.
