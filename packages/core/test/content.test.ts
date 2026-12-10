import { zlibSync } from 'fflate';
import { degrees, PDFDocument, PDFName, StandardFonts } from 'pdf-lib';
import { describe, expect, it } from 'vitest';
import { type FontInfo, interpret, type Resources, type Run } from '../src/content/interpreter.ts';
import { inflateCapped, readContent, readPageText } from '../src/content/page.ts';
import { type Token, Tokenizer } from '../src/content/tokenizer.ts';
import { fromUserSpace, toUserSpace } from '../src/stamp.ts';

const enc = (s: string) => new TextEncoder().encode(s);
/** Bytes from a string of char codes 0-255. */
const lat = (s: string) => Uint8Array.from(s, (c) => c.charCodeAt(0));
const dec = (b: Uint8Array) => String.fromCharCode(...b);

function tokenize(input: Uint8Array | string): Token[] {
  const t = new Tokenizer(typeof input === 'string' ? lat(input) : input);
  const out: Token[] = [];
  for (let n = t.next(); n; n = t.next()) out.push(n);
  return out;
}

describe('Tokenizer', () => {
  it('reads numbers, and malformed numbers as NaN', () => {
    const t = tokenize('123 -4.5 .5 +7 1.2.3');
    expect(t.every((x) => x.type === 'number')).toBe(true);
    const v = t.map((x) => (x as Extract<Token, { type: 'number' }>).value);
    expect(v.slice(0, 4)).toEqual([123, -4.5, 0.5, 7]);
    expect(v[4]).toBeNaN();
  });

  it('reads names with #xx escapes', () => {
    const [t] = tokenize('/A#20B');
    expect(t).toMatchObject({ type: 'name', value: 'A B' });
  });

  it('reads literal strings with nested parens', () => {
    const [t] = tokenize('(a(b)c)');
    expect(t).toMatchObject({ type: 'string', hex: false, start: 0, end: 7 });
    expect(dec((t as Extract<Token, { type: 'string' }>).value)).toBe('a(b)c');
  });

  it('decodes every literal-string escape', () => {
    const [t] = tokenize(String.raw`(\n\r\t\b\f\(\)\\\101\7)`);
    expect([...(t as Extract<Token, { type: 'string' }>).value]).toEqual([
      10, 13, 9, 8, 12, 40, 41, 92, 65, 7,
    ]);
  });

  it('treats backslash-newline as a continuation', () => {
    const [a] = tokenize('(a\\\nb)');
    const [b] = tokenize('(a\\\r\nb)');
    expect(dec((a as Extract<Token, { type: 'string' }>).value)).toBe('ab');
    expect(dec((b as Extract<Token, { type: 'string' }>).value)).toBe('ab');
  });

  it('reads hex strings, ignoring whitespace and padding an odd digit with 0', () => {
    const [a, b] = tokenize('<48 65 6C\n6c6F> <414>');
    expect(a).toMatchObject({ type: 'string', hex: true });
    expect(dec((a as Extract<Token, { type: 'string' }>).value)).toBe('Hello');
    expect([...(b as Extract<Token, { type: 'string' }>).value]).toEqual([0x41, 0x40]);
  });

  it('reads arrays, dicts, keywords and operators, and skips comments', () => {
    const types = tokenize('[1 (a)] <</A 1>> % a comment (\n true false null Tj').map(
      (t) => t.type,
    );
    expect(types).toEqual([
      'arrayStart',
      'number',
      'string',
      'arrayEnd',
      'dictStart',
      'name',
      'number',
      'dictEnd',
      'bool',
      'bool',
      'null',
      'op',
    ]);
    const bools = tokenize('true false').map((t) => (t as { value: boolean }).value);
    expect(bools).toEqual([true, false]);
  });

  it('reports exact byte ranges', () => {
    const t = tokenize('BT /F1 12 Tf (Hi) Tj ET');
    expect(t.map((x) => [x.type, x.start, x.end])).toEqual([
      ['op', 0, 2],
      ['name', 3, 6],
      ['number', 7, 9],
      ['op', 10, 12],
      ['string', 13, 17],
      ['op', 18, 20],
      ['op', 21, 23],
    ]);
  });

  it('reads an unfiltered inline image of exact length', () => {
    const t = tokenize('q BI /W 2 /H 1 /BPC 8 /CS /G ID \x01\x02 EI Q');
    expect(t.map((x) => x.type)).toEqual(['op', 'inlineImage', 'op']);
    expect(t[1]).toMatchObject({ type: 'inlineImage', certain: true });
    expect(t[2]).toMatchObject({ type: 'op', value: 'Q' });
  });

  it('is not sure of an inline image whose data holds an EI a searching reader would stop at', () => {
    // pdf.js searches for EI: it would end these images early and read the rest as content.
    for (const data of ['EI', '\x00EI', '\x01 EI \x02']) {
      const t = tokenize(`q BI /W ${data.length} /H 1 /BPC 8 /CS /G ID ${data} EI Q`);
      expect(t[1]).toMatchObject({ type: 'inlineImage', certain: false });
    }
  });

  it('finds the end of a filtered inline image', () => {
    const t = tokenize('q BI /W 2 /H 1 /F /AHx ID 0045> EI Q');
    expect(t[1]).toMatchObject({ type: 'inlineImage', certain: true });
    expect(t[2]).toMatchObject({ type: 'op', value: 'Q' });
  });

  it('marks an unterminated inline image as uncertain', () => {
    const t = tokenize('q BI /W 2 /H 1 /F /AHx ID 0045>');
    expect(t[1]).toMatchObject({ type: 'inlineImage', certain: false });
  });

  it('turns stray delimiters into junk tokens without throwing', () => {
    const t = tokenize(') } > 1');
    expect(t.map((x) => x.type)).toEqual(['junk', 'junk', 'junk', 'number']);
  });

  it('does not throw on truncated strings', () => {
    expect(() => tokenize('(abc')).not.toThrow();
    expect(() => tokenize('<41')).not.toThrow();
    expect(() => tokenize('(abc\\')).not.toThrow();
    expect(tokenize('(abc')[0]).toMatchObject({ type: 'string', start: 0, end: 4 });
    const h = tokenize('<41')[0] as Extract<Token, { type: 'string' }>;
    expect(h.type).toBe('string');
    expect([...h.value]).toEqual([0x41]);
  });

  it('tokenizes 2 MB in linear time', () => {
    const s = '(a) Tj '.repeat(Math.floor(2_000_000 / 7));
    const bytes = enc(s);
    const t0 = performance.now();
    const t = new Tokenizer(bytes);
    let n = 0;
    while (t.next()) n++;
    expect(performance.now() - t0).toBeLessThan(2000);
    expect(n).toBe(2 * Math.floor(2_000_000 / 7));
  });
});

// ---------- Interpreter ----------

const font = (over: Partial<FontInfo> = {}): FontInfo => ({
  codeLength: 1,
  width: () => 500,
  ascent: 800,
  descent: -200,
  family: 'sans',
  bold: false,
  italic: false,
  ...over,
});

const resources = (fonts: Record<string, FontInfo> = { F1: font() }): Resources => ({
  font: (name) => fonts[name],
  propertiesReplaceText: (name) => name === 'P1',
  form: (name) =>
    name === 'Fm1' ? { bbox: [0, 0, 100, 50], matrix: [1, 0, 0, 1, 0, 0] } : undefined,
});

const run = (s: string, fonts?: Record<string, FontInfo>) => interpret(lat(s), resources(fonts));

const quadWidth = (r: Run) =>
  Math.hypot(r.quad[1]![0] - r.quad[0]![0], r.quad[1]![1] - r.quad[0]![1]);

describe('interpret', () => {
  it('joins consecutive show operators into one run', () => {
    const r = run('BT /F1 10 Tf 72 700 Td (Hello) Tj ( world) Tj ET');
    expect(r.refuse).toBeNull();
    expect(r.runs).toHaveLength(1);
    const c = r.runs[0]!;
    expect(c.ops).toHaveLength(2);
    expect(c.refuse).toBeNull();
    expect(c.glyphs).toBe(11);
    expect(c.quad[0]![0]).toBeCloseTo(72);
    expect(c.quad[0]![1]).toBeCloseTo(700 - 2);
    // 11 glyphs (5 + 6 incl. the space) at 500/1000 * 10.
    expect(quadWidth(c)).toBeCloseTo(55);
    expect(c.fontSize).toBe(10);
    expect(c.family).toBe('sans');
  });

  it('splits chains at positioning operators', () => {
    const r = run(
      'BT /F1 10 Tf 72 700 Td (A) Tj 0 -12 Td (B) Tj 1 0 0 1 10 10 Tm (C) Tj T* (D) Tj ET',
    );
    expect(r.runs).toHaveLength(4);
  });

  it('handles \' and "', () => {
    const s = 'BT /F1 10 Tf 14 TL 72 700 Td (A) Tj (B) \' 1 2 (C) " ET';
    const r = run(s);
    expect(r.runs).toHaveLength(3);
    const quote = r.runs[1]!.ops[0]!;
    expect(quote.keep).toBe('T*');
    expect(quote.start).toBe(s.indexOf('(B)'));
    expect(quote.end).toBe(s.indexOf("'") + 1);
    const dq = r.runs[2]!.ops[0]!;
    expect(dq.keep).toBe('1 Tw 2 Tc T*');
    expect(dq.start).toBe(s.indexOf('1 2 (C)'));
    expect(dq.end).toBe(s.indexOf('"') + 1);
  });

  it('applies TJ kerning', () => {
    const r = run('BT /F1 10 Tf [(A) -1000 (B)] TJ ET');
    expect(r.runs).toHaveLength(1);
    expect(r.runs[0]!.glyphs).toBe(2);
    expect(quadWidth(r.runs[0]!)).toBeCloseTo(20);
  });

  describe('refusals', () => {
    it('clipping text (Tr 7)', () => {
      expect(run('BT /F1 10 Tf 7 Tr (A) Tj ET').runs[0]!.refuse).toBe('clipping-text');
    });

    it('hidden text (Tr 3) is removable', () => {
      const c = run('BT /F1 10 Tf 3 Tr (A) Tj ET').runs[0]!;
      expect(c.hidden).toBe(true);
      expect(c.refuse).toBeNull();
    });

    it('ActualText in an inline dict: removable as a span, with its BDC and EMC', () => {
      const r = run('/Span <</ActualText (x)>> BDC BT /F1 10 Tf (A) Tj ET EMC');
      expect(r.runs[0]!.refuse).toBeNull();
      expect(r.runs[0]!.spans).toEqual([0]);
      expect(r.spans[0]!.runs).toEqual([r.runs[0]!.id]);
      expect(r.spans[0]!.cuts).toHaveLength(2);
    });

    it('ActualText in an inline dict never closed', () => {
      const r = run('/Span <</ActualText (x)>> BDC BT /F1 10 Tf (A) Tj ET');
      expect(r.runs[0]!.refuse).toBe('actual-text');
    });

    it('ActualText via a /Properties name', () => {
      const r = run('/P1 BDC BT /F1 10 Tf (A) Tj ET EMC');
      expect(r.runs[0]!.refuse).toBe('actual-text');
      const ok = run('/P2 BDC BT /F1 10 Tf (A) Tj ET EMC');
      expect(ok.runs[0]!.refuse).toBeNull();
    });

    it('a missing font', () => {
      expect(run('BT /Nope 10 Tf (A) Tj ET').runs[0]!.refuse).toBe('missing-font');
    });

    it('Tj outside a text object', () => {
      expect(run('/F1 10 Tf (A) Tj').runs[0]!.refuse).toBe('outside-text-object');
    });

    it('the chain a text object ends on, when text outside one follows (fuzz regression)', () => {
      // (B) after ET starts where (A) ended: removing (A) would move it.
      const r = run('BT /F1 10 Tf 72 700 Td (A) Tj ET (B) Tj');
      expect(r.runs.map((x) => x.refuse)).toEqual(['outside-text-object', 'outside-text-object']);
      // A positioning operator after the chain, or a new text object, cuts the link.
      expect(run('BT /F1 10 Tf (A) Tj 0 -12 Td ET (B) Tj').runs[0]!.refuse).toBeNull();
      expect(run('BT /F1 10 Tf (A) Tj ET BT (B) Tj ET').runs[0]!.refuse).toBeNull();
    });

    it('a chain ended by a positioning operator that moves nothing (fuzz regression)', () => {
      // 1e5 is not a PDF number, so Td does not move: (B) starts where (A) ended.
      expect(run('BT /F1 10 Tf (A) Tj 1e5 5 Td (B) Tj ET').runs[0]!.refuse).toBe('malformed');
      expect(run('BT /F1 10 Tf (A) Tj Tm (B) Tj ET').runs[0]!.refuse).toBe('malformed');
      // It doesn't cut the link to text shown after ET either.
      const r = run('BT /F1 10 Tf (A) Tj ET 1e5 5 Td (B) Tj');
      expect(r.runs[0]!.refuse).toBe('outside-text-object');
    });

    it('propagates a font refusal', () => {
      const r = run('BT /F3 10 Tf (A) Tj ET', { F3: font({ refuse: 'type3-font' }) });
      expect(r.runs[0]!.refuse).toBe('type3-font');
    });

    it('non-finite matrices', () => {
      const big = '9'.repeat(120);
      const cm = `${big} 0 0 ${big} 0 0 cm `;
      const r = run(`${cm}${cm}${cm}BT /F1 10 Tf (A) Tj ET`);
      expect(r.runs[0]!.refuse).toBe('bad-matrix');
    });
  });

  it('restores the CTM on Q', () => {
    const r = run('q 2 0 0 2 0 0 cm Q BT /F1 10 Tf (A) Tj ET');
    expect(r.runs[0]!.matrix).toEqual([1, 0, 0, 1, 0, 0]);
    const scaled = run('q 2 0 0 2 0 0 cm BT /F1 10 Tf (A) Tj ET Q');
    expect(scaled.runs[0]!.matrix[0]).toBe(2);
  });

  describe('colour', () => {
    const colour = (pre: string) => run(`${pre} BT /F1 10 Tf (A) Tj ET`).runs[0]!.color;
    it('maps device colours', () => {
      expect(colour('1 0 0 rg')).toBe('#ff0000');
      expect(colour('0 0 0 1 k')).toBe('#000000');
      expect(colour('')).toBe('#000000');
    });
    it('gives null for non-device spaces', () => {
      expect(colour('/Cs1 cs 0.5 sc')).toBeNull();
    });
  });

  it('records form XObject areas', () => {
    const r = run('q 2 0 0 2 10 10 cm /Fm1 Do Q');
    expect(r.forms).toEqual([[10, 10, 210, 110]]);
  });

  describe('limits', () => {
    it('refuses too many operands', () => {
      const r = run(`BT /F1 10 Tf ${'1 '.repeat(1100)}(A) Tj ET`);
      expect(r.refuse).toBe('too-complex');
    });

    it('refuses deep nesting', () => {
      const r = run(`BT /F1 10 Tf ${'['.repeat(70)}${']'.repeat(70)} TJ ET`);
      expect(r.refuse).toBe('too-complex');
    });

    it('marks a long chain inside deep ActualText spans in linear time', () => {
      // Review regression: 64 nested spans, 19,990 short chains, then one chain of 200,000
      // show operators took 124 s when every operator rescanned each span's run list.
      const open = '/Span <</ActualText (x)>> BDC '.repeat(64);
      const short = 'BT /F1 10 Tf (a) Tj ET\n'.repeat(19_990);
      const long = `BT /F1 10 Tf ${'(a) Tj '.repeat(200_000)}ET\n`;
      const t0 = performance.now();
      const r = run(`${open}${short}${long}${'EMC '.repeat(64)}`);
      expect(performance.now() - t0).toBeLessThan(5000);
      expect(r.refuse).toBeNull();
      expect(r.runs).toHaveLength(19_991);
      expect(r.spans.every((s) => s.runs.length === 19_991)).toBe(true);
      expect(r.runs.at(-1)!.spans).toHaveLength(64);
    });

    it('caps the work of re-marking chains as marked content changes', () => {
      const r = run(
        `${'/S BMC '.repeat(63)}BT /F1 10 Tf ${'/S BMC (a) Tj EMC '.repeat(160_000)}ET`,
      );
      expect(r.refuse).toBe('too-complex');
    });

    it('adds a chain to a span that opens partway through it', () => {
      const r = run('BT /F1 10 Tf (A) Tj /Span <</ActualText (x)>> BDC (B) Tj EMC (C) Tj ET');
      expect(r.runs).toHaveLength(1);
      expect(r.runs[0]!.spans).toEqual([0]);
      expect(r.spans[0]!.runs).toEqual([r.runs[0]!.id]);
    });

    it('survives random bytes', () => {
      let seed = 12345;
      const bytes = new Uint8Array(10_000);
      for (let i = 0; i < bytes.length; i++) {
        seed = (seed * 1103515245 + 12345) & 0x7fffffff;
        bytes[i] = seed >> 8;
      }
      expect(() => interpret(bytes, resources())).not.toThrow();
    });
  });

  it('makes no run for empty strings', () => {
    const r = run('BT /F1 10 Tf () Tj ET');
    expect(r.runs).toHaveLength(0);
  });
});

// ---------- page.ts with pdf-lib ----------

describe('readPageText', () => {
  it('reads text drawn by pdf-lib', async () => {
    const doc = await PDFDocument.create();
    const page = doc.addPage([612, 792]);
    const f = await doc.embedFont(StandardFonts.Helvetica);
    page.drawText('Hello', { x: 50, y: 700, size: 20, font: f });
    const loaded = await PDFDocument.load(await doc.save());
    const pt = readPageText(loaded.getPages()[0]!);
    expect(pt.refuse).toBeNull();
    expect(pt.interpretation.refuse).toBeNull();
    expect(pt.interpretation.runs).toHaveLength(1);
    const r = pt.interpretation.runs[0]!;
    expect(r.refuse).toBeNull();
    expect(r.family).toBe('sans');
    expect(r.glyphs).toBe(5);
  });

  it('joins split content streams with a newline', async () => {
    const doc = await PDFDocument.create();
    const page = doc.addPage([612, 792]);
    const f = await doc.embedFont(StandardFonts.Helvetica);
    page.node.setFontDictionary(PDFName.of('F1'), f.ref);
    const ctx = doc.context;
    const a = ctx.register(ctx.stream('BT /F1 12 Tf 50 700 Td (Hel'));
    const b = ctx.register(ctx.stream('lo) Tj ET'));
    page.node.set(PDFName.of('Contents'), ctx.obj([a, b]));
    const loaded = await PDFDocument.load(await doc.save());
    const p = loaded.getPages()[0]!;
    const c = readContent(p);
    expect(c.refuse).toBeNull();
    expect(dec(c.content!)).toBe('BT /F1 12 Tf 50 700 Td (Hel\nlo) Tj ET');
    const pt = readPageText(p);
    expect(pt.interpretation.runs).toHaveLength(1);
    expect(pt.interpretation.runs[0]!.glyphs).toBe(6);
  });
});

describe('inflateCapped', () => {
  it('round-trips small data', () => {
    const data = enc('BT (hello) Tj ET');
    expect(inflateCapped(zlibSync(data), 1000)).toEqual(data);
  });

  it('throws when output exceeds the cap', () => {
    const bomb = zlibSync(new Uint8Array(1024 * 1024));
    expect(() => inflateCapped(bomb, 1000)).toThrow();
  });
});

describe('fromUserSpace', () => {
  it.each([0, 90, 180, 270])('inverts toUserSpace at rotation %i', async (rot) => {
    const doc = await PDFDocument.create();
    const page = doc.addPage([600, 800]);
    page.setCropBox(50, 80, 500, 600);
    page.setRotation(degrees(rot));
    for (const [vx, vy] of [
      [0, 0],
      [10, 20],
      [123.5, 77.25],
      [300, 400],
    ] as const) {
      const u = toUserSpace(page, vx, vy);
      const v = fromUserSpace(page, u.x, u.y);
      expect(v.vx).toBeCloseTo(vx, 9);
      expect(v.vy).toBeCloseTo(vy, 9);
    }
  });
});
