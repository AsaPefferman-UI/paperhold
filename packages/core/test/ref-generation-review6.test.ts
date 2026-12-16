// Review 6 (PR #61 at 4f93e33): objects pdf-lib re-serializes (dictionaries, arrays, names,
// numbers, keywords) rather than copies. `readersDisagree` compares pdf-lib's parse with
// pdf-lib's parse of the table's copy, and `roundTrips` checks pdf-lib against itself; neither
// compares with pdf.js's lexer. So a token pdf-lib and pdf.js read differently, which pdf-lib
// then writes in its own spelling, changes what pdf.js shows on a page nobody edited.
//
// Each case builds a two-page file: page 1 has a line to remove, page 2 draws only graphics
// that depend on the object under test. It removes the line on page 1 through the edit op,
// then renders page 2 of the input and of the output with pdf.js.
//
// The four BLOCKERs are now refused twice over: the first gate reads each reached object's
// source, and pdf-lib's rewrite of it, as pdf.js does, and refuses when the two readings
// differ (`syntaxProblem`, since review 7), and the proof compares what every unedited page draws
// (`readDrawing`), which refuses pdf-lib's rewrite of each without knowing the token.
import { describe, expect, it } from 'vitest';
import { PDFDocument } from 'pdf-lib';
import { readersDisagree, syntaxProblem } from '../src/content/versions.ts';
import { runOp } from './run-op.ts';
import type { EditItem } from '../src/ops/edit.ts';
import type { InspectTextResult } from '../src/ops/inspect-text.ts';
import { noopCtx, pageTexts, proofOf, renderPage } from './helpers.ts';

const buf = (b: Uint8Array) => b.slice().buffer as ArrayBuffer;
const ascii = (s: string) => Uint8Array.from(s, (c) => c.charCodeAt(0));
const stream = (d: string, extra = '') =>
  `<< ${extra} /Length ${d.length} >>\nstream\n${d}\nendstream`;
const line = (y: number, s: string) => `BT /F1 14 Tf 72 ${y} Td (${s}) Tj ET`;

/**
 * A classic-xref file. Page 2's /Resources entries are `resources`, its content `content`;
 * `extra` adds objects from number 8.
 */
function build(resources: string, content: string, extra: string[] = []): Uint8Array {
  const objs = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [4 0 R 5 0 R] /Count 2 >>',
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 3 0 R >> >> /Contents 6 0 R >>',
    `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << ${resources} >> /Contents 7 0 R >>`,
    stream(`${line(700, 'Remove this line')}\n${line(500, 'Keep this line')}`),
    stream(content),
    ...extra,
  ];
  let out = '%PDF-1.7\n%\xe2\xe3\xcf\xd3\n';
  const offsets: number[] = [];
  objs.forEach((body, i) => {
    offsets.push(out.length);
    out += `${i + 1} 0 obj\n${body}\nendobj\n`;
  });
  const xref = out.length;
  out += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n`;
  for (const o of offsets) out += `${String(o).padStart(10, '0')} 00000 n \n`;
  out += `trailer\n<< /Size ${objs.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return ascii(out);
}

async function pdfjsPages(bytes: Uint8Array) {
  const { openWithPdfjs } = await import('./helpers.ts');
  const task = openWithPdfjs(bytes);
  const doc = await task.promise;
  const refs: [number, number, number][] = [];
  for (let i = 1; i <= doc.numPages; i++) {
    const p = await doc.getPage(i);
    refs.push([i - 1, p.ref!.num, p.ref!.gen]);
  }
  await task.destroy();
  return { count: refs.length, refs };
}

type Outcome =
  | { refused: string }
  | { out: Uint8Array; proof: string | null; page1: string; changed: number; total: number };

/** Remove page 1's top line with the edit op; on success compare page 2 as pdf.js draws it. */
async function removeOnPage1(file: Uint8Array): Promise<Outcome> {
  const info = (
    (await runOp('inspectText', { file: { name: 'in.pdf', bytes: buf(file) } }, noopCtx))
      .data as InspectTextResult
  ).pages;
  const run = info[0]!.runs.find((r) => r.box.y < 0.2)!;
  const edits: EditItem[] = [{ kind: 'removeText', page: 0, hash: info[0]!.hash, runs: [run.id] }];
  let out: Uint8Array;
  try {
    const result = await runOp(
      'edit',
      {
        file: { name: 'in.pdf', bytes: buf(file) },
        images: [],
        edits,
        pages: await pdfjsPages(file),
      },
      noopCtx,
    );
    out = new Uint8Array(result.files[0]!.bytes);
  } catch (e) {
    return { refused: String((e as { code?: string }).code ?? e) };
  }
  const proof = await proofOf(file, out, new Map([[0, [run.box]]]));
  const a = await renderPage(file, 2, 0.5);
  const b = await renderPage(out, 2, 0.5);
  let changed = 0;
  for (let i = 0; i < a.data.length; i += 4) {
    if (
      Math.abs(a.data[i]! - b.data[i]!) > 48 ||
      Math.abs(a.data[i + 1]! - b.data[i + 1]!) > 48 ||
      Math.abs(a.data[i + 2]! - b.data[i + 2]!) > 48
    ) {
      changed++;
    }
  }
  return {
    out,
    proof,
    page1: (await pageTexts(out))[0]!,
    changed,
    total: a.data.length / 4,
  };
}

/** The proof (core's model of the editor's) on pdf-lib's plain rewrite of the file. */
const proofOfRewrite = async (bytes: Uint8Array) =>
  proofOf(bytes, await (await PDFDocument.load(bytes, { updateMetadata: false })).save());

const gate = async (bytes: Uint8Array) =>
  readersDisagree(bytes, (await PDFDocument.load(bytes, { updateMetadata: false })).context);

/** A black 300x200 box, through a transparent ExtGState named `use` in the content. */
const boxThrough = (use: string) => `q ${use} gs 0 0 0 rg 150 300 300 200 re f Q`;

describe('review 6: names with lowercase #xx escapes', () => {
  // pdf.js decodes #6a as "j". pdf-lib 1.17's decodeName only decodes [0-9A-F]{2}, so it keeps
  // the name "G#6a", and on save escapes its '#' as #23: "/G#236a", which pdf.js reads as
  // "G#6a". The content stream (copied byte for byte) still says /Gj, so after the rewrite the
  // ExtGState is not found and the transparent box turns black.
  const file = build('/ExtGState << /G#6a << /ca 0 >> >>', boxThrough('/Gj'));

  it('the original shows no box in pdf.js; the first gate refuses it', async () => {
    expect(await gate(file)).toMatch(
      /^object 5: pdf\.js would read pdf-lib's rewrite of it differently \(.*"Gj".* vs .*"G#6a"/,
    );
    const { width, data } = await renderPage(file, 2, 0.5);
    const i = (196 * width + 150) * 4;
    expect([data[i], data[i + 1], data[i + 2]]).toEqual([255, 255, 255]);
  });

  it('was BLOCKER: removing a line on page 1 is refused', async () => {
    expect(await removeOnPage1(file)).toEqual({ refused: 'invalid_input' });
  });

  it("the proof alone refuses pdf-lib's rewrite: page 2 draws differently", async () => {
    // The rewrite says /G#236a, so pdf.js finds no /Gj and the box turns black.
    expect(await proofOfRewrite(file)).toMatch(/^page 2: /);
  });

  it('was BLOCKER: a malformed escape the readers split differently ("#2#41") is refused', async () => {
    // pdf.js: "#2" is not an escape (the next char is '#'), so the name is "G#2#41".
    // pdf-lib: decodes "#41" only, "G#2A", saved as "/G#232A", which pdf.js reads as "G#2A".
    const other = build('/ExtGState << /G#2#41 << /ca 0 >> >>', boxThrough('/G#2#41'));
    expect(await gate(other)).toMatch(/^object 5: pdf\.js would read .*"G#2#41".* vs .*"G#2A"/);
    expect(await removeOnPage1(other)).toEqual({ refused: 'invalid_input' });
    expect(await proofOfRewrite(other)).toMatch(/^page 2: /);
  });

  it('was BLOCKER: an XObject named with a lowercase escape is refused', async () => {
    const form = stream(
      '0 0 0 rg 0 0 300 200 re f',
      '/Type /XObject /Subtype /Form /BBox [0 0 300 200]',
    );
    const other = build('/XObject << /Fm#6a 8 0 R >>', 'q 1 0 0 1 150 300 cm /Fmj Do Q', [form]);
    expect(await gate(other)).toMatch(/^object 5: pdf\.js would read .*"Fmj".* vs .*"Fm#6a"/);
    expect(await removeOnPage1(other)).toEqual({ refused: 'invalid_input' });
    // The form vanishes from page 2 in the rewrite.
    expect(await proofOfRewrite(other)).toMatch(/^page 2: /);
  });
});

describe('review 6: keywords run together in an array', () => {
  // pdf-lib's matchKeyword doesn't check for a delimiter, so "[truefalse]" is [true false] to
  // pdf-lib, and one unknown command to pdf.js. Written back as "[ true false ]". An image
  // mask's /Decode [1 0] (decode[0] > 0) inverts it: pdf.js inverts only the rewrite.
  const mask = (decode: string) =>
    `<< /Type /XObject /Subtype /Image /Width 8 /Height 8 /ImageMask true /Decode ${decode} ` +
    `/Length 8 >>\nstream\n${'\x00'.repeat(8)}\nendstream`;
  const content = '0 0 0 rg q 300 0 0 200 150 300 cm /Im1 Do Q';

  it('was BLOCKER: /Decode [truefalse] on an image mask is refused', async () => {
    const file = build('/XObject << /Im1 8 0 R >>', content, [mask('[truefalse]')]);
    expect(await gate(file)).toMatch(
      /^object 8: pdf\.js would read .*\{"cmd":"truefalse"\}.* vs .*true,false/,
    );
    expect(await removeOnPage1(file)).toEqual({ refused: 'invalid_input' });
    // The rewrite inverts the mask: its pixels, compared by digest, differ.
    expect(await proofOfRewrite(file)).toMatch(/^page 2: /);
  });

  it('control: /Decode [true false] reads the same in both and nothing changes', async () => {
    const file = build('/XObject << /Im1 8 0 R >>', content, [mask('[true false]')]);
    const r = await removeOnPage1(file);
    if ('refused' in r) throw new Error(r.refused);
    expect(r.changed).toBe(0);
    expect(r.proof).toBeNull();
  });
});

describe('review 6 sweep: tokens that read the same, or are refused', () => {
  // Each: page 2's ExtGState /G1 as written, and the box drawn through it. Either the edit is
  // refused, or page 2 renders identically before and after.
  const cases: [string, string][] = [
    ['uppercase escape', '/ExtGState << /G#31 << /ca 0 >> >>'],
    ['leading plus and dot', '/ExtGState << /G1 << /ca +.5 >> >>'],
    ['leading zeros', '/ExtGState << /G1 << /ca 000.25 >> >>'],
    ['trailing dot', '/ExtGState << /G1 << /ca 0. >> >>'],
    ['exponent', '/ExtGState << /G1 << /ca 1e-5 >> >>'],
    ['double minus', '/ExtGState << /G1 << /ca --1 >> >>'],
    ['minus inside', '/ExtGState << /G1 << /ca 0-5 >> >>'],
    ['two dots', '/ExtGState << /G1 << /CA 1 /ca 0.2.5 >> >>'],
    ['huge number', '/ExtGState << /G1 << /ca 123456789012345678901234567890 >> >>'],
    ['many decimals', '/ExtGState << /G1 << /ca 0.30000000000000000000000001 >> >>'],
    ['null value', '/ExtGState << /G1 << /ca null >> >>'],
    ['duplicate key, later wins', '/ExtGState << /G1 << /ca 0 /ca 1 >> >>'],
    ['duplicate key, null later', '/ExtGState << /G1 << /ca 0 /ca null >> >>'],
    ['duplicate resource name', '/ExtGState << /G1 << /ca 0 >> /G1 << /ca 1 >> >>'],
    ['comment in dictionary', '/ExtGState << /G1 << /ca %x >>\n 0 >> >>'],
    ['comment with CR', '/ExtGState << /G1 << /ca %x >>\r0 >> >>'],
    ['NUL as whitespace', '/ExtGState << /G1 <<\x00/ca\x000\x00>> >>'],
    ['form feed as whitespace', '/ExtGState << /G1 <<\f/ca\f0\f>> >>'],
    ['vertical tab in a name', '/ExtGState << /G1\x0b << /ca 0 >> >>'],
    ['keyword glued to value', '/ExtGState << /G1 << /AIS falsetrue /ca 0 >> >>'],
    ['value glued to keyword', '/ExtGState << /G1 << /ca 0null >> >>'],
    [
      'octal and escapes in a string key',
      '/ExtGState << /G1 << /ca 0 /X (\\101\\0\\\r\n\\)) >> >>',
    ],
    ['hex string with junk', '/ExtGState << /G1 << /ca 0 /X <4 1%zz> >> >>'],
    ['not a name as key', '/ExtGState << /G1 << 5 /ca 0 >> >>'],
    ['half a reference', '/ExtGState << /G1 << /ca 0 /X [1.5 0 R] >> >>'],
  ];
  for (const [name, resources] of cases) {
    it(name, async () => {
      const use =
        name === 'uppercase escape' ? '/G1' : name === 'vertical tab in a name' ? '/G1\x0b' : '/G1';
      const r = await removeOnPage1(build(resources, boxThrough(use)));
      if ('refused' in r) {
        expect(r.refused).toBe('invalid_input');
        return;
      }
      expect(r.changed, name).toBe(0);
      // The editor refuses when the proof does. "many decimals": pdf-lib writes 0.3 back, and
      // pdf.js's digit-by-digit parse of the original is one rounding step away, so the drawing
      // differs in its last bit (a refusal, though nothing visible changed).
      if (name === 'many decimals') expect(r.proof).toBe('page 2: drawing operation 2 differs');
      else expect(r.proof, name).toBeNull();
    });
  }
});

describe('review 6: syntaxProblem reads an object as pdf.js does', () => {
  const at = (s: string) => syntaxProblem(ascii(s), 0);
  it('passes uppercase escapes and look-alikes inside strings, hex strings and comments', () => {
    expect(at('<< /A#20B 1 /C (#6a truefalse) /D <6a> >>')).toBeNull();
    expect(at('<< /A 1 % /G#6a truefalse\n /B [true false null] >>\nendobj')).toBeNull();
    expect(at('<< /A (nested (parens) \\) #6a) >>')).toBeNull();
    expect(at('[1 0 R 2 0 R]')).toBeNull();
  });
  it('stops at the stream data, which is copied as stored', () => {
    expect(at('<< /Length 9 >>\nstream\n/G#6a true\nendstream')).toBeNull();
  });
  it('refuses lowercase and malformed escapes, and keywords run into other characters', () => {
    expect(at('<< /G#6a 1 >>')).toMatch(/"Gj".* vs .*"G#6a"/);
    expect(at('<< /G#2#41 1 >>')).toMatch(/"G#2#41".* vs .*"G#2A"/);
    expect(at('[nulltrue]')).toMatch(/"nulltrue"/);
    expect(at('<< /A falsex >>')).not.toBeNull();
  });
  it('passes malformed escapes both readers keep as written', () => {
    // pdf.js keeps "#4" and a bare "#"; pdf-lib keeps them too and writes "#234", "#23", which
    // pdf.js reads back as "#4" and "#": the same name.
    expect(at('<< /G#4 1 >>')).toBeNull();
    expect(at('<< /G# 1 >>')).toBeNull();
  });
});
