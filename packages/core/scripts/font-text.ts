// D2 spike: what text a font's codes stand for, so a word can be found in a chain. Reads a
// /ToUnicode map, or a simple font's named encoding and common /Differences glyph names. Not
// used by the app.
import {
  PDFArray,
  PDFDict,
  PDFName,
  PDFNumber,
  PDFRef,
  PDFStream,
  type PDFContext,
  type PDFObject,
  type PDFPage,
} from 'pdf-lib';
import { parseToUnicode } from '../src/content/fontmap.ts';
import { decodeStream } from '../src/content/page.ts';
import type { TextMap } from './partial-run.ts';

export const lookup = (ctx: PDFContext, v: PDFObject | undefined) =>
  v instanceof PDFRef ? ctx.lookup(v) : v;
export const dictOf = (ctx: PDFContext, v: PDFObject | undefined) => {
  const o = lookup(ctx, v);
  return o instanceof PDFDict ? o : o instanceof PDFStream ? o.dict : undefined;
};
export const nameOf = (ctx: PDFContext, v: PDFObject | undefined) => {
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

export interface FontText {
  kind: 'ToUnicode' | 'encoding' | 'none';
  map: (code: number) => string | undefined;
}

/** What text a font's codes stand for, as far as this script can tell. */
export function fontText(ctx: PDFContext, dict: PDFDict | undefined): FontText {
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

/** A text map for the fonts of one page, by resource name. */
export function pageTextMap(page: PDFPage): TextMap {
  const ctx = page.doc.context;
  const fonts = dictOf(ctx, page.node.Resources()?.get(PDFName.of('Font')));
  const cache = new Map<string, FontText>();
  return (name, code) => {
    let t = cache.get(name);
    if (!t) {
      t = fontText(ctx, dictOf(ctx, fonts?.get(PDFName.of(name))));
      cache.set(name, t);
    }
    return t.map(code);
  };
}
