# D2 spike: edit part of a run

- Status: spike done 2026-12-15, nothing changed for users. Plan item D2 in
  [edit-next-evolution.md](edit-next-evolution.md). To be folded into that plan and ADR 0008 by
  the maintainer.
- Code (none of it used by the app): `packages/core/scripts/partial-run.ts` (the walk and the
  cut), `font-text.ts` (which text a glyph stands for), `partial-run-coverage.ts` (the
  measurement), `partial-run-check.ts` (cuts on real files, checked by rendering), and
  `packages/core/test/partial-run.test.ts` (the arithmetic, checked by rendering).

## The question

Removing one word from a long chain removes the whole chain today. Cutting glyphs out of a show
operator moves every glyph after them back by the cut glyphs' advance, unless that advance is put
back as a `TJ` number. Putting it back needs the glyph widths, and ADR 0008 kept removal
independent of widths. How often would a partial cut be exact?

## The arithmetic

A glyph moves the pen by `tx = (w0/1000 · Tfs + Tc + Tw) · Th`, with `Tw` only for the
single-byte code 32 (PDF 32000, 9.4.4). A number `n` in a `TJ` array moves it by
`tx = -n/1000 · Tfs · Th`. Set equal, `Th` (`Tz`) cancels, and each cut glyph becomes

```
n = -(w0 + 1000 · (Tc + Tw) / Tfs)
```

summed over the cut glyphs and merged with any kerning numbers next to them. So:

- **`Tz` never matters**, and **`Tc` and `Tw` are fine** as long as their values at each glyph
  are known (the walk tracks `Tc`, `Tw`, `Tf` and the operands of `"`).
- **`w0` must be the width the reader uses.** Readers position glyphs by the font dictionary's
  `/Widths` (simple fonts), `/W` and `/DW` (CID fonts), or a standard 14 font's own metrics, not
  by the embedded program. Those are exact. A simple non-standard font with no `/Widths`
  (readers fall back to the program's widths, core guesses) and a code outside `/Widths` with no
  `/MissingWidth` are not.
- **Cutting the end of a chain needs no width at all**: nothing after it in the chain moves, and
  the next chain starts from a positioning operator (the same property ADR 0008 relies on).
- Each touched show operator is rewritten as `keep + [ … ] TJ`, where `keep` is what the
  interpreter already records for the operator (`T*` for `'`, `aw Tw ac Tc T*` for `"`), and
  kept codes are written as hex strings.

## What else stops a cut

| Condition | Treatment in the measurement |
| --- | --- |
| `q`, `Q`, `gs` or an inline image inside the chain (state the walk can't follow) | not exact |
| Chain inside an `/ActualText`, `/Alt` or `/E` span that began before it | not exact |
| Some glyphs inside such a span that begins in the chain (Chromium wraps a lone no-break space this way) | exact for cuts that avoid those glyphs; counted separately |
| A glyph without text (no `/ToUnicode` and no known simple encoding) | not exact: the word can't be found |
| Ligature glyph (one code for "fi") | exact, but a cut can't split it; counted separately |
| Zero font size | not exact (the formula divides by `Tfs`) |

Only **multi-word chains** are counted (a space in the chain's text, or a `TJ` gap of at least
200/1000 em between glyphs): a one-word chain is already removed whole.

## Method

`node packages/core/scripts/partial-run-coverage.ts <folder> [--fonts]` loads each PDF, takes
every chain core can remove (as `text-coverage.ts` counts them), walks it glyph by glyph with
`readChain`, and reports per file: removable chains, multi-word chains, the share that can be cut
exactly (by chain and by glyph), pages and files where every multi-word chain is exact, and the
reasons for the rest.

`node packages/core/scripts/partial-run-check.ts <folder>` does the cut on real files. On each of
the first 5 pages it cuts up to 5 seeded random words, one per save, each from a different chain
that can be cut exactly (one font, size and spacing throughout, level, not the chain's last word,
so the rest of the line has to stay put). Words are split at space glyphs and at `TJ` gaps. It
renders the page before and after with pdf.js and requires every changed pixel to lie inside the
word's box plus 3 px, like `text-remove-check.ts` does for whole chains. A wrong advance moves
the rest of the line and shows up as pixels outside the box.

`partial-run.test.ts` checks the arithmetic independently of core: for each case it cuts a word
with `cutGlyphs`, renders the page with pdf.js, and requires it to match **pixel for pixel** (no
channel off by more than 24 at 144 dpi) the same page with that word drawn invisibly (`3 Tr`).
Cases: a word inside a `Tj` with standard-font metrics and non-zero `Tc`, `Tw` and `Tz`; a word
split across `TJ` kerning in a font whose `/Widths` differ from Helvetica's own metrics (so using
the wrong widths would show); a word in a `'` operator after a font change inside the chain; a
word in a `"` operator whose `Tw` and `Tc` apply to the cut glyphs. A negative control (cut without
putting the advance back) differs in over 50 pixels, and the cut refuses guessed widths and
chains with `q`/`Q` inside.

## Results

"Widths exact" means the advance arithmetic is exact for every glyph of the chain. "Exact" also
needs the text of every glyph, so a word can be found from the font alone.

| Corpus | Files | Removable chains | Multi-word chains | Widths exact | Exact (chains) | Pages all exact | Files all exact | Words cut, clean render diff |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| pdfTeX (arXiv 1706.03762, 1512.03385, 1810.04805) | 3 | 5,707 | 3,425 | 100% | 92.3% (1512.03385: 83.4%, 1810.04805: 96.3%, 1706.03762: 100%) | 19/43 | 1/3 | 75/75 |
| Word via Acrobat PDFMaker (NIST SP 800-63-3, W3C table) | 2 | 7,634 | 2,498 | 100% | 100% | 77/77 | 2/2 | 30/30 |
| Adobe LiveCycle Designer (IRS W-9, W-4, 1040) | 3 | 6,672 | 1,237 | 100% | 100% | 13/13 | 3/3 | 60/60 |
| Chromium print: invoice, letter, résumé, form × 7 fonts (ADR 0010 step 0 samples, made locally) | 28 | 2,190 | 369 | 100% | 100% | 27/27 | 27/27 | 120/120 (Cambria files skipped: no multi-word chain) |
| Chromium print and Microsoft Print to PDF invoices (made locally) | 2 | 20 | 16 | 100% | 100% | 2/2 | 2/2 | 10/10 |
| Repo corpus (`packages/core/fixtures/corpus`, pdf-lib, Helvetica not embedded) | 10 readable | 1,016 | 1,016 | 100% | 100% | 1,016/1,016 | 9/9 | 21/21 |
| **All** | **48** | **23,239** | **8,561** | **100%** | **96.9%** | | | **316/316** |

The ADR 0008 files are the ones listed there (re-downloaded 2026-12-15, kept outside the repo).

Observations:

- **Widths were never the problem.** Every one of 8,561 multi-word chains had a width the reader
  shares for every glyph: TeX `Type1` subsets, LiveCycle `Type1` and Word `TrueType` simple
  fonts all carry `/Widths`, and Chromium, Microsoft Print to PDF and Word's symbol fonts are
  `Type0` with `/W`. No chain had a guessed width, a code without a width, or `q`/`Q`/`gs`
  inside it.
- **Every real cut rendered clean**: 316 words cut out of chains, and no changed pixel outside a
  word's box in any of them.
- **`Tc` and `Tw` are common, and handled.** 2,858 of the ADR 0008 multi-word chains set them
  (2,483 of NIST's 2,484, all 14 in the W3C table, and many in the IRS forms and BERT). The cuts
  in those files were all clean, so the put-back advance includes them correctly on real files,
  not only in the unit tests.
- **The only misses are text, not widths.** 265 chains in two of the three arXiv papers (1512 and
  1810) mix in math glyphs from Computer Modern fonts that have no `/ToUnicode` and only a
  built-in encoding, so the script can't say which word those glyphs belong to. The cut itself
  would still be exact. The editor already takes its labels from pdf.js (which reads the glyph
  names in the font program), so a real implementation that maps pdf.js items to glyph ranges
  would probably reach these too. The paper whose fonts have `/ToUnicode` (1706.03762) was 100%.
- **`/ActualText`** stops a cut only for the glyphs it describes: Chromium wraps a lone no-break
  space in a span in 15 of its 369 multi-word chains. Cuts that avoid it are exact.
- **Ligatures:** 284 chains have a ligature glyph (281 of them in TeX: "fi", "fl"). A cut can't
  split one, but it can take a whole word that contains it.
- **Many chains don't need a partial cut at all.** 42% of the ADR 0008 removable chains and 74% of
  Chromium's are a single glyph (Cambria in Chromium is placed glyph by glyph; form labels are
  short), so B1's multi-chain removal already takes one word. Paperhold's own OCR layer places
  every word on its own, so all its chains are one word.
- The repo corpus is 1,000 identical one-line pages (`large-page-count.pdf`): it shows the
  standard-font path works, not how common it is.

**Still not measured:** LibreOffice, XeTeX/LuaTeX and InDesign/Illustrator (also missing from B4),
and OCR tools other than Paperhold's. XeTeX and LuaTeX write `Type0` fonts with `/W`, like
Chromium, so widths should again be exact. Rerun both scripts on B4's samples when they exist.

## Recommendation

**Build for a subset.** On every file measured the subset was every multi-word chain (by width) and
97% by known text:

- Offer a partial cut only when every glyph of the chain has a width the reader shares
  (`/Widths`, `/W`/`/DW`, standard 14 metrics), the walk is certain (no `q`/`Q`/`gs` inside), and
  the cut avoids `/ActualText` glyphs and doesn't split a ligature. Otherwise keep today's
  behaviour (remove the whole chain) and say why.
- A cut at the end of a chain needs no widths and can be offered for any removable chain.
- This keeps ADR 0008's property for what exists today (whole-chain removal stays independent of
  widths) and adds a width dependency only where the PDF specification makes those widths
  normative, so readers can't disagree.

What building it would take (L, as the plan says): the interpreter keeping per-glyph codes,
advances and positions (`readChain` is the prototype); `cutGlyphs` moved into
`content/remove.ts`; a verification step that re-reads the result and checks every kept glyph of
a cut chain is at its old position to within a thousandth of a point (the current
`verifyRemovals` only knows whole chains), plus the existing pdf.js text check and the render
check above; word selection in the editor mapped from pdf.js items to glyph ranges (this is
also what reaches TeX math fonts without `/ToUnicode`); fuzz `CASES` for cut chains; and an e2e
for removing one word from a line.

Dropping D2 would only make sense if B1's multi-chain removal turned out to cover most real
requests. It covers single-glyph and one-word chains (42–74% of chains above), but not a word
inside a line of body text, which is where TeX, Word and LiveCycle put most of their text.
