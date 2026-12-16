// References whose generation doesn't match the object with their number (`N 3 R` naming
// `N 0 obj`). pdf-lib resolves nothing for them; pdf.js reads by object number. Redaction reads
// such files with the references rewritten (content/refs.ts), so what it removes is what pdf.js
// shows, and it refuses a file where one number names two objects.
import { PDFArray, PDFDict, PDFDocument, PDFName, PDFRef, PDFString, StandardFonts } from 'pdf-lib';
import { describe, expect, it } from 'vitest';
import { canonicalizeRefs, wrongGeneration } from '../src/content/refs.ts';
import { pageAnnotations } from '../src/content/redact.ts';
import { runOp } from '../src/dispatch.ts';
import type { EditItem } from '../src/ops/edit.ts';
import type { InspectTextResult } from '../src/ops/inspect-text.ts';
import { noopCtx, pageTexts } from './helpers.ts';
import { qpdf } from './qpdf.ts';

const enc = new TextEncoder();
const buf = (b: Uint8Array) => b.slice().buffer as ArrayBuffer;
const SECRET = 'BT /F1 14 Tf 72 700 Td (SECRET 4711) Tj ET';
const KEEP = 'BT /F1 14 Tf 72 500 Td (Keep this line) Tj ET';
const BOX = { x: 70 / 612, y: 80 / 792, width: 130 / 612, height: 24 / 792 };
const wrong = (r: PDFRef) => PDFRef.of(r.objectNumber, 3);

type Where = 'contents' | 'contentsArray' | 'resources' | 'font' | 'xobject' | 'kids' | 'annots';

async function build(where: Where, objectStreams: boolean): Promise<Uint8Array> {
  const doc = await PDFDocument.create();
  const ctx = doc.context;
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const page = doc.addPage([612, 792]);
  let body = `${SECRET}\n${KEEP}`;
  let form: PDFRef | undefined;
  if (where === 'xobject') {
    form = ctx.register(
      ctx.stream(enc.encode(SECRET), {
        Type: 'XObject',
        Subtype: 'Form',
        BBox: [0, 0, 612, 792],
        Resources: { Font: { F1: font.ref } },
      } as never),
    );
    body = `/Fm1 Do\n${KEEP}`;
  }
  const content = ctx.register(ctx.stream(enc.encode(body)));
  page.node.set(
    PDFName.of('Contents'),
    where === 'contents'
      ? wrong(content)
      : where === 'contentsArray'
        ? ctx.obj([wrong(content)])
        : content,
  );
  const res = ctx.register(
    ctx.obj({
      Font: { F1: where === 'font' ? wrong(font.ref) : font.ref },
      ...(form ? { XObject: { Fm1: wrong(form) } } : {}),
    } as never),
  );
  page.node.set(PDFName.of('Resources'), where === 'resources' ? wrong(res) : res);
  if (where === 'kids') {
    // pdf.js shows this page first; pdf-lib (reading exactly) would skip it and call the
    // second page "page 0". An exact reference elsewhere keeps the object in the file.
    const second = doc.addPage([612, 792]);
    second.node.set(PDFName.of('Contents'), ctx.register(ctx.stream(enc.encode(KEEP))));
    second.node.set(PDFName.of('Resources'), ctx.obj({ Font: { F1: font.ref } }) as PDFDict);
    const pages = ctx.lookup(doc.catalog.get(PDFName.of('Pages'))) as PDFDict;
    (pages.get(PDFName.of('Kids')) as PDFArray).set(0, wrong(page.ref));
    doc.catalog.set(PDFName.of('OpenAction'), ctx.obj([page.ref, PDFName.of('Fit')]));
  }
  if (where === 'annots') {
    const link = ctx.register(
      ctx.obj({
        Type: 'Annot',
        Subtype: 'Link',
        Rect: [80, 695, 150, 710],
        A: { S: 'URI', URI: PDFString.of('https://example.invalid/GENLINK') },
      } as never),
    );
    page.node.set(PDFName.of('Annots'), ctx.obj([wrong(link)]));
    doc.catalog.set(PDFName.of('OpenAction'), ctx.obj({ Keep: link } as never));
  }
  return doc.save({ useObjectStreams: objectStreams });
}

async function inspect(bytes: Uint8Array) {
  const out = await runOp('inspectText', { file: { name: 'in.pdf', bytes: buf(bytes) } }, noopCtx);
  return (out.data as InspectTextResult).pages;
}

async function redact(bytes: Uint8Array) {
  const info = await inspect(bytes);
  const edits: EditItem[] = [{ kind: 'redact', page: 0, hash: info[0]!.hash, ...BOX }];
  const out = await runOp(
    'edit',
    { file: { name: 'in.pdf', bytes: buf(bytes) }, images: [], edits, unpainted: false },
    noopCtx,
  );
  return out.files[0]!.bytes;
}

async function plain(bytes: Uint8Array): Promise<string> {
  const r = await qpdf(
    ['--qdf', '--object-streams=disable', '--stream-data=uncompress', '/in.pdf', '/out.pdf'],
    { 'in.pdf': bytes },
    ['out.pdf'],
  );
  expect(r.code === 0 || r.code === 3, r.stderr).toBe(true);
  return new TextDecoder('latin1').decode(r.files['out.pdf']);
}

describe('redaction reads references by object number, as pdf.js does', () => {
  for (const where of [
    'contents',
    'contentsArray',
    'resources',
    'font',
    'xobject',
    'kids',
    'annots',
  ] as Where[]) {
    for (const objectStreams of [false, true]) {
      it(`a wrong generation in ${where} (object streams: ${objectStreams}) leaves nothing under the box`, async () => {
        const bytes = await build(where, objectStreams);
        // (qpdf drops an object named only with the wrong generation, so look at the bytes.)
        expect(new TextDecoder('latin1').decode(bytes)).toContain('SECRET 4711');
        let out: Uint8Array;
        try {
          out = await redact(bytes);
        } catch (e) {
          expect((e as { code?: string }).code, String(e)).toBe('invalid_input');
          return;
        }
        const raw = await plain(out);
        expect(raw).not.toContain('SECRET 4711');
        expect(raw).not.toContain('GENLINK');
        const texts = await pageTexts(out);
        expect(texts.join(' ')).not.toContain('SECRET');
        expect(texts.join(' ')).toContain('Keep this line');
        // The saved file names every part exactly: both readers read it the same way.
        expect(canonicalizeRefs((await PDFDocument.load(out)).context, false)).toEqual({
          rewritten: 0,
          clash: false,
        });
      });
    }
  }

  it('inspectText sees a link named with a wrong generation, as the viewer does', async () => {
    const pages = await inspect(await build('annots', true));
    expect(pages[0]!.annotations).toEqual([
      expect.objectContaining({ kind: 'link', locked: false }),
    ]);
  });

  it('the kids case: page 0 is the page pdf.js shows first', async () => {
    const pages = await inspect(await build('kids', true));
    expect(pages.length).toBe(2);
    // The first page has the secret line and the kept line; the second only the kept line.
    expect(pages.map((p) => p.runs.length)).toEqual([2, 1]);
  });
});

describe('one number naming two objects is refused', () => {
  async function twoGenerations(mismatch: boolean): Promise<Uint8Array> {
    const doc = await PDFDocument.create();
    const ctx = doc.context;
    const font = await doc.embedFont(StandardFonts.Helvetica);
    const page = doc.addPage([612, 792]);
    page.node.set(
      PDFName.of('Contents'),
      ctx.register(ctx.stream(enc.encode(`${SECRET}\n${KEEP}`))),
    );
    page.node.set(PDFName.of('Resources'), ctx.obj({ Font: { F1: font.ref } }) as PDFDict);
    const a = ctx.register(
      ctx.obj({ Type: 'Annot', Subtype: 'Link', Rect: [300, 300, 320, 320] } as never),
    );
    const b = PDFRef.of(a.objectNumber, 1);
    ctx.assign(b, ctx.obj({ Type: 'Annot', Subtype: 'Link', Rect: [80, 695, 150, 710] } as never));
    page.node.set(PDFName.of('Annots'), ctx.obj(mismatch ? [wrong(a)] : [a, b]));
    return doc.save({ useObjectStreams: false });
  }

  for (const mismatch of [false, true]) {
    it(
      mismatch ? 'a wrong generation that could mean either object' : 'both objects reached',
      async () => {
        const bytes = await twoGenerations(mismatch);
        const doc = await PDFDocument.load(bytes);
        expect(canonicalizeRefs(doc.context).clash).toBe(true);
        await expect(redact(bytes)).rejects.toMatchObject({
          code: 'invalid_input',
          message: expect.stringContaining('one object number for different parts'),
        });
      },
    );
  }

  it('a stale object no reference reaches is not a clash', async () => {
    const doc = await PDFDocument.create();
    const ctx = doc.context;
    doc.addPage([612, 792]);
    const a = ctx.register(ctx.obj({ Old: true } as never));
    ctx.assign(PDFRef.of(a.objectNumber, 1), ctx.obj({ New: true } as never));
    doc.catalog.set(PDFName.of('X'), PDFRef.of(a.objectNumber, 1));
    expect(canonicalizeRefs(doc.context)).toEqual({ rewritten: 0, clash: false });
  });
});

describe('checks that do not rely on the rewrite', () => {
  it('pageAnnotations treats an /Annots entry with a wrong generation as unreadable', async () => {
    const doc = await PDFDocument.create();
    const ctx = doc.context;
    const page = doc.addPage([612, 792]);
    const link = ctx.register(
      ctx.obj({ Type: 'Annot', Subtype: 'Link', Rect: [80, 695, 150, 710] } as never),
    );
    page.node.set(PDFName.of('Annots'), ctx.obj([wrong(link), PDFRef.of(99999)]));
    expect(wrongGeneration(ctx, wrong(link))).toBe(true);
    expect(wrongGeneration(ctx, PDFRef.of(99999))).toBe(false);
    expect(pageAnnotations(page)).toBe('unreadable');
    page.node.set(PDFName.of('Annots'), ctx.obj([PDFRef.of(99999)]));
    expect(pageAnnotations(page)).toEqual([]);
  });

  it('the write-free walk reports a mismatch without changing the file', async () => {
    const doc = await PDFDocument.create();
    const ctx = doc.context;
    doc.addPage([612, 792]);
    const x = ctx.register(ctx.obj({ Y: true } as never));
    doc.catalog.set(PDFName.of('X'), wrong(x));
    expect(canonicalizeRefs(ctx, false)).toEqual({ rewritten: 1, clash: false });
    expect(doc.catalog.get(PDFName.of('X'))).toBe(wrong(x));
    expect(canonicalizeRefs(ctx)).toEqual({ rewritten: 1, clash: false });
    expect(doc.catalog.get(PDFName.of('X'))).toBe(x);
  });
});
