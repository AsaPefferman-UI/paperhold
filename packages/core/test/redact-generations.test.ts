// References whose generation doesn't match the object with their number (`N 3 R` naming
// `N 0 obj`). pdf-lib resolves nothing for them; pdf.js reads by object number. Redaction reads
// such files with the references rewritten (content/refs.ts), so what it removes is what pdf.js
// shows, and it refuses a file where one number names two objects.
import { PDFArray, PDFDict, PDFDocument, PDFName, PDFRef, PDFString, StandardFonts } from 'pdf-lib';
import { describe, expect, it } from 'vitest';
import { canonicalizeRefs, wrongGeneration } from '../src/content/refs.ts';
import { readersDisagree } from '../src/content/versions.ts';
import { allAnnotationRects } from '../src/content/redact.ts';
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
          message: expect.stringContaining('can be read in more than one way'),
        });
      },
    );
  }

  it('a stale twin no reference reaches: no clash for the rewrite, but the op still refuses', async () => {
    // The review of the first version of this fix: pdf.js may read the twin (an object in an
    // object stream is read without its generation), so any number defined twice is refused,
    // reached or not, by the comparison with the cross-reference table.
    const doc = await PDFDocument.create();
    const ctx = doc.context;
    doc.addPage([612, 792]);
    const a = ctx.register(ctx.obj({ Old: true } as never));
    ctx.assign(PDFRef.of(a.objectNumber, 1), ctx.obj({ New: true } as never));
    doc.catalog.set(PDFName.of('X'), PDFRef.of(a.objectNumber, 1));
    expect(canonicalizeRefs(doc.context)).toEqual({ rewritten: 0, clash: false });
    const bytes = await doc.save({ useObjectStreams: false });
    const loaded = await PDFDocument.load(bytes, { updateMetadata: false });
    expect(readersDisagree(bytes, loaded.context)).toMatch(/defined more than once/);
  });
});

describe('checks that do not rely on the rewrite', () => {
  it('allAnnotationRects treats an /Annots entry with a wrong generation as unreadable', async () => {
    const doc = await PDFDocument.create();
    const ctx = doc.context;
    const page = doc.addPage([612, 792]);
    const link = ctx.register(
      ctx.obj({ Type: 'Annot', Subtype: 'Link', Rect: [80, 695, 150, 710] } as never),
    );
    page.node.set(PDFName.of('Annots'), ctx.obj([wrong(link), PDFRef.of(99999)]));
    expect(wrongGeneration(ctx, wrong(link))).toBe(true);
    expect(wrongGeneration(ctx, PDFRef.of(99999))).toBe(false);
    expect(allAnnotationRects(page)).toBe('unreadable');
    page.node.set(PDFName.of('Annots'), ctx.obj([PDFRef.of(99999)]));
    expect(allAnnotationRects(page)).toEqual([]);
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

describe("readersDisagree: pdf-lib's objects against the cross-reference table", () => {
  const latin1 = (b: Uint8Array) => new TextDecoder('latin1').decode(b);
  const load = (b: Uint8Array) => PDFDocument.load(b, { updateMetadata: false });

  /** A pdf-lib file, then an incremental update appended by hand (a classic xref section). */
  async function updated(
    change: (ids: { root: PDFRef; font: PDFRef; orphan: PDFRef }) => {
      objects: [PDFRef, string][];
      free?: PDFRef[];
      root?: string;
    },
  ): Promise<Uint8Array> {
    const doc = await PDFDocument.create();
    const ctx = doc.context;
    const font = await doc.embedFont(StandardFonts.Helvetica);
    const page = doc.addPage([612, 792]);
    page.node.set(PDFName.of('Contents'), ctx.register(ctx.stream(enc.encode(KEEP))));
    page.node.set(PDFName.of('Resources'), ctx.obj({ Font: { F1: font.ref } }) as PDFDict);
    const orphan = ctx.register(ctx.obj({ Orphan: true } as never));
    const root = ctx.trailerInfo.Root as PDFRef;
    const base = await doc.save({ useObjectStreams: false });
    const prev = Number(/startxref\s+(\d+)\s+%%EOF\s*$/.exec(latin1(base))![1]);
    const size = ctx.largestObjectNumber + 1;
    const plan = change({ root, font: font.ref, orphan });
    let tail = '\n';
    const rows: string[] = [];
    for (const [ref, body] of plan.objects) {
      const at = base.length + tail.length;
      tail += `${ref.objectNumber} ${ref.generationNumber} obj\n${body}\nendobj\n`;
      rows.push(
        `${ref.objectNumber} 1\n${String(at).padStart(10, '0')} ${String(ref.generationNumber).padStart(5, '0')} n \n`,
      );
    }
    for (const ref of plan.free ?? []) {
      rows.push(
        `${ref.objectNumber} 1\n0000000000 ${String(ref.generationNumber + 1).padStart(5, '0')} f \n`,
      );
    }
    const xrefAt = base.length + tail.length;
    tail += `xref\n${rows.join('')}trailer\n<< /Size ${size} /Root ${plan.root ?? `${root.objectNumber} 0 R`} /Prev ${prev} >>\nstartxref\n${xrefAt}\n%%EOF\n`;
    const out = new Uint8Array(base.length + tail.length);
    out.set(base);
    out.set(
      Uint8Array.from(tail, (c) => c.charCodeAt(0)),
      base.length,
    );
    return out;
  }

  it('agrees on files pdf-lib writes, with and without object streams', async () => {
    for (const objectStreams of [false, true]) {
      const bytes = await build('annots', objectStreams);
      const doc = await load(bytes);
      // (This file has a wrong generation in /Annots: a reference, not an object, so the
      // readers agree on every object; the rewrite handles the reference.)
      expect(readersDisagree(bytes, doc.context)).toBe(null);
      const plain = await PDFDocument.create();
      plain.addPage([612, 792]);
      const saved = await plain.save({ useObjectStreams: objectStreams });
      expect(readersDisagree(saved, (await load(saved)).context)).toBe(null);
    }
  });

  it('agrees on an honest incremental update: a new catalog, and an unreached object freed', async () => {
    const bytes = await updated(({ root, orphan }) => ({
      objects: [[root, `<< /Type /Catalog /Pages ${root.objectNumber + 1} 0 R /Extra 1 >>`]],
      free: [orphan],
    }));
    const doc = await load(bytes);
    // (Pages is the object after the catalog in what pdf-lib writes.)
    expect(doc.catalog.get(PDFName.of('Extra'))).toBeDefined();
    expect(readersDisagree(bytes, doc.context)).toBe(null);
  });

  it('refuses an object the table marks free that the document still uses', async () => {
    const bytes = await updated(({ font }) => ({ objects: [], free: [font] }));
    expect(readersDisagree(bytes, (await load(bytes)).context)).toMatch(/not where/);
  });

  it('refuses a table whose newest section names another /Root', async () => {
    const bytes = await updated(({ orphan }) => ({
      objects: [],
      root: `${orphan.objectNumber} 0 R`,
    }));
    expect(readersDisagree(bytes, (await load(bytes)).context)).toMatch(/\/Root/);
  });

  it('refuses an update whose table points at the old copy of an object', async () => {
    const bytes = await updated(({ root }) => ({
      objects: [[root, `<< /Type /Catalog /Pages ${root.objectNumber + 1} 0 R /Extra 1 >>`]],
    }));
    // Point the update's entry back at the original catalog: pdf-lib keeps the new one.
    const text = latin1(bytes);
    const original = text.indexOf(
      `${(await load(bytes)).context.trailerInfo.Root!.toString().split(' ')[0]} 0 obj`,
    );
    const entry = /xref\n(\d+) 1\n(\d{10})/.exec(text.slice(text.lastIndexOf('\nxref\n') + 1))!;
    const doctored = text.replace(
      `${entry[1]} 1\n${entry[2]}`,
      `${entry[1]} 1\n${String(original).padStart(10, '0')}`,
    );
    const b = Uint8Array.from(doctored, (c) => c.charCodeAt(0));
    expect(readersDisagree(b, (await load(b)).context)).toMatch(/differs/);
  });

  it('an unreadable table is not a disagreement unless some number is written twice', async () => {
    const doc = await PDFDocument.create();
    doc.addPage([612, 792]);
    const good = latin1(await doc.save({ useObjectStreams: false }));
    const broken = good.replace(/startxref\s+\d+/, 'startxref\n999999999');
    const b = Uint8Array.from(broken, (c) => c.charCodeAt(0));
    expect(readersDisagree(b, (await load(b)).context)).toBe(null);
    const twice = broken.replace('%%EOF', '%%EOF\n1 0 obj\n<< /Twin true >>\nendobj\n');
    const t = Uint8Array.from(twice, (c) => c.charCodeAt(0));
    expect(readersDisagree(t, (await load(t)).context)).toMatch(/written twice/);
  });
});

describe('what fuzzing found in the comparison', () => {
  /** Objects as strings (body after "N 0 obj"), with a correct classic xref. */
  function plainPdf(objects: string[]): Uint8Array {
    let out = '%PDF-1.7\n';
    const offsets: number[] = [];
    objects.forEach((body, i) => {
      offsets.push(out.length);
      out += `${i + 1} 0 obj\n${body}\nendobj\n`;
    });
    const xref = out.length;
    out += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
    for (const o of offsets) out += `${String(o).padStart(10, '0')} 00000 n \n`;
    out += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
    return Uint8Array.from(out, (c) => c.charCodeAt(0));
  }
  const PAGE_OBJS = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>',
    `<< /Length ${SECRET.length} >>\nstream\n${SECRET}\nendstream`,
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
  ];

  it('an object pdf-lib could not parse, that the page uses, is a disagreement', async () => {
    const objs = [...PAGE_OBJS];
    objs[4] = '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica ] >>';
    const bytes = plainPdf(objs);
    const doc = await PDFDocument.load(bytes, { updateMetadata: false });
    expect(readersDisagree(bytes, doc.context)).toMatch(/can't be read|differs|read back/);
    await expect(redact(bytes)).rejects.toMatchObject({ code: 'invalid_input' });
  });

  it('the check does not change the file it reads (a stream with an indirect /Length)', async () => {
    const objs = [...PAGE_OBJS];
    objs[3] = `<< /Length 6 0 R >>\nstream\n${SECRET}\nendstream`;
    objs.push(`${SECRET.length}`);
    const bytes = plainPdf(objs);
    const doc = await PDFDocument.load(bytes, { updateMetadata: false });
    // (A stream's own toString would set its /Length: compare the dictionary only.)
    const stream = doc.context.lookup(PDFRef.of(4)) as unknown as { dict: PDFDict };
    const before = String(stream.dict);
    expect(before).toContain('6 0 R');
    expect(readersDisagree(bytes, doc.context)).toBe(null);
    expect(String(stream.dict)).toBe(before);
  });

  it('a reference to a number no object has stays nothing in the saved file', async () => {
    const doc = await PDFDocument.create();
    const ctx = doc.context;
    const font = await doc.embedFont(StandardFonts.Helvetica);
    const page = doc.addPage([612, 792]);
    page.node.set(
      PDFName.of('Contents'),
      ctx.register(ctx.stream(enc.encode(`${SECRET}\n${KEEP}`))),
    );
    page.node.set(PDFName.of('Resources'), ctx.obj({ Font: { F1: font.ref } }) as PDFDict);
    const next = ctx.largestObjectNumber + 1;
    // Numbers the saved file's new objects (content, object streams) would otherwise take.
    doc.catalog.set(
      PDFName.of('X'),
      ctx.obj([PDFRef.of(next), PDFRef.of(next + 1), PDFRef.of(next + 2), PDFRef.of(next + 3)]),
    );
    const out = await PDFDocument.load(await redact(await doc.save({ useObjectStreams: false })), {
      updateMetadata: false,
    });
    for (let n = next; n < next + 4; n++) expect(out.context.lookup(PDFRef.of(n))).toBeUndefined();
  });
});
