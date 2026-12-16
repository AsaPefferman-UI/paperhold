# D2 spike: edit part of a run

- Status: spike done 2026-12-15, nothing changed for users. Plan item D2 in
  [edit-next-evolution.md](edit-next-evolution.md). To be folded into that plan and ADR 0008 by
  the maintainer.
- Code: `packages/core/scripts/partial-run.ts` (the walk and the cut, not used by the app),
  `packages/core/scripts/partial-run-coverage.ts` (the measurement),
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

| Corpus | Files | Removable chains | Multi-word chains | Exact (chains) | Exact (glyphs) | Pages all exact | Files all exact |
| --- | --- | --- | --- | --- | --- | --- | --- |
| Repo corpus (`packages/core/fixtures/corpus`, pdf-lib, Helvetica not embedded) | 10 readable | 1,016 | 1,016 | 100% | 100% | 1,016/1,016 | 9/9 |
| Chromium print: invoice, letter, résumé, form × 7 fonts (ADR 0010 step 0 samples, made locally) | 28 | 2,190 | 369 | 100% | 100% | 27/27 | 27/27 |
| Chromium print and Microsoft Print to PDF invoices (made locally) | 2 | 20 | 16 | 100% | 100% | 2/2 | 2/2 |

Observations:

- **Widths were never the problem.** Every font was either a standard 14 font (pdf-lib) or a
  `Type0` Identity-H font with `/W` and a `/ToUnicode` map (Chromium, Microsoft Print to PDF).
  No chain had a guessed width, a code without a width, or state inside it.
- The only thing that stopped a cut was `/ActualText`, and only for the glyph it describes:
  Chromium wraps a lone no-break space in a span in 15 of the 369 multi-word chains. Cuts that
  avoid it are exact. 3 chains had a ligature glyph.
- **None of these producers used `Tc`, `Tw` or `Tz`** on a multi-word chain, so that part of the
  arithmetic is proved only by the unit tests.
- **Many chains don't need a partial cut at all.** In Chromium output 1,612 of 2,190 removable
  chains (74%) are a single glyph: Cambria text is placed glyph by glyph, so a word is several
  chains and B1's multi-chain removal already takes it. Paperhold's own OCR layer places every
  word on its own, so its chains are all one word.
- The repo corpus is 1,000 identical one-line pages (`large-page-count.pdf`): it shows the
  standard-font path works, not how common it is.

**Not measured:** pdfTeX, Word (PDFMaker), LiveCycle and the other downloaded files of ADR 0008,
and LibreOffice, XeTeX, InDesign (also missing from B4). These are the producers that write
`TJ` kerning, simple embedded fonts with custom encodings, and `Tc`/`Tw`. The ADR 0008 files are
no longer on disk and re-downloading them was waiting on the maintainer's OK when this was
written; the command above runs on them unchanged. What we expect, to be confirmed: pdfTeX and
Word write `/Widths` for every simple font, so widths should stay exact; the risk is text that
can't be found (TeX Type 1 fonts with no `/ToUnicode` and glyph-name encodings, which the script
reads only for common glyph names).

## Recommendation

**Build for a subset**, once the ADR 0008 producers have been measured:

- Offer a partial cut only when every glyph of the chain has a width the reader shares
  (`/Widths`, `/W`/`/DW`, standard 14 metrics), the walk is certain (no `q`/`Q`/`gs` inside), and
  the cut avoids `/ActualText` glyphs and doesn't split a ligature. Otherwise keep today's
  behaviour (remove the whole chain) and say why. On every file measured that subset was all
  multi-word chains.
- A cut at the end of a chain needs no widths and can be offered for any removable chain.
- This keeps ADR 0008's property for what exists today (whole-chain removal stays independent of
  widths) and adds a width dependency only where the PDF specification makes those widths
  normative, so readers can't disagree.

What building it would take (L, as the plan says): the interpreter keeping per-glyph codes,
advances and positions (`readChain` is the prototype); `cutGlyphs` moved into
`content/remove.ts`; a verification step that re-reads the result and checks every kept glyph of
a cut chain is at its old position to within a thousandth of a point (the current
`verifyRemovals` only knows whole chains), plus the existing pdf.js text check; word selection in
the editor mapped from pdf.js items to glyph ranges; fuzz `CASES` for cut chains; and an e2e for
removing one word from a line. If the ADR 0008 producers show that text often can't be found
(TeX without `/ToUnicode`), a cut at the end of a chain plus whole-chain removal may be all that
is worth building, and D2 should be dropped.
