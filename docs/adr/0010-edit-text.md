# 0010: Edit text (in the original font, an installed font, or a standard font)

- Status: accepted (2026-12-11), plan of record. Route 1 shipped in 1.7 (Paperhold 1.5.0); route 2
  shipped in 1.8 (Paperhold 1.6.0; see "Release 1.8 as built").
- Date: 2026-12-10, accepted 2026-12-11
- Builds on: ADR 0008 (Edit PDF: removal, verification), ADR 0009 (Redact area). Findings and
  options: `docs/plans/edit-in-place-feasibility.md`. Lifts the non-goal "editing text in its
  original embedded font" in `docs/plans/edit-next-evolution.md` §4.

## Context

Replace (ADR 0008, release 2) removes a chain for real and adds a text box in the closest
standard font (Helvetica, Times, Courier; Latin only). The edited words then look different from
the line around them, which is the most common complaint about this kind of tool.

The feasibility note found two ways to do better, each with its own limit:

- **The original font, in place.** Rewrite the chain's show operators with new codes in the
  same embedded font. This is exact when every new character has a glyph in the embedded
  *subset*. Subsets hold only what the document used: a Chromium-printed Georgia subset could
  show `` $,.01245:Iacefilnotv—`` and nothing else.
- **An installed font.** The Local Font Access API (`queryLocalFonts()`, desktop Chrome and Edge
  only, behind a permission prompt) returns installed fonts' names and bytes. Same-name
  matching found all five fonts of the test file installed. All 16 common Windows fonts checked
  allow editable embedding (`OS/2.fsType` `0x0008`). This needs a font embedder
  (a subsetter; see Dependency).

The owner chose (2026-12-10) to offer both behind **one "Edit text" action** that picks the
best route itself, with a standard font as the last resort.

## Decision

### One action, three routes

Selecting an existing chain offers **Edit text** (replacing today's Replace) next to Remove. The
user edits the words in an inline field over the line. On every change the editor picks the
first route that can show *every* character, for the whole chain (routes are never mixed inside
a chain):

1. **Original font (in place):** the chain's font in the file can show every character and
   passes the font checks below. The chain's show operators are rewritten; font, size, matrix,
   colour and position stay exactly as they were. No font is added.
2. **Installed font:** fonts are available (Chromium, permission given) and the best-matching
   installed font can show every character and allows embedding. The chain is removed (ADR 0008
   path) and the new words are drawn at its baseline, size and colour in a subset of that font.
3. **Standard font:** today's Replace (closest of the 14 standard fonts, WinAnsi only).

If no route can show the text (e.g. CJK with no installed font), the field flags the characters
and saving is refused with that message, as text boxes do today.

The user can override the pick with a **Font** menu: "Original (in the file)" when available,
the top three installed matches, any installed font, and the standard fonts. The menu always
says which route each choice means.

### What the editor shows

- Under the field, one line names the route and how faithful it is, for example:
  - "Original font, kept in the file."
  - "Georgia from this computer, the same font as the original."
  - "Arial from this computer, the closest match (the original was Helvetica Neue)."
  - "Helvetica, a standard font. The original font isn't on this computer."
- When the route changes because of a character, the reason is shown and announced in the
  polite live region once per change: "‘3’ isn't in the original font in the file, so this line
  will use Georgia from this computer."
- The preview draws the field in the route's real glyphs where it can: installed fonts through a
  `FontFace` made from the same bytes that will be embedded (exact parity). For the original
  font, the browser's closest font is used (pdf.js doesn't expose the subset as a web font), as
  Replace does today. Result shows the saved file.
- "Use fonts installed on this computer" is a button (the API needs a user gesture), shown only
  where `queryLocalFonts` exists, with a sentence on what it does: the font list stays on this
  device. Nothing from Edit is stored (ADR 0008). The browser keeps the permission itself.
- New lines are not allowed in the field (one chain is one line). Wider text: see Fit.

### Font facts core reads (route 1 and matching)

`readFont` gains, without changing what it returns to existing callers:

- the font's resource name and object number, carried on `Run`;
- the `BaseFont` and subset prefix, the embedded program kind (`FontFile`, `FontFile2`,
  `FontFile3` and its subtype) or "not embedded";
- a **reverse map** Unicode → code from `/ToUnicode` (bfchar, bfrange) and, for simple fonts, the
  base encoding with `/Differences` and glyph names. A character is **available** only if
  exactly one code maps to it, that code maps to exactly that one character (no ligatures, no
  duplicates, no private use), and its width is non-zero. For subsets this is conservative:
  ToUnicode lists glyphs that were used.
- `OS/2.fsType` for embedded TrueType/OpenType programs (a bounded sfnt table read, no
  dependency).

`inspectText` returns per run: the route-1 verdict (`editable-in-place: true | reason`), the
available character set (capped at 4,096 characters), the base font name, widths of the
available characters, and the style flags. The editor needs these for live routing and
matching. Fonts are described once per page, not per run.

Route 1 accepts: standard-14 not embedded with Standard/WinAnsi encoding; simple TrueType,
Type 1 or CFF with `/Widths`; Type0 Identity-H with `/W`. It refuses, beyond everything ADR 0008
refuses: no ToUnicode in an embedded font; unmappable `/Differences`; `fsType` Restricted
(bit 1) or Preview & Print (bit 2); rotated or skewed chains (level text only, as Replace);
chains inside an `/ActualText` group.

### Rewriting in place (route 1)

A new item `rewriteText { page, hash, run, text, squeeze }`. Core cuts the chain's show
operators exactly as removal does, and puts in their place one `Tj` with the new codes. If
`squeeze` is set, it adds `<n> Tz` before and the chain's own `Tz` value after (both inside
`BT…ET`). `'` and `"` keep their `T*` (and `aw Tw ac Tc`) as in removal. Old `TJ` kerning numbers
are dropped: the new string is positioned by the font's widths, exactly as viewers do. Width
changes never move other text, since every following chain is positioned from the line matrix
(feasibility note §4).

### Drawing in an installed font (route 2)

The text item gains `font: { name, data }`: the font's PostScript name and file bytes (or one
face of a `.ttc`), transferred to the worker. The op embeds each distinct font once, subset to
the glyphs used (the subsetter chosen in step 0), and draws the item as text items are drawn today. The old
chain goes through `removeText`. Core checks the font again (`fsType`, glyph coverage of the
text) and refuses rather than drawing `.notdef` boxes.

### Matching (route 2)

Scored in the page (where the fonts are). Candidates are installed faces that pass `fsType` and
can show every character:

1. PostScript name equal to the `BaseFont` without the subset prefix, then full name, then
   family plus style.
2. A short table of metric-compatible substitutes (Helvetica → Arial or Liberation Sans, Times →
   Times New Roman or Liberation Serif, Courier → Courier New, Calibri → Carlito, Cambria →
   Caladea).
3. Otherwise ranked by width distance over the run's available characters (PDF widths
   against the candidate's advances, normalised to 1,000 units), then serif/mono, bold, italic.

Reading candidate widths means parsing font files in the page. Matching runs in a worker with a
bounded sfnt reader (`hmtx`, `cmap`, `OS/2`, `name` only), never a font library in the page bundle.

### Fit

Widths come from the route's font (PDF widths for route 1, the font's own for route 2) plus the
chain's `Tc`, `Tw` and `Tz`. If the new words are wider than the old, nothing changes on its own:
the existing fit warning (Edit 1.5) shows and **offers** "Squeeze to fit (n%)" (route 1: `Tz`;
route 2: horizontal scale on the drawn text), with a floor of **90%**. Spacing is never changed
without the user choosing it, and the route line says when it was. Past the floor the warning
stays and the text overflows. Other text is never moved.

### Verification

- Route 1: `verifyRemovals` treats the edited chain as removed (its old operator bytes must be
  gone from every stream). A new check re-interprets the page and requires, at the edited
  chain's position: the same font resource, `Tf` size and matrix; the written codes; and `Tz`
  back to its old value after it. Every other chain must be unchanged, as today.
- Route 2: unchanged removal checks, plus the embedded font's subset covers every drawn code.
- The editor's pdf.js check: in the edited chain's box, the old words are gone and the new
  words are present at the baseline.

### Limits

`EDIT_LIMITS` gains: 8 distinct installed fonts per save, 25 MB per font file, 64 MB of font
data per save, 65,535 glyphs per font. Font files are untrusted parser input even from the
user's system, so the fuzzer gains font cases for the sfnt reader and the embedding path.

### Licences, privacy, dependency

- **Licences:** route 1 shows glyphs that are already in the user's file. Route 2 embeds a
  subset of the user's own installed font in the user's own document. Both obey `fsType`:
  Restricted and Preview & Print are refused, "no subsetting" (bit 8) is refused (no whole-font
  embedding), and bitmap-only (bit 9) is refused. Bare CFF and Type 1 programs carry no
  `fsType`: they are **allowed for route 1**, which only reuses glyphs already in the file, and
  **refused for route 2**, which adds a font to the file (no licence facts, so no embedding).
  Paperhold ships no fonts.
- **Privacy:** the installed-font list is a fingerprinting surface. It stays in the page, is
  never sent anywhere (the network guard e2e still covers it), and needs the browser's prompt.
  The saved file names the font and contains a subset of it. A route-1 edit keeps the old subset,
  so the glyph shapes of letters no longer used stay in the file (already in ADR 0008's notice).
  The threat model gains both lines.
- **Dependency:** not `@pdf-lib/fontkit` (unpublished since 2022-04): it would parse font files
  and build the subset, which is untrusted-input code that needs a maintained library. The
  expected choice is HarfBuzz's subsetter (`hb-subset`) as WebAssembly, maintained and widely
  used; the CSP already allows `'wasm-unsafe-eval'` (OCR, HEIC), so no header changes. It is
  imported only by the worker and loaded lazily on the first route-2 save. Step 0 compares it
  with any other maintained option; ADR 0002 review applies (exact pin, licence check, size).
- **Permissions-Policy:** `local-fonts` is declared, not left to the browser default:
  `local-fonts=()` from release 1.7, and `local-fonts=(self)` only when route 2 ships.

### Delivery

- **Step 0, measure (script in `packages/core/scripts/`, like `text-coverage.ts`):** on the ADR
  0008 corpus plus real-world samples (browser print, LibreOffice, Word where available), report
  how often route 1 can take realistic edits (one digit, a date, a name, a short word), and how
  often a same-name installed font exists on a stock Windows and macOS machine. Record the
  numbers here before building route 2, and compare subsetters.
- **Release 1.7, Edit text with routes 1 and 3:** the one action, the inline field, route
  messages, `rewriteText`, the reverse map and its checks, the squeeze offer, and
  `local-fonts=()`. No new dependency, no permission prompt, the same in every browser.
- **Release 1.8, route 2, only if step 0 shows route 1 misses realistic edits often enough to
  matter:** installed fonts, matching, the subsetter, preview `FontFace`, limits, fuzz cases,
  `local-fonts=(self)`. Without permission or outside Chromium, behaviour is exactly 1.7's.

Each release keeps ADR 0008's gates (typecheck, lint, unit, core coverage > 80%, fuzz, e2e on
three browsers, axe in every new state, network guard, Lighthouse, licence allowlist, manual
open in Acrobat Reader, Chrome and Preview) and an independent review before merge. Route 2 e2e
feeds font bytes through a test hook, since WebKit can't grant `local-fonts`.

## Step 0 results (2026-12-11)

`packages/core/scripts/edit-in-place-coverage.ts` checks every removable line: is it eligible
for route 1 (one font, size and spacing throughout, level, visible, a font that maps characters
and allows editing), and can its font show each edit? An edit counts only when every one of its
sample texts fits. Files were made locally and kept outside the repo.

| Files | Lines | Eligible | All 10 digits | Date | Amount | Name | Common word | A–Z a–z |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| Chromium print: invoice, letter, résumé, form × Arial, Calibri, Cambria, Georgia, Segoe UI, Times New Roman, Verdana (28) | 2,190 | 100% | 23% | 35% | 0% | 0% | 50% | 0% |
| Standard fonts, not embedded (repo corpus, pdf-lib; 10 readable) | 1,016 | 100% | 100% | 100% | 100% | 100% | 100% | 100% |

- Every embedded font allowed editing (`fsType` 8) and had a `/ToUnicode` map, so eligibility
  was never the problem: the subset is. Regular faces held 45–58 characters, bold faces 13–31.
  On average an eligible line's font showed 8.2 of 10 digits and 22 of 26 lower-case letters.
- All 10 digits were there in 72–89% of an invoice's lines, and in none of the letters,
  résumés or forms. New names and amounts with a currency sign never fitted.
- Not measured: Word and LibreOffice output (neither is installed on the build machine), and
  the public samples ADR 0008 used (downloading them needs the owner's go-ahead). A same-name
  installed font existed for all seven fonts on this Windows machine (they made the files);
  macOS was not checked.

**Conclusion.** Route 1 is worth shipping: it is exact for standard-font files and takes about
half of single-word fixes and most digit changes in number-heavy documents. It misses new
names, amounts and dates often enough that route 2 meets the bar set under Delivery, so release
1.8 goes ahead after 1.7.

**Subsetter.** `harfbuzzjs` 1.6.4 (MIT, published 2026-10, 1.3 MB unpacked, no dependencies,
ships `hb-subset.wasm`). Rejected: `@pdf-lib/fontkit` 1.1.1 (last published 2022-04, 4.3 MB);
`fontkit` 3.0.0 (maintained, but six dependencies and a JavaScript font parser); `subset-font`
(a wrapper over `harfbuzzjs` with two more dependencies).

## Release 1.8 as built (2026-12-11)

Route 2 follows the decision above, with these choices made while building it:

- **Two more producers measured first.** Chrome print-to-PDF and Windows' "Microsoft Print to
  PDF" (made locally, nothing downloaded) both embed fonts subset to the characters on the page;
  the second lacked even `7` and `9`. That matches step 0, so route 2 went ahead.
- **A `prepareFont` op.** The page reads one font file only when a line needs it and hands it to
  the ops worker, which finds the face by PostScript name (collections included), checks it,
  and returns a standalone TrueType face with every character it maps, plus each character's
  width. The preview's `FontFace` is made from those bytes and the same bytes are sent with the
  save, so what is shown is what is embedded. `edit` checks the font again, subsets it to the
  characters drawn and embeds it as Type0 / CIDFontType2 (Identity-H) with `/W` and `/ToUnicode`.
- **TrueType outlines only.** CFF-based OpenType fonts are refused for now (the line falls back
  to a standard font, saying why). Readers differ on CID-keyed CFF without a CMap; adding it is
  a later step if needed.
- **Variable fonts: the default instance only.** A file names only its default instance, so a
  named style such as Segoe UI Variable Bold is refused as "a style of a variable font" rather
  than embedded at the wrong weight. Instancing to a named style is a later step if needed.
- **Matching, steps 1 and 2.** Same PostScript name, full name, or family and style; then the
  stand-in table. Step 3 (ranking every installed font by widths) would read every font file
  on the device, so it waits for a measured need.
- **No Font menu override yet.** The route is chosen on its own. Choosing a standard font in the
  Font menu still switches to route 3, as any restyle does. The menu of installed fonts is a
  follow-up.
- **When route 2 applies.** The box keeps its font, weight and slant and has one line; unlike
  route 1 it may be moved or resized, since it is drawn as a new text box anyway. It is placed
  like route 3 (the standard font's ascent), so preview and file agree.
- **Lazy.** HarfBuzz (`harfbuzz-subset.wasm`, 280 KB compressed) is fetched the first time a font
  is prepared, never on page load, and the service worker doesn't precache it.



- **Extending the embedded subset:** needs the full font, which the file doesn't contain.
- **Mixing fonts inside a chain** (original glyphs where present, another font for the rest):
  looks worse than one consistent substitute.
- **Bundling open fonts (B5) instead of installed fonts:** 0.5–1 MB of download per family and
  never the original font. It could still become a fourth route later for Firefox and Safari.
- **White box over the old text:** rejected by ADR 0008. Every route removes or rewrites the old
  words for real.
- **Editing across chains, new lines, reflow:** out of scope. One chain is one line of the
  edit.

## Consequences

- Replace becomes Edit text. The standard-font result is now the last route, not the only one.
- Core reads much more about fonts and gains a second content rewrite beside removal, with its
  own verification.
- Route 2, if built, adds the first runtime dependency since launch (WebAssembly, worker only)
  and a browser permission prompt. Release 1.7 adds neither.
- Chromium users can get noticeably better results than Firefox and Safari users. The route line
  makes this visible rather than hidden.

## Resolved questions (2026-12-11)

1. **Squeeze:** offered, never automatic, floor 90% (Fit).
2. **Fonts without `fsType`:** allowed for route 1, refused for route 2 (Licences).
3. **Subsetter:** not `@pdf-lib/fontkit`; HarfBuzz `hb-subset` (WebAssembly) expected, confirmed
   in step 0 (Dependency).
4. **Label:** always "Edit text". The route line under the field sets expectations, including
   when only a standard font is possible.
