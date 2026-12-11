# Editing existing text in place: feasibility

- Status: discussion only, nothing built. Written 2026-12-09. Owner chose 2026-12-10: both
  routes behind one "Edit text" action, drafted as ADR 0010 (`docs/adr/0010-edit-text.md`).
- Related: ADR 0008 (Edit PDF), ADR 0009 (Redact area), `docs/plans/edit-next-evolution.md`
  (B5 fonts, D2 partial runs; "editing text in its original embedded font" is listed there as a
  non-goal, so going ahead needs that line changed and an ADR).

> Decisions taken from this note: ADR 0010 (accepted 2026-12-11). Where this note and the ADR
> differ (subsetter, squeeze, route 2 being conditional), the ADR wins.

## The question

Today, Replace removes a chain for real and draws a new text box in the closest standard font
(Helvetica, Times or Courier). Could we change the words *in the original font*, so the edited
line looks like the rest of the page?

## Short answer

Feasible for one narrow case. Often it would not work, and when it doesn't we have to say so.

- **Possible:** change the words of one chain (a run of show operators between two
  positioning operators), keeping its font, size, colour and position, **when every new
  character already has a glyph in the font in the file**. The content-stream work is
  the same splice that removal already does, and the result can be checked the same way.
- **Not possible without a new font:** any character the embedded subset lacks. Embedded fonts
  are almost always *subsets* that hold only the characters the document uses (often per page).
- **The standard-14 case** (Helvetica etc., not embedded, WinAnsi) works for any Latin text.
  But modern producers rarely write it. pdf-lib and old generators do, and so do all of our
  fixtures.

## Evidence

### 1. What core knows about a font today

`readFont` (`packages/core/src/content/page.ts:283`) reads the subtype, the encoding (only
enough to accept Identity-H and refuse vertical or other CMaps), widths (`/Widths`, `/W`, `/DW`,
standard-font AFM widths as fallback, a `guessed` flag otherwise), ascent/descent, and
family/bold/italic guessed from the name and flags. It does **not** keep:

- the font's resource name or object (the interpreter has `state.font` but `Run` doesn't carry
  it out);
- `/ToUnicode`, `/Differences` or any code→Unicode map (pdf.js supplies the labels);
- the embedded program (`FontFile`/`FontFile2`/`FontFile3` + subtype) or the subset prefix
  (only stripped for name matching);
- which glyphs the subset holds; the OS/2 `fsType` embedding permissions.

So every field in-place editing needs is in the file, and core already resolves the font
dictionary per operator. Adding these fields is plumbing, not research.

### 2. Repo fixtures don't cover the hard case

A throwaway, read-only script (scratchpad only, not in the repo) listed the fonts of every
file in `packages/core/fixtures/corpus`. **Every** one is `/Type1 /Helvetica`, not embedded,
WinAnsi, no ToUnicode, no widths: pdf-lib output. Tests that build embedded or Type0 fonts do it
by hand. They prove the parser is robust, not that real files can be edited.

### 3. A real subset (Chromium/Edge print to PDF, made locally)

One HTML page with Georgia, Arial (regular/bold/italic) and Segoe UI, printed with headless
Edge:

| Font | Kind | Characters the subset can show (from ToUnicode) |
| --- | --- | --- |
| `AAAAAA+Georgia` | Type0, Identity-H, TrueType (`FontFile2`), CIDToGIDMap Identity | `` $,.01245:Iacefilnotv—`` |
| `CAAAAA+ArialMT` | same | `` .adentx`` |
| `BAAAAA+Arial-BoldMT` | same | `` ABadilor`` |
| `DAAAAA+Arial-ItalicMT` | same | `acilt` |
| `EAAAAA+SegoeUI` | same | `` ISUegilno`` |

The source line was "Invoice 2024 total: $1,250.00 — office fi ffl". In the original font,
"$1,250.00" → "$1,240.00" is possible, but "$1,300.00" is not (no `3`). Neither is
"Invoice 2026" (no `6`), nor any capital other than `I`. Bold
Arial can't spell "Total". That is the normal picture: a subset holds what the page used, and
little else. A long document gives a bigger set, but each style is subset separately, and the
characters people want to fix (a digit, a name, a capital) are the ones most likely to be missing.

Other observations from the same file:

- Chromium writes one `Tj` per chain with `Td` between styles (no kerning in `TJ`). Word,
  LibreOffice and TeX use `TJ` with kerning numbers, which a rewrite would drop or recompute.
- Ligatures were not formed here ("fi" was `f` + `i`). Producers that form them map one code to
  "fi" in ToUnicode, so the reverse map must treat such codes as unusable for single letters.
- Each subset file was 7–11 KB. Editing in place adds no font data.

### 4. Width changes don't move other text

A chain ends at the next positioning operator, and `Td`, `TD`, `T*`, `'` and `"` all work from
the *line* matrix, not from where the last glyph ended. So a rewritten chain that is wider or
narrower **never moves any other text**. It can only overlap what follows on the same line, or
leave a gap. This is the same property that makes removal independent of widths (ADR 0008).

## Options

| | What the user gets | Cost | Main risk |
| --- | --- | --- | --- |
| **A. Do nothing** (today's Replace) | New text in the closest standard font, Latin only | none | looks different from the line around it |
| **B. In place when the glyphs exist, else today's Replace** | Original look when the subset has every new character; otherwise an honest message and the standard-font Replace | M: reverse maps, a chain rewrite, a fit rule, editor messages; no dependency | users find the limit confusing ("why can I type 4 but not 3?") |
| **C. B plus a standard font for missing characters only** | Mixed fonts inside one word | M+ | looks worse than A; reject |
| **D. Extend the embedded subset** | Any character | XL: needs the full font, which the file doesn't contain | impossible in general; reject |
| **E. B5 (embed an open font) as the fallback** | Better fallback for non-Latin and closer metrics | L, one dependency, ~0.5–1 MB lazy font | already deferred by the owner |
| **F. Best-matching installed font** (below) | Remove the old text, draw the new text in the user's own copy of the closest font, embedded as a subset | L, the same dependency as E, no font download | Chromium only; the original font may not be installed |

## Option F: use a font installed on the user's computer

Added 2026-12-10 at the owner's request. The idea: find the installed font that best matches
the text's font, suggest it, and on save remove the old text (true removal, as today) and draw
the new text in that font. This is Replace with a much better font, not in-place editing. It
works for any character the installed font has.

### Can a web page read installed fonts?

- **Listing and reading font files:** the Local Font Access API (`window.queryLocalFonts()`)
  returns each font's PostScript name, full name, family and style, and `blob()` gives the
  font file's bytes. It is in **desktop Chrome and Edge only** (not Firefox, not Safari, not
  mobile). It needs a user gesture and shows a browser permission prompt. Our
  `Permissions-Policy` (`apps/web/security-headers.ts`) doesn't block it (`local-fonts`
  defaults to same-origin).
- **Everywhere else:** a page can only *render* an installed font by name (CSS `local()`), or
  guess whether it exists by measuring text. Neither gives the bytes, and the PDF needs the bytes
  to embed the font. So Firefox and Safari users would keep today's standard-font Replace (or
  E's bundled fonts, if that is ever built).

### Matching

In order of confidence:

1. **Same name.** Take the PDF's `BaseFont` without the subset prefix (`AAAAAA+Georgia` →
   `Georgia`, `CAAAAA+ArialMT` → `ArialMT`) and compare it with each font's PostScript name, then
   its full and family name. Files made on a machine like the user's often match exactly. All
   five fonts in the Edge test file above are installed here under those exact PostScript names.
2. **Known substitutes:** a short table, e.g. Helvetica → Arial, Times → Times New Roman,
   Calibri → Carlito, Cambria → Caladea (Carlito and Caladea have Calibri's and Cambria's
   metrics).
3. **Closest metrics.** For the characters the run draws (codes → Unicode via ToUnicode), compare
   the PDF's widths with each candidate's advance widths. Add bold, italic, serif and mono from
   the descriptor flags. Rank, show the top three with a sample of the run's own words, and let
   the user pick.

The editor would say how good the match is, e.g. "Same font as the original (Georgia)" or
"Closest installed font: Arial (the original was Helvetica Neue)", so nobody believes a
substitute is the original.

### Saving

- The page sends the chosen font's bytes to the worker. Core embeds a **subset** (only the
  glyphs typed) with `@pdf-lib/fontkit` and draws the replacement at the old chain's baseline,
  size and colour. The old chain goes through the existing removal path and checks.
- The preview uses a `FontFace` made from the same bytes, so the editor shows exactly what will
  be saved (the parity B5 asked for, at no download cost).
- It combines with B: if the original subset has every new character, edit in place (no new
  font). Otherwise offer the installed font, and last of all a standard font.

### Licences

Embedding a font the user has into the user's own document is what Word and Acrobat do, but the
font's embedding flags still apply. A throwaway read of `OS/2.fsType` on 16 common Windows
fonts (Arial, Arial Bold, Georgia, Times New Roman, Calibri, Cambria, Segoe UI, Verdana, Tahoma,
Consolas, Courier New, Microsoft YaHei, Yu Gothic, Segoe UI Emoji, Comic Sans, Impact) found
`0x0008` (**Editable embedding**) on every one, which explicitly allows this. Rules: refuse
Restricted (bit 1) and Preview & Print (bit 2) fonts. Respect "no subsetting" (bit 8) by
refusing (embedding a whole CJK font is 10–20 MB). Refuse bitmap-only (bit 9). Mac and Adobe
fonts vary, so the check matters. Paperhold ships no fonts, so there are no font notices to add.

### Costs and risks

- **Dependency:** `@pdf-lib/fontkit` 1.1.1, MIT (on the allowlist), last published April 2022,
  4.3 MB unpacked. It would load lazily in the worker only (the UI entry still doesn't import
  pdf-lib), and needs an ADR 0002 review, fuzz cases for hostile font bytes, and limits (font
  file size, glyph count). The font comes from the user's system, but a font file is still
  untrusted input to a parser.
- **Privacy:** the font list is a fingerprinting surface. It stays on the device, nothing is
  sent, and the browser asks first. The saved PDF names the font and holds a subset of it.
  The threat model gains a line.
- **Not the original:** with a substitute, the edited words can still look different. The
  label above says so.
- **Two code paths:** Chromium users get installed fonts; others get standard fonts. Tests need
  both, and Playwright can't grant `local-fonts` in WebKit, so e2e would feed font bytes through
  a test hook.
- **File size:** a Latin subset is usually 10–40 KB per font and style.

## Recommendation: a small first step (B, narrowed)

**"Edit in place" for one chain, offered only when it will work.**

Scope:

1. **Fonts accepted:** standard-14 not embedded (WinAnsi/Standard encoding, no `/Differences`),
   simple TrueType/Type1/CFF with `/Widths`, and Type0 Identity-H with `/W`. Refuse everything
   ADR 0008 already refuses (Type 3, vertical, other CMaps, clipping modes, ActualText groups,
   tagged alt text).
2. **Reverse map:** build Unicode → code from `/ToUnicode` (bfchar/bfrange) and, for simple
   fonts, the encoding plus `/Differences` and glyph names. Usable only where the mapping is
   one code ↔ one character. Codes that map to several characters (ligatures), characters
   that several codes map to (duplicates, usually the same letter in different glyph forms) and
   private-use mappings make that character **unavailable**, not guessed.
3. **Glyph presence:** a character is available if the reverse map has it *and* the code has a
   non-zero width. For subsets that's conservative: ToUnicode lists only glyphs that were used.
   Reading the font program (sfnt `loca`/`glyf`, CFF charset) would be exact, but it needs a
   font parser. Leave it out of the first step.
4. **The rewrite:** replace the chain's show operators with one `Tj` of the new codes (same
   `Tf`, matrix and colour, since none of those operators are touched). Kerning numbers from
   the old `TJ` are dropped, which is exact by the widths but loses the producer's tweaks. The
   splice, the single new content stream, `/Thumb`/`/PieceInfo` dropping and the unreachable
   sweep are the existing removal path.
5. **Fit:** measure with the font's own widths, plus `Tc`/`Tw`/`Tz` from interpreter state.
   If the new text is wider than the old, squeeze it with `Tz` down to 90% (set before the
   `Tj`, restored after, both inside `BT…ET`). Past that, warn, as the fit warning does today.
   No reflow of other chains.
6. **Verification:** the edited chain counts as removed in `verifyRemovals` (its old operator
   bytes must be gone from every stream). The new chain is checked by re-interpreting it: same
   font resource, matrix and size, and the codes we wrote. The editor's pdf.js check expects
   the *new* string at the chain's position and the old one nowhere in that box.

What the user sees:

- With "Existing text" on, a chain whose font allows it gets **Edit in place** next to Remove
  and Replace. Choosing it opens an inline field over the line, in the browser's closest font
  (pdf.js has no way to give us the subset as a web font without an extra parse, so the preview
  font is approximate, like Replace today). Result shows the real saved file.
- As the user types, characters the subset lacks are flagged. The live flag already exists
  for the standard fonts, so this reuses that UI: "This font in the file only has the characters
  used in the document. ‘3’ isn't one of them. Replace in a standard font instead?" with that
  button.
- If the font is refused outright, Edit in place isn't offered and the reason is in the run's
  settings, like Remove's reasons.

What it refuses (said in the UI and docs):

- characters not in the subset; new lines; edits spanning several chains or several fonts;
  rotated or skewed text (first step: level text only, as Replace);
- Type 3, vertical, non-Identity CMaps, `/Differences` that can't be mapped, ligature-only or
  duplicate mappings, fonts whose `fsType` forbids editing (see licences);
- anything that removal already refuses.

## Risks

- **Glyphs that don't match their Unicode.** ToUnicode can be wrong. Producers sometimes map
  glyphs to the wrong characters or leave it out, and a hostile file can lie. Then re-encoded
  text would *show* different letters than the user typed. Mitigations: one-to-one mappings
  only; no ToUnicode in a non-standard font means no in-place edit. Possibly add a render check
  in the editor that compares pdf.js text of the result with what was typed. That only proves
  ToUnicode is consistent, not that the glyphs look right, so the honest line is "the saved
  file shows these glyphs; check Result."
- **Ligatures and kerning:** handled by refusal and by dropping kerning (above). Spacing in TeX
  and InDesign output may look slightly looser in the edited chain.
- **Type 3 and vertical text:** refused, as for removal.
- **Privacy:** the old string bytes go the same way removed text goes, checked by
  `verifyRemovals`. Known gap, already in ADR 0008's notice: the subset keeps the glyph shapes
  (and ToUnicode entries) of characters that are no longer used. Editing in place keeps the
  whole old subset, so "Smith" → "Jones" leaves the glyphs S, m, i, t, h in the font. Those are
  letters, not words, but the notice must keep saying it. Changing the ToUnicode or font program
  is out of scope.
- **File size:** unchanged (no new font). The content stream grows by a few bytes.
- **Licences:** we reuse a font *already embedded in the user's file* to show more of its own
  glyphs, on the user's device. Nothing is distributed by us. Embedding permissions still apply:
  TrueType/OpenType `OS/2.fsType` bit 2 (Preview & Print) means documents using the font are
  meant to be read-only, and bit 1 (Restricted) means it should not be embedded at all.
  Acrobat refuses to edit with such fonts. We should read `fsType` (a small sfnt table read, no
  dependency) and refuse those. Bare CFF and Type 1 programs have no `fsType`. Whether to allow
  them is a decision for the owner.
- **Expectations:** "Edit in place" invites word-processor expectations (reflow, new lines,
  any character). The coverage limit has to be visible before typing, not after.

## How to size it before committing

Measure first, ship second. On the ADR 0008 corpus plus LibreOffice and Word samples: for each
chain, how much of the page's text could be re-typed with its own subset? Proxy: share of
`[0-9A-Za-z]` available per font. For realistic edits (change one digit, a date, a name), how
often would every character be available? If the answer is "rarely", option A plus B5 is the
better spend.

## Decisions for the owner

1. **Is this worth doing at all**, given that many edits will hit missing glyphs? Or would B5
   (an embedded open font as a better fallback) give more for the effort?
2. If yes: **measure first** (corpus coverage script, throwaway) before an ADR?
3. **Scope of the first step:** one chain, level text, no new lines, standard-14 plus
   ToUnicode-mapped subsets. Is that acceptable?
4. **Fit rule:** squeeze with `Tz` to a floor (90%?), or never change spacing and only warn?
5. **Fonts with no `fsType`** (bare CFF/Type 1): allow, or refuse with the restricted TrueType
   fonts?
6. **Option F (installed fonts):** acceptable as Chromium-only, with standard fonts elsewhere?
   Is `@pdf-lib/fontkit` (unmaintained since 2022) acceptable, or should a maintained subsetter
   be evaluated first?
7. **Order:** F first (works for any character in the installed font, more often useful),
   B first (no dependency), or both behind one "Edit text" action that picks the best route?
8. **Lift the non-goal** in `edit-next-evolution.md` §4 ("editing text in its original embedded
   font") through a new ADR (would be 0010).
