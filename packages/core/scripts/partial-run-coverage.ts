// D2 spike (edit-next-evolution.md): how often could part of a text chain be cut out exactly?
// For every PDF in a folder, every chain core can remove (as text-coverage.ts counts them) is
// walked glyph by glyph (partial-run.ts). A chain can be cut exactly when the walk is certain
// (no q, Q or gs inside it, a font, a non-zero size), it isn't inside /ActualText, every glyph
// has the width readers use (/Widths, /W and /DW, or a standard 14 font's metrics; not guessed),
// and the font says which text each glyph is (ToUnicode or a known simple encoding), so a word
// can be found in it. Tc, Tw and Tz don't stop it: Tc and Tw go into the put-back advance and Tz
// cancels out. Only chains of more than one word need a partial cut; those are the ones counted.
// Usage: node packages/core/scripts/partial-run-coverage.ts <folder> [--fonts]
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  PDFArray,
  PDFDict,
  PDFName,
  PDFNumber,
  PDFRef,
  PDFStream,
  type PDFContext,
  type PDFObject,
} from 'pdf-lib';
import { parseToUnicode } from '../src/content/fontmap.ts';
import { decodeStream, pageResources, readPageText } from '../src/content/page.ts';
import { loadPdf } from '../src/pdf.ts';
import { readChain, type Chain } from './partial-run.ts';

const dir = process.argv[2];
const listFonts = process.argv.includes('--fonts');
if (!dir) throw new Error('Usage: partial-run-coverage.ts <folder> [--fonts]');

/** A TJ number at least this far back (thousandths of the font size) is a word gap. */
const WORD_GAP = 200;

type Reason =
  | 'state in the chain'
  | 'inside /ActualText'
  | 'guessed widths'
  | 'code without a width'
  | 'text of a glyph unknown';

const lookup = (ctx: PDFContext, v: PDFObject | undefined) =>
  v instanceof PDFRef ? ctx.lookup(v) : v;
const dictOf = (ctx: PDFContext, v: PDFObject | undefined) => {
  const o = lookup(ctx, v);
  return o instanceof PDFDict ? o : o instanceof PDFStream ? o.dict : undefined;
};
const nameOf = (ctx: PDFContext, v: PDFObject | undefined) => {
  const o = lookup(ctx, v);
  return o instanceof PDFName ? o.decodeText() : undefined;
};

/** Glyph names we can read without a glyph list: enough to tell whether Differences is plain. */
const GLYPH_NAMES: Record<string, string> = {
  space: ' ',
  period: '.',
  comma: ',',
  hyphen: '-',
  colon: ':',
  semicolon: ';',
  zero: '0',
  one: '1',
  two: '2',
  three: '3',
  four: '4',
  five: '5',
  six: '6',
  seven: '7',
  eight: '8',
  nine: '9',
  parenleft: '(',
  parenright: ')',
  quoteright: '’',
  quoteleft: '‘',
  slash: '/',
  question: '?',
  exclam: '!',
  ampersand: '&',
  percent: '%',
  dollar: '$',
  quotedbl: '"',
  quotesingle: "'",
  at: '@',
  numbersign: '#',
  asterisk: '*',
  plus: '+',
  equal: '=',
  fi: 'fi',
  fl: 'fl',
  ff: 'ff',
  ffi: 'ffi',
  ffl: 'ffl',
  endash: '–',
  emdash: '—',
};
const glyphName = (n: string) =>
  /^[A-Za-z]$/.test(n)
    ? n
    : /^uni[0-9A-F]{4}$/.test(n)
      ? String.fromCharCode(parseInt(n.slice(3), 16))
      : GLYPH_NAMES[n];

const STANDARD = /^(times|helvetica|courier|arial|timesnewroman)/i;

interface FontText {
  kind: 'ToUnicode' | 'encoding' | 'none';
  map: (code: number) => string | undefined;
}

/** What text a font's codes stand for, as far as this script can tell. */
function fontText(ctx: PDFContext, dict: PDFDict | undefined): FontText {
  if (!dict) return { kind: 'none', map: () => undefined };
  const subtype = nameOf(ctx, dict.get(PDFName.of('Subtype')));
  const tu = lookup(ctx, dict.get(PDFName.of('ToUnicode')));
  if (tu instanceof PDFStream) {
    const bytes = decodeStream(ctx, tu, 1 << 20);
    if (typeof bytes !== 'string') {
      const m = parseToUnicode(bytes, subtype === 'Type0' ? 2 : 1);
      return { kind: 'ToUnicode', map: (c) => m.get(c) };
    }
  }
  if (subtype === 'Type0' || subtype === 'Type3') return { kind: 'none', map: () => undefined };
  const base = (nameOf(ctx, dict.get(PDFName.of('BaseFont'))) ?? '').replace(/^[A-Z]{6}\+/, '');
  const descriptor = dictOf(ctx, dict.get(PDFName.of('FontDescriptor')));
  const flagsObj = lookup(ctx, descriptor?.get(PDFName.of('Flags')));
  const flags = flagsObj instanceof PDFNumber ? flagsObj.asNumber() : 0;
  const encObj = lookup(ctx, dict.get(PDFName.of('Encoding')));
  const encDict = encObj instanceof PDFDict ? encObj : undefined;
  const encName =
    encObj instanceof PDFName
      ? encObj.decodeText()
      : encDict
        ? nameOf(ctx, encDict.get(PDFName.of('BaseEncoding')))
        : undefined;
  // Symbolic fonts with no encoding use the program's own built-in encoding: unknown here.
  const symbolic = (flags & 4) !== 0 && !(flags & 32);
  if (!encObj && (symbolic || !STANDARD.test(base))) return { kind: 'none', map: () => undefined };
  const decoder = new TextDecoder(encName === 'MacRomanEncoding' ? 'macintosh' : 'windows-1252');
  const differences = new Map<number, string | undefined>();
  const diff = lookup(ctx, encDict?.get(PDFName.of('Differences')));
  if (diff instanceof PDFArray) {
    let code = 0;
    for (let i = 0; i < diff.size(); i++) {
      const v = lookup(ctx, diff.get(i));
      if (v instanceof PDFName) differences.set(code++, glyphName(v.decodeText()));
      else if (v instanceof PDFNumber) code = v.asNumber();
    }
  }
  return {
    kind: 'encoding',
    map: (c) => {
      if (differences.has(c)) return differences.get(c);
      if (c < 32 || c === 127) return undefined;
      // StandardEncoding (no /Encoding on a standard font) is ASCII below 127 except the quotes.
      if (!encName && c >= 128) return undefined;
      return decoder.decode(new Uint8Array([c]));
    },
  };
}

interface Row {
  file: string;
  pages: number;
  chains: number;
  multi: number;
  exact: number;
  multiGlyphs: number;
  exactGlyphs: number;
  /** Pages with at least one multi-word chain, and those where every such chain is exact. */
  pagesWithMulti: number;
  pagesExact: number;
  /** Multi-word chains that use Tc, Tw or Tz (handled, counted to show it matters). */
  spacing: number;
  /** Multi-word chains with a ligature glyph (one code for several letters). */
  ligature: number;
  /** Exact chains with some glyphs in an /ActualText span (only those glyphs can't be cut). */
  partSpan: number;
  /** Removable chains of one glyph (each glyph placed on its own: whole-chain removal suffices). */
  single: number;
  why: Map<Reason, number>;
  fonts: Map<string, string>;
  error?: string;
}

const bump = <K>(m: Map<K, number>, k: K, by = 1) => m.set(k, (m.get(k) ?? 0) + by);

function judge(chain: Chain, inActualText: boolean): Reason | null {
  if (chain.problem) return 'state in the chain';
  // In a span that began before the chain: every glyph is described by it.
  if (inActualText && !chain.glyphs.some((g) => g.inSpan)) return 'inside /ActualText';
  if (chain.glyphs.some((g) => !g.exactWidth && Number.isFinite(g.width))) return 'guessed widths';
  if (chain.glyphs.some((g) => !g.exactWidth)) return 'code without a width';
  if (chain.glyphs.some((g) => g.text === undefined || g.text === ''))
    return 'text of a glyph unknown';
  return null;
}

const multiWord = (chain: Chain) => {
  const text = chain.glyphs
    .map((g) => g.text ?? 'x')
    .join('')
    .trim();
  if (/\s/.test(text)) return true;
  return chain.ops.some((op) =>
    op.items.some(
      (it, i) => typeof it === 'number' && it <= -WORD_GAP && i > 0 && i < op.items.length - 1,
    ),
  );
};

const rows: Row[] = [];
for (const name of readdirSync(dir)
  .filter((f) => f.toLowerCase().endsWith('.pdf'))
  .sort()) {
  const row: Row = {
    file: name,
    pages: 0,
    chains: 0,
    multi: 0,
    exact: 0,
    multiGlyphs: 0,
    exactGlyphs: 0,
    pagesWithMulti: 0,
    pagesExact: 0,
    spacing: 0,
    ligature: 0,
    partSpan: 0,
    single: 0,
    why: new Map(),
    fonts: new Map(),
  };
  rows.push(row);
  try {
    const doc = await loadPdf(new Uint8Array(readFileSync(join(dir, name))));
    const ctx = doc.context;
    for (const page of doc.getPages()) {
      row.pages++;
      const text = readPageText(page);
      if (!text.content) continue;
      const res = pageResources(page);
      const fontDicts = dictOf(ctx, page.node.Resources()?.get(PDFName.of('Font')));
      const texts = new Map<string, FontText>();
      const textFor = (n: string) => {
        let t = texts.get(n);
        if (!t) {
          const d = dictOf(ctx, fontDicts?.get(PDFName.of(n)));
          t = fontText(ctx, d);
          texts.set(n, t);
          if (d) {
            const info = res.font(n);
            const fname = nameOf(ctx, d.get(PDFName.of('BaseFont'))) ?? n;
            const widths = d.has(PDFName.of('Widths'))
              ? '/Widths'
              : nameOf(ctx, d.get(PDFName.of('Subtype'))) === 'Type0'
                ? '/W'
                : info?.guessed
                  ? 'guessed'
                  : 'standard metrics';
            row.fonts.set(
              fname,
              `${nameOf(ctx, d.get(PDFName.of('Subtype')))}, ${widths}, text: ${t.kind}`,
            );
          }
        }
        return t;
      };
      let multiHere = 0;
      let exactHere = 0;
      for (const run of text.interpretation.runs) {
        if (run.refuse !== null) continue;
        row.chains++;
        if (run.glyphs === 1) row.single++;
        const chain = readChain(text.content, run, res, (f, c) => textFor(f).map(c));
        if (!multiWord(chain)) continue;
        row.multi++;
        multiHere++;
        row.multiGlyphs += chain.glyphs.length;
        if (run.charSpacing !== 0 || run.wordSpacing !== 0 || run.scale !== 1 || !run.uniform)
          row.spacing++;
        if (chain.glyphs.some((g) => (g.text ?? '').length > 1)) row.ligature++;
        const why = judge(chain, run.spans.length > 0);
        if (why) bump(row.why, why);
        else {
          row.exact++;
          exactHere++;
          if (chain.glyphs.some((g) => g.inSpan)) row.partSpan++;
          row.exactGlyphs += chain.glyphs.length;
        }
      }
      if (multiHere > 0) {
        row.pagesWithMulti++;
        if (exactHere === multiHere) row.pagesExact++;
      }
    }
  } catch (e) {
    row.error = String(e).slice(0, 80);
  }
}

const pct = (a: number, b: number) => (b === 0 ? '-' : `${((100 * a) / b).toFixed(1)}%`);
console.info(
  '| File | Pages | Removable chains | Multi-word | Exact (chains) | Exact (glyphs) | Pages all exact | Uses Tc/Tw/Tz | Not exact, by reason |',
);
console.info('| --- | --- | --- | --- | --- | --- | --- | --- | --- |');
const total = {
  pages: 0,
  chains: 0,
  multi: 0,
  exact: 0,
  mg: 0,
  eg: 0,
  pm: 0,
  pe: 0,
  sp: 0,
  lig: 0,
  ps: 0,
  single: 0,
  files: 0,
  filesExact: 0,
  why: new Map<Reason, number>(),
};
for (const r of rows) {
  total.pages += r.pages;
  total.chains += r.chains;
  total.multi += r.multi;
  total.exact += r.exact;
  total.mg += r.multiGlyphs;
  total.eg += r.exactGlyphs;
  total.pm += r.pagesWithMulti;
  total.pe += r.pagesExact;
  total.sp += r.spacing;
  total.lig += r.ligature;
  total.ps += r.partSpan;
  total.single += r.single;
  if (r.multi > 0) {
    total.files++;
    if (r.exact === r.multi) total.filesExact++;
  }
  for (const [k, v] of r.why) bump(total.why, k, v);
  const why = [...r.why].map(([k, v]) => `${k} ${v}`).join(', ') || '-';
  console.info(
    r.error
      ? `| ${r.file} | error: ${r.error} | | | | | | | |`
      : `| ${r.file} | ${r.pages} | ${r.chains} | ${r.multi} | ${pct(r.exact, r.multi)} | ${pct(r.exactGlyphs, r.multiGlyphs)} | ${r.pagesExact}/${r.pagesWithMulti} | ${r.spacing} | ${why} |`,
  );
}
console.info(
  `| **All (${rows.length} files)** | ${total.pages} | ${total.chains} | ${total.multi} | **${pct(total.exact, total.multi)}** | ${pct(total.eg, total.mg)} | ${total.pe}/${total.pm} (${pct(total.pe, total.pm)}) | ${total.sp} | ${[...total.why].map(([k, v]) => `${k} ${v}`).join(', ') || '-'} |`,
);
console.info(
  `\nFiles where every multi-word chain is exact: ${total.filesExact}/${total.files} (${pct(total.filesExact, total.files)}).`,
);
console.info(`Multi-word chains with a ligature glyph (a cut can't split it): ${total.lig}.`);
console.info(
  `Exact chains with some glyphs in an /ActualText span (those glyphs can't be cut alone): ${total.ps}.`,
);
console.info(
  `Removable chains of a single glyph (whole-chain removal already takes one word): ${total.single}/${total.chains} (${pct(total.single, total.chains)}).`,
);
if (listFonts) {
  console.info('\nFonts:');
  for (const r of rows) for (const [f, d] of r.fonts) console.info(`- ${r.file}: ${f} (${d})`);
}
