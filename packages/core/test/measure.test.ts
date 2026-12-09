import { StandardFontEmbedder, StandardFonts } from 'pdf-lib';

/** pdf-lib types `for` with its own font-name type; StandardFonts holds the same names. */
const embedder = (f: StandardFonts) =>
  StandardFontEmbedder.for(f as unknown as Parameters<typeof StandardFontEmbedder.for>[0]);
import { describe, expect, it } from 'vitest';
import { measureText } from '../src/measure.ts';
import { CHARS } from '../src/metrics-data.ts';

const FONTS = [
  ['sans', false, false, StandardFonts.Helvetica],
  ['sans', true, false, StandardFonts.HelveticaBold],
  ['sans', false, true, StandardFonts.HelveticaOblique],
  ['sans', true, true, StandardFonts.HelveticaBoldOblique],
  ['serif', false, false, StandardFonts.TimesRoman],
  ['serif', true, false, StandardFonts.TimesRomanBold],
  ['serif', false, true, StandardFonts.TimesRomanItalic],
  ['serif', true, true, StandardFonts.TimesRomanBoldItalic],
  ['mono', false, false, StandardFonts.Courier],
  ['mono', true, false, StandardFonts.CourierBold],
  ['mono', false, true, StandardFonts.CourierOblique],
  ['mono', true, true, StandardFonts.CourierBoldOblique],
] as const;

describe('measureText', () => {
  it.each(FONTS)('matches pdf-lib for every character in %s bold=%s italic=%s', (f, b, i, std) => {
    const e = embedder(std);
    for (const ch of CHARS) {
      expect(measureText(f, b, i, 12, ch), ch).toBeCloseTo(e.widthOfTextAtSize(ch, 12), 2);
    }
    // pdf-lib's width of a string adds kerning, which drawText (the op) does not apply: the
    // drawn width is the sum of the characters' widths.
    const sample = 'Account number: 1234567890 — Zürich “quoted”';
    const drawn = [...sample].reduce((w, ch) => w + e.widthOfTextAtSize(ch, 17), 0);
    expect(measureText(f, b, i, 17, sample)).toBeCloseTo(drawn, 2);
  });

  it('measures the widest line, with tabs as four spaces', () => {
    const one = measureText('sans', false, false, 10, 'a long line here');
    expect(measureText('sans', false, false, 10, 'short\na long line here\nx')).toBe(one);
    expect(measureText('serif', false, false, 10, '\t')).toBe(
      measureText('serif', false, false, 10, '    '),
    );
    expect(measureText('mono', false, false, 10, 'abc')).toBe(18);
  });

  it('counts characters the fonts cannot show as a space', () => {
    expect(measureText('sans', false, false, 10, '漢')).toBe(
      measureText('sans', false, false, 10, ' '),
    );
  });
});
