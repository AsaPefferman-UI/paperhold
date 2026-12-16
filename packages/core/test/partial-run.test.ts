// D2 spike: the advance arithmetic of a partial cut (packages/core/scripts/partial-run.ts).
// A page with a word cut out must render exactly like the same page with that word drawn
// invisibly (Tr 3): every other glyph stays where it was. pdf.js renders both, so the check is
// independent of core's own idea of where glyphs are.
import { PDFDict, PDFDocument, PDFName, StandardFonts } from 'pdf-lib';
import { describe, expect, it } from 'vitest';
import { readPageText, pageResources } from '../src/content/page.ts';
import { loadPdf, savePdf } from '../src/pdf.ts';
import { cutGlyphs, readChain, type Chain } from '../scripts/partial-run.ts';
import { pageTexts, renderPage } from './helpers.ts';

const enc = new TextEncoder();
const latin1 = (font: string, code: number) => String.fromCharCode(code);

/** /F1 = Helvetica as pdf-lib writes it (no /Widths); /F2 = Helvetica with odd /Widths. */
async function build(content: string): Promise<Uint8Array> {
  const doc = await PDFDocument.create();
  const ctx = doc.context;
  const helv = await doc.embedFont(StandardFonts.Helvetica);
  // Every width 600 except a few: a reader that used Helvetica's own metrics would place
  // the glyphs elsewhere, so this proves the cut uses the widths the reader uses.
  const widths = Array.from({ length: 95 }, (_, i) => (i % 7 === 0 ? 410 : 600));
  const odd = ctx.register(
    ctx.obj({
      Type: 'Font',
      Subtype: 'Type1',
      BaseFont: 'Helvetica',
      Encoding: 'WinAnsiEncoding',
      FirstChar: 32,
      LastChar: 126,
      Widths: widths,
    }),
  );
  const page = doc.addPage([400, 200]);
  page.node.set(PDFName.of('Contents'), ctx.register(ctx.flateStream(enc.encode(content))));
  page.node.set(
    PDFName.of('Resources'),
    ctx.obj({ Font: ctx.obj({ F1: helv.ref, F2: odd }) }) as PDFDict,
  );
  return doc.save({ useObjectStreams: false });
}

const textOf = (chain: Chain) => chain.glyphs.map((g) => g.text ?? '\0').join('');

/** The first chain of page 1 that shows `word` (or the first chain), walked glyph by glyph. */
async function chainOf(bytes: Uint8Array, word = '') {
  const doc = await loadPdf(bytes);
  const page = doc.getPage(0);
  const text = readPageText(page);
  const res = pageResources(page);
  const chains = text.interpretation.runs.map((r) => readChain(text.content!, r, res, latin1));
  const chain = chains.find((c) => textOf(c).includes(word)) ?? chains[0]!;
  return { doc, page, content: text.content!, chain };
}

/** Glyph range of `word` in the chain's text. */
function range(chain: Chain, word: string): [number, number] {
  const s = textOf(chain);
  const at = s.indexOf(word);
  expect(at, `"${word}" in "${s}"`).toBeGreaterThanOrEqual(0);
  return [at, at + word.length];
}

async function cut(content: string, word: string, naive = false): Promise<Uint8Array> {
  const { doc, page, content: bytes, chain } = await chainOf(await build(content), word);
  const [from, to] = range(chain, word);
  let out: Uint8Array;
  if (naive) {
    // Drop the glyphs' advance as well: what an exact cut must not do.
    const zero = { ...chain, glyphs: chain.glyphs.map((g) => ({ ...g, advance: 0 })) };
    out = cutGlyphs(bytes, zero, from, to);
  } else out = cutGlyphs(bytes, chain, from, to);
  page.node.set(PDFName.of('Contents'), doc.context.register(doc.context.flateStream(out)));
  return savePdf(doc);
}

/** Pixels that differ by more than 24 on any channel. */
async function differing(a: Uint8Array, b: Uint8Array): Promise<number> {
  const [x, y] = [await renderPage(a, 1, 2), await renderPage(b, 1, 2)];
  expect([x.width, x.height]).toEqual([y.width, y.height]);
  let n = 0;
  for (let i = 0; i < x.data.length; i += 4) {
    for (let c = 0; c < 3; c++) {
      if (Math.abs(x.data[i + c]! - y.data[i + c]!) > 24) {
        n++;
        break;
      }
    }
  }
  return n;
}

const CASES: { name: string; before: string; word: string; hidden: string }[] = [
  {
    name: 'a word inside a Tj, standard font metrics, with Tc, Tw and Tz',
    before: 'BT /F1 14 Tf 1.5 Tc 4 Tw 85 Tz 20 100 Td (Keep this word here) Tj ET',
    word: 'this ',
    hidden:
      'BT /F1 14 Tf 1.5 Tc 4 Tw 85 Tz 20 100 Td (Keep ) Tj 3 Tr (this ) Tj 0 Tr (word here) Tj ET',
  },
  {
    name: 'a word across TJ kerning, font /Widths unlike the standard metrics',
    before:
      'BT /F2 12 Tf 0.7 Tc 2 Tw 110 Tz 20 100 Td [(Hello) -120 (big wo) 35 (rld) 60 ( again)] TJ ( tail) Tj ET',
    word: 'big world',
    hidden:
      'BT /F2 12 Tf 0.7 Tc 2 Tw 110 Tz 20 100 Td [(Hello) -120] TJ 3 Tr [(big wo) 35 (rld)] TJ 0 Tr [60 ( again)] TJ ( tail) Tj ET',
  },
  {
    name: "a word in a ' operator after a font change inside the chain",
    before:
      "BT /F1 12 Tf 14 TL 20 120 Td (first line) Tj (second line ends) ' /F2 9 Tf ( small) Tj ET",
    word: 'line ',
    hidden:
      "BT /F1 12 Tf 14 TL 20 120 Td (first line) Tj (second ) ' 3 Tr (line ) Tj 0 Tr (ends) Tj /F2 9 Tf ( small) Tj ET",
  },
  {
    name: 'a word in a " operator, whose Tw and Tc apply to the cut glyphs',
    before: 'BT /F2 11 Tf 13 TL 20 120 Td (top) Tj 6 0.8 (spaced out words) " ET',
    word: 'out ',
    hidden:
      'BT /F2 11 Tf 13 TL 20 120 Td (top) Tj 6 0.8 (spaced ) " 3 Tr (out ) Tj 0 Tr (words) Tj ET',
  },
];

describe('D2 spike: partial cut of a chain', () => {
  for (const c of CASES) {
    it(`keeps every other glyph in place: ${c.name}`, async () => {
      const after = await cut(c.before, c.word);
      const expected = await build(c.hidden);
      expect(await differing(after, expected)).toBe(0);
      // And the cut is visible: the word is gone compared with the original.
      expect(await differing(after, await build(c.before))).toBeGreaterThan(0);
      // pdf.js reads the word one time fewer than before.
      const count = async (b: Uint8Array) =>
        (await pageTexts(b))[0]!.replace(/\s+/g, '').split(c.word.replace(/\s+/g, '')).length;
      expect(await count(after)).toBe((await count(await build(c.before))) - 1);
    });
  }

  it('without the advance put back, the glyphs after the cut move (negative control)', async () => {
    const c = CASES[1]!;
    const naive = await cut(c.before, c.word, true);
    expect(await differing(naive, await build(c.hidden))).toBeGreaterThan(50);
  });

  it('refuses glyphs whose width the reader may not share', async () => {
    // A non-standard simple font with no /Widths: readers use the font program's own widths.
    const doc = await PDFDocument.create();
    const ctx = doc.context;
    const guess = ctx.register(
      ctx.obj({
        Type: 'Font',
        Subtype: 'TrueType',
        BaseFont: 'SomeFont',
        Encoding: 'WinAnsiEncoding',
      }),
    );
    const page = doc.addPage([400, 200]);
    page.node.set(
      PDFName.of('Contents'),
      ctx.register(ctx.flateStream(enc.encode('BT /G 12 Tf 20 100 Td (abc def) Tj ET'))),
    );
    page.node.set(PDFName.of('Resources'), ctx.obj({ Font: ctx.obj({ G: guess }) }) as PDFDict);
    const { content, chain } = await chainOf(await doc.save());
    expect(chain.glyphs.every((g) => !g.exactWidth)).toBe(true);
    expect(() => cutGlyphs(content, chain, 0, 3)).toThrow(/exact width/);
  });

  it('stops at state it cannot follow inside a chain', async () => {
    const { chain } = await chainOf(await build('BT /F1 12 Tf 20 100 Td (one) Tj q (two) Tj Q ET'));
    expect(chain.problem).toBe('state');
  });
});
