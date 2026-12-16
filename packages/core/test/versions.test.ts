// Files whose cross-reference table and byte order point to different versions of an object:
// pdf-lib (last definition wins) and pdf.js (follows the table) would read different pages.
import { PDFDocument, PDFName, StandardFonts } from 'pdf-lib';
import { describe, expect, it } from 'vitest';
import { decodeStream } from '../src/content/page.ts';
import { definitions, versionsDisagree } from '../src/content/versions.ts';
import { PDFStream } from 'pdf-lib';
import type { EditResult } from '../src/ops/edit.ts';
import { loadPdf } from '../src/pdf.ts';
import { runOp } from '../src/dispatch.ts';
import type { InspectTextResult } from '../src/ops/inspect-text.ts';
import { noopCtx } from './helpers.ts';

const enc = new TextEncoder();
const lat = (s: string) => Uint8Array.from(s, (c) => c.charCodeAt(0) & 255);
const str = (b: Uint8Array) => new TextDecoder('latin1').decode(b);

/** One page drawing (OLDTEXT); classic table or cross-reference stream. */
async function base(objectStreams: boolean) {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const page = doc.addPage([612, 792]);
  const content = doc.context.register(
    doc.context.stream(enc.encode('BT /F1 12 Tf 72 700 Td (OLDTEXT) Tj ET')),
  );
  page.node.set(PDFName.of('Contents'), content);
  page.node.set(PDFName.of('Resources'), doc.context.obj({ Font: { F1: font.ref } }));
  return { bytes: await doc.save({ useObjectStreams: objectStreams }), num: content.objectNumber };
}

/** A new definition of object `num` drawing (NEWTEXT), appended after the file's end. */
const newer = (num: number) => {
  const body = 'BT /F1 12 Tf 72 700 Td (NEWTEXT) Tj ET';
  return `\n${num} 0 obj\n<< /Length ${body.length} >>\nstream\n${body}\nendstream\nendobj\n`;
};

/** A proper incremental update: the new definition, a table section for it, and a trailer. */
function update(bytes: Uint8Array, num: number): Uint8Array {
  const text = str(bytes);
  const prev = Number([...text.matchAll(/startxref\s+(\d+)/g)].at(-1)![1]);
  const root = /\/Root\s+(\d+ \d+ R)/.exec(text)![1];
  const size = Number(/\/Size\s+(\d+)/.exec(text)![1]);
  const def = newer(num);
  const at = bytes.length + 1; // the header follows the leading newline
  const xref = bytes.length + def.length;
  const tail =
    `${def}xref\n${num} 1\n${String(at).padStart(10, '0')} 00000 n \n` +
    `trailer\n<< /Size ${size} /Root ${root} /Prev ${prev} >>\nstartxref\n${xref}\n%%EOF\n`;
  return new Uint8Array([...bytes, ...lat(tail)]);
}

describe('definitions', () => {
  /** The expression it stands for, over the whole file read as latin1. */
  const oracle = (bytes: Uint8Array) => {
    const out = new Map<number, number[]>();
    for (const m of str(bytes).matchAll(/(?<![\w.+-])(\d{1,10})\s+(\d{1,5})\s+obj\b/g)) {
      const num = Number(m[1]);
      out.set(num, [...(out.get(num) ?? []), m.index]);
    }
    return out;
  };
  // Header-shaped input: number, spaces, generation, spaces, "obj", each slot sometimes swapped
  // for anything else, so near misses and every kind of boundary come up.
  const DIGITS = ['0', '7', '42', '12345', '123456', '1234567890', '12345678901', '000'];
  const SPACE = [' ', '\n', '\r', '\t', '\f', '\v', ' ', '  ', '\r\n'];
  const OBJ = ['obj', 'obj', 'obj', 'objx', 'obj_', 'obj1', 'obj ', 'ob', 'j'];
  const OTHER = ['.', '+', '-', '_', 'x', 'Z', '/', '<<', 'ÿ', '\u0080', '\u0085', '\0', ''];
  const ANY = [...DIGITS, ...SPACE, ...OBJ, ...OTHER];

  it('finds what the expression finds', () => {
    let seed = 7; // mulberry32
    const rand = (n: number) => {
      seed = (seed + 0x6d2b79f5) >>> 0;
      let x = Math.imul(seed ^ (seed >>> 15), seed | 1);
      x ^= x + Math.imul(x ^ (x >>> 7), x | 61);
      return ((x ^ (x >>> 14)) >>> 0) % n;
    };
    const one = (list: string[]) => {
      const from = rand(5) === 0 ? ANY : list;
      return from[rand(from.length)]!;
    };
    let found = 0;
    for (let trial = 0; trial < 4000; trial++) {
      let s = '';
      for (let k = rand(5); k > 0; k--) {
        s += [OTHER, DIGITS, SPACE, DIGITS, SPACE, OBJ].map(one).join('');
      }
      const bytes = lat(s);
      const want = oracle(bytes);
      found += want.size;
      expect(definitions(bytes), JSON.stringify(s)).toEqual(want);
    }
    expect(found).toBeGreaterThan(300);
  });

  it('reads real headers, at the edges of the file too', () => {
    expect(definitions(lat('1 0 obj\n<<>>\nendobj\n12 3 obj'))).toEqual(
      new Map([
        [1, [0]],
        [12, [20]],
      ]),
    );
    expect(definitions(lat('x1 0 obj -1 0 obj 1.2 0 obj 1 0 objs 1 123456 obj'))).toEqual(
      new Map(),
    );
  });
});

describe('versionsDisagree', () => {
  it('is false for a file with one definition of each object', async () => {
    expect(versionsDisagree((await base(false)).bytes)).toBe(false);
    expect(versionsDisagree((await base(true)).bytes)).toBe(false);
  });

  it('is false for a proper incremental update', async () => {
    const { bytes, num } = await base(false);
    expect(versionsDisagree(update(bytes, num))).toBe(false);
  });

  it('is true when a later definition is not in the table (classic table)', async () => {
    const { bytes, num } = await base(false);
    expect(versionsDisagree(new Uint8Array([...bytes, ...lat(newer(num))]))).toBe(true);
  });

  it('is true when a later definition is not in the table (cross-reference stream)', async () => {
    const { bytes, num } = await base(true);
    expect(versionsDisagree(new Uint8Array([...bytes, ...lat(newer(num))]))).toBe(true);
  });

  it('is false when the table can’t be read (pdf.js rebuilds it by scanning)', async () => {
    const { bytes, num } = await base(false);
    const broken = str(new Uint8Array([...bytes, ...lat(newer(num))])).replace(
      /startxref\s+\d+/g,
      'startxref\n999999999',
    );
    expect(versionsDisagree(lat(broken))).toBe(false);
  });

  it('refuses every page of such a file in inspectText, and the edit', async () => {
    const { bytes, num } = await base(false);
    const doctored = new Uint8Array([...bytes, ...lat(newer(num))]);
    const out = await runOp(
      'inspectText',
      { file: { name: 'd.pdf', bytes: doctored.slice().buffer } },
      noopCtx,
    );
    const [page] = (out.data as InspectTextResult).pages;
    expect(page!.refuse).toBe('conflicting-versions');
    await expect(
      runOp(
        'edit',
        {
          file: { name: 'd.pdf', bytes: doctored.slice().buffer },
          images: [],
          edits: [{ kind: 'removeText', page: 0, hash: page!.hash, runs: [page!.runs[0]!.id] }],
        },
        noopCtx,
      ),
      // The comparison with the cross-reference table (readersDisagree) may refuse first.
    ).rejects.toThrow(/versions|more than one way/);
  });

  it('removes text from a real incremental update and drops the old revision', async () => {
    // The old revision draws OLDTEXT; the update redefines the content to draw NEWTEXT.
    const { bytes, num } = await base(false);
    const updated = update(bytes, num);
    const inspected = await runOp(
      'inspectText',
      { file: { name: 'u.pdf', bytes: updated.slice().buffer } },
      noopCtx,
    );
    const [page] = (inspected.data as InspectTextResult).pages;
    expect(page!.refuse).toBeNull();
    const out = await runOp(
      'edit',
      {
        file: { name: 'u.pdf', bytes: updated.slice().buffer },
        images: [],
        edits: [{ kind: 'removeText', page: 0, hash: page!.hash, runs: [page!.runs[0]!.id] }],
      },
      noopCtx,
    );
    expect((out.data as EditResult).removed).toEqual([{ page: 0, runs: 1 }]);
    const saved = out.files[0]!.bytes;
    // No stream in the result, decoded, holds either revision's text.
    const doc = await loadPdf(saved);
    for (const [, obj] of doc.context.enumerateIndirectObjects()) {
      if (!(obj instanceof PDFStream)) continue;
      const d = decodeStream(doc.context, obj, 1 << 24);
      if (typeof d === 'string') continue;
      expect(str(d)).not.toMatch(/OLDTEXT|NEWTEXT/);
    }
    expect(str(saved)).not.toMatch(/OLDTEXT|NEWTEXT/);
  });
});
