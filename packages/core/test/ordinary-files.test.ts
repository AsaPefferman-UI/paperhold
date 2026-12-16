// The 1.6.1 stopgap refuses removal from any file whose parts can be read two ways. These are
// files producers write every day: each must still pass the checks, and still redact.
import { readdirSync, readFileSync } from 'node:fs';
import { PDFDict, PDFDocument, PDFName, StandardFonts } from 'pdf-lib';
import { describe, expect, it } from 'vitest';
import { checkRefs } from '../src/content/refs.ts';
import { readersDisagree } from '../src/content/versions.ts';
import { runOp } from './run-op.ts';
import type { EditItem, EditResult } from '../src/ops/edit.ts';
import type { FractionBox, InspectTextResult } from '../src/ops/inspect-text.ts';
import { noopCtx, pageTexts, proofOf } from './helpers.ts';
import { qpdf } from './qpdf.ts';

const enc = new TextEncoder();
const latin = (s: string) => Uint8Array.from(s, (c) => c.charCodeAt(0));
const buf = (b: Uint8Array) => b.slice().buffer as ArrayBuffer;
const SECRET = 'BT /F1 14 Tf 72 700 Td (SECRET 4711) Tj ET';
const KEEP = 'BT /F1 14 Tf 72 500 Td (Keep this line) Tj ET';
const CONTENT = `${SECRET}\n${KEEP}`;
const BOX = { x: 70 / 612, y: 80 / 792, width: 130 / 612, height: 24 / 792 };
const FONT = '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>';
const PAGE =
  '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>';

async function check(bytes: Uint8Array) {
  const doc = await PDFDocument.load(bytes, { updateMetadata: false });
  expect(checkRefs(doc.context)).toEqual({ wrongGeneration: 0, missing: 0, tooLarge: false });
  expect(readersDisagree(bytes, doc.context)).toBe(null);
}

async function redacts(bytes: Uint8Array) {
  const file = { name: 'in.pdf', bytes: buf(bytes) };
  const inspected = await runOp('inspectText', { file }, noopCtx);
  const info = (inspected.data as InspectTextResult).pages;
  const edits: EditItem[] = [{ kind: 'redact', page: 0, hash: info[0]!.hash, ...BOX }];
  const out = await runOp('edit', { file, images: [], edits, unpainted: false }, noopCtx);
  const text = (await pageTexts(out.files[0]!.bytes)).join(' ');
  expect(text).not.toContain('SECRET');
  expect(text).toContain('Keep this line');
  // And the editor's proof passes (no false refusal): its copy with the box unpainted.
  const copy = await runOp('edit', { file, images: [], edits, unpainted: true }, noopCtx);
  expect(await proofFor(bytes, info, copy)).toBe(null);
}

/** The editor's proof of an edit's result against the original. */
async function proofFor(
  original: Uint8Array,
  info: InspectTextResult['pages'],
  out: Awaited<ReturnType<typeof runOp>>,
): Promise<string | null> {
  const proof = (out.data as EditResult).proof!;
  const removed = new Map<number, FractionBox[]>();
  for (const { page, ids } of proof.removedRuns) {
    removed.set(
      page,
      ids.map((id) => info[page]!.runs.find((r) => r.id === id)!.box),
    );
  }
  return proofOf(original, out.files[0]!.bytes, removed);
}

/** Classic xref; objects in the order given; `extra` before the trailer's end. */
function classic(objects: [num: number, body: string][], size: number, trailer = ''): Uint8Array {
  let out = '%PDF-1.4\n%\xe2\xe3\xcf\xd3\n';
  const at = new Map<number, number>();
  for (const [num, body] of objects) {
    at.set(num, out.length);
    out += `${num} 0 obj\n${body}\nendobj\n`;
  }
  const xref = out.length;
  out += `xref\n0 ${size}\n0000000000 65535 f \n`;
  for (let n = 1; n < size; n++) {
    const o = at.get(n);
    out += o === undefined ? '0000000000 00001 f \n' : `${String(o).padStart(10, '0')} 00000 n \n`;
  }
  out += `trailer\n<< /Size ${size} /Root 1 0 R ${trailer}>>\nstartxref\n${xref}\n%%EOF\n`;
  return latin(out);
}

describe('ordinary files still pass the checks and redact', () => {
  it('every fixture in the corpus that opens passes the checks', async () => {
    const dir = new URL('../fixtures/corpus/', import.meta.url);
    const checked: string[] = [];
    for (const name of readdirSync(dir).filter((n) => n.endsWith('.pdf'))) {
      const bytes = new Uint8Array(readFileSync(new URL(name, dir)));
      let doc: PDFDocument;
      try {
        doc = await PDFDocument.load(bytes, { updateMetadata: false, ignoreEncryption: true });
      } catch {
        continue; // not a PDF, empty or truncated: refused as damaged before any check
      }
      if (doc.isEncrypted) continue; // refused as encrypted before any check
      // Built to be hostile (arrays nested past pdf-lib's parser): an object pdf-lib can't read
      // is a disagreement, and removal is refused.
      if (name === 'nested-bomb.pdf') {
        expect(readersDisagree(bytes, doc.context)).toMatch(/can't be read/);
        continue;
      }
      // Built with a broken table: removal is refused rather than guessing how pdf.js rebuilds it.
      if (name === 'broken-xref.pdf') {
        expect(readersDisagree(bytes, doc.context)).toMatch(/table can't be read/);
        continue;
      }
      expect(checkRefs(doc.context), name).toEqual({
        wrongGeneration: 0,
        missing: 0,
        tooLarge: false,
      });
      expect(readersDisagree(bytes, doc.context), name).toBe(null);
      checked.push(name);
    }
    expect(checked.length).toBeGreaterThanOrEqual(9);
  }, 60_000);

  // One case per corpus file, so each has its own time budget and a slow file is named (CI's
  // coverage run took 145 s for all of them in one test).
  const corpus = new URL('../fixtures/corpus/', import.meta.url);
  // large-page-count.pdf has 1,000 pages, each edited and rendered by the proof (113 s under
  // coverage locally): its pages are split into ten cases of 100.
  const CHUNK = 100;
  type Case = [label: string, name: string, from: number, to: number];
  const cases: Case[] = readdirSync(corpus)
    .filter((n) => n.endsWith('.pdf'))
    .flatMap((n): Case[] =>
      n === 'large-page-count.pdf'
        ? Array.from({ length: 10 }, (_, k): Case => {
            const from = k * CHUNK;
            return [`${n}, pages ${from + 1} to ${from + CHUNK}`, n, from, from + CHUNK];
          })
        : [[n, n, 0, Infinity]],
    );
  const proven = new Set<string>();
  it.each(cases)(
    'the proof passes removing the first run of each page of %s, if it has text',
    async (_label, name, from, to) => {
      const bytes = new Uint8Array(readFileSync(new URL(name, corpus)));
      const file = { name, bytes: buf(bytes) };
      let info: InspectTextResult['pages'];
      try {
        info = ((await runOp('inspectText', { file }, noopCtx)).data as InspectTextResult).pages;
      } catch {
        return; // refused before anything is removed
      }
      const edits: EditItem[] = info.flatMap((p, page) =>
        p.runs.length > 0 && page >= from && page < to
          ? [{ kind: 'removeText', page, hash: p.hash, runs: [p.runs[0]!.id] }]
          : [],
      );
      if (edits.length === 0) return;
      let out;
      try {
        out = await runOp('edit', { file, images: [], edits, unpainted: true }, noopCtx);
      } catch (e) {
        // Refused by core's first gate: only the files built to be read two ways.
        expect(['broken-xref.pdf', 'nested-bomb.pdf'], `${name}: ${String(e)}`).toContain(name);
        return;
      }
      expect(await proofFor(bytes, info, out), name).toBe(null);
      proven.add(name);
    },
    60_000,
  );

  it('the proof was checked on at least 3 corpus files (the cases above run first)', () => {
    expect(proven.size).toBeGreaterThanOrEqual(3);
  });

  it('a pdf-lib file, with and without object streams', async () => {
    for (const useObjectStreams of [false, true]) {
      const doc = await PDFDocument.create();
      const font = await doc.embedFont(StandardFonts.Helvetica);
      const page = doc.addPage([612, 792]);
      page.node.set(
        PDFName.of('Contents'),
        doc.context.register(doc.context.flateStream(enc.encode(CONTENT))),
      );
      page.node.set(
        PDFName.of('Resources'),
        doc.context.obj({ Font: { F1: font.ref } }) as PDFDict,
      );
      const bytes = await doc.save({ useObjectStreams });
      await check(bytes);
      await redacts(bytes);
    }
  });

  it('LibreOffice-style: content first, catalog last, /Length written after its stream, free gaps', async () => {
    const bytes = classic(
      [
        [4, `<< /Length 6 0 R >>\nstream\n${CONTENT}\nendstream`],
        [6, `${CONTENT.length}`],
        [5, FONT],
        [3, PAGE],
        [2, '<< /Type /Pages /Kids [3 0 R] /Count 1 >>'],
        [9, '<< /Producer (LibreOffice 24.8) /CreationDate (D:20261201120000Z) >>'],
        [1, '<< /Type /Catalog /Pages 2 0 R /Lang (en-GB) >>'],
      ],
      10,
      '/Info 9 0 R /ID [ <0123456789ABCDEF0123456789ABCDEF> <0123456789ABCDEF0123456789ABCDEF> ] ',
    );
    await check(bytes);
    await redacts(bytes);
  });

  it('Word-style hybrid: a classic table plus /XRefStm for objects in an object stream', async () => {
    // Objects 1-6 are plain and in the classic table (0 7); the font (7) and the info (8) are
    // packed in object stream 5, beyond the table, and listed by cross-reference stream 6, which
    // /XRefStm names. (pdf.js keeps a table entry first, even a free one, so a hybrid writer
    // leaves packed objects out of the table.)
    let out = '%PDF-1.7\n%\xe2\xe3\xcf\xd3\n';
    const at = new Map<number, number>();
    const put = (num: number, body: string) => {
      at.set(num, out.length);
      out += `${num} 0 obj\n${body}\nendobj\n`;
    };
    put(1, '<< /Type /Catalog /Pages 2 0 R >>');
    put(2, '<< /Type /Pages /Kids [3 0 R] /Count 1 >>');
    put(3, PAGE.replace('/F1 5 0 R', '/F1 7 0 R'));
    put(4, `<< /Length ${CONTENT.length} >>\nstream\n${CONTENT}\nendstream`);
    const packed = [FONT, '<< /Producer (Microsoft\xae Word for Microsoft 365) >>'];
    const head = `7 0 8 ${packed[0]!.length + 1} `;
    const data = `${head}${packed[0]} ${packed[1]}`;
    put(
      5,
      `<< /Type /ObjStm /N 2 /First ${head.length} /Length ${data.length} >>\nstream\n${data}\nendstream`,
    );
    const row = (type: number, a: number, b: number) =>
      String.fromCharCode(type, (a >> 24) & 255, (a >> 16) & 255, (a >> 8) & 255, a & 255, b);
    const stmAt = out.length;
    at.set(6, stmAt);
    const rows = row(2, 5, 0) + row(2, 5, 1);
    out += `6 0 obj\n<< /Type /XRef /Size 9 /W [1 4 1] /Index [7 2] /Length ${rows.length} >>\nstream\n${rows}\nendstream\nendobj\n`;
    const xref = out.length;
    out += 'xref\n0 7\n0000000000 65535 f \n';
    for (let n = 1; n < 7; n++) out += `${String(at.get(n)!).padStart(10, '0')} 00000 n \n`;
    out += `trailer\n<< /Size 9 /Root 1 0 R /Info 8 0 R /XRefStm ${stmAt} >>\nstartxref\n${xref}\n%%EOF\n`;
    const bytes = latin(out);
    await check(bytes);
    await redacts(bytes);
  });

  it('qpdf output: rewritten with object streams generated', async () => {
    const base = classic(
      [
        [1, '<< /Type /Catalog /Pages 2 0 R >>'],
        [2, '<< /Type /Pages /Kids [3 0 R] /Count 1 >>'],
        [3, PAGE],
        [4, `<< /Length ${CONTENT.length} >>\nstream\n${CONTENT}\nendstream`],
        [5, FONT],
      ],
      6,
    );
    const r = await qpdf(['--object-streams=generate', '/in.pdf', '/out.pdf'], { 'in.pdf': base }, [
      'out.pdf',
    ]);
    expect(r.code === 0 || r.code === 3, r.stderr).toBe(true);
    const bytes = r.files['out.pdf']!;
    await check(bytes);
    await redacts(bytes);
  });

  it('a linearized file (qpdf --linearize), with and without object streams', async () => {
    const doc = await PDFDocument.create();
    const font = await doc.embedFont(StandardFonts.Helvetica);
    for (let i = 0; i < 3; i++) {
      const page = doc.addPage([612, 792]);
      page.node.set(
        PDFName.of('Contents'),
        doc.context.register(doc.context.flateStream(enc.encode(i === 0 ? CONTENT : KEEP))),
      );
      page.node.set(
        PDFName.of('Resources'),
        doc.context.obj({ Font: { F1: font.ref } }) as PDFDict,
      );
    }
    const base = await doc.save({ useObjectStreams: false });
    for (const streams of ['disable', 'generate']) {
      const r = await qpdf(
        ['--linearize', `--object-streams=${streams}`, '/in.pdf', '/out.pdf'],
        { 'in.pdf': base },
        ['out.pdf'],
      );
      expect(r.code === 0 || r.code === 3, r.stderr).toBe(true);
      const bytes = r.files['out.pdf']!;
      expect(new TextDecoder('latin1').decode(bytes.subarray(0, 1024))).toContain('/Linearized');
      await check(bytes);
      await redacts(bytes);
    }
  });

  it('an incremental update that changes the content and appends a new section', async () => {
    const base = classic(
      [
        [1, '<< /Type /Catalog /Pages 2 0 R >>'],
        [2, '<< /Type /Pages /Kids [3 0 R] /Count 1 >>'],
        [3, PAGE],
        [4, `<< /Length 5 >>\nstream\nq Q\n\nendstream`],
        [5, FONT],
      ],
      6,
    );
    // A new copy of object 4 at a new offset: still one definition per number? No, two "4 0
    // obj" headers. pdf-lib keeps the last, the table points at the last: both read the same.
    let tail = '';
    const offset = base.length;
    tail += `4 0 obj\n<< /Length ${CONTENT.length} >>\nstream\n${CONTENT}\nendstream\nendobj\n`;
    const xref = base.length + tail.length;
    const prev = Number(/startxref\n(\d+)/.exec(new TextDecoder('latin1').decode(base))![1]);
    tail += `xref\n4 1\n${String(offset).padStart(10, '0')} 00000 n \ntrailer\n<< /Size 6 /Root 1 0 R /Prev ${prev} >>\nstartxref\n${xref}\n%%EOF\n`;
    const bytes = new Uint8Array(base.length + tail.length);
    bytes.set(base);
    bytes.set(latin(tail), base.length);
    await check(bytes);
    await redacts(bytes);
  });
});
