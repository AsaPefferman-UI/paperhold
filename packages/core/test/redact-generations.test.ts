// References whose generation doesn't match the object with their number (`N 3 R` naming
// `N 0 obj`), or that name no object. pdf-lib resolves nothing for them; pdf.js may read a
// packed or cached object by number. Removal (redaction included) is refused for such files
// (content/refs.ts), and for files where one number names two objects (content/versions.ts).
import { PDFArray, PDFDict, PDFDocument, PDFName, PDFRef, PDFString, StandardFonts } from 'pdf-lib';
import { describe, expect, it } from 'vitest';
import { checkRefs, wrongGeneration } from '../src/content/refs.ts';
import { readersDisagree, strayHeader } from '../src/content/versions.ts';
import { allAnnotationRects } from '../src/content/redact.ts';
import { runOp } from '../src/dispatch.ts';
import type { EditItem } from '../src/ops/edit.ts';
import type { InspectTextResult } from '../src/ops/inspect-text.ts';
import { noopCtx } from './helpers.ts';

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

describe('a reference with a wrong generation refuses removal, wherever it is', () => {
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
      it(`a wrong generation in ${where} (object streams: ${objectStreams}) is refused`, async () => {
        const bytes = await build(where, objectStreams);
        // (qpdf drops an object named only with the wrong generation, so look at the bytes.)
        expect(new TextDecoder('latin1').decode(bytes)).toContain('SECRET 4711');
        const doc = await PDFDocument.load(bytes, { updateMetadata: false });
        expect(checkRefs(doc.context).wrongGeneration).toBeGreaterThan(0);
        await expect(redact(bytes)).rejects.toMatchObject({
          code: 'invalid_input',
          message: expect.stringContaining('can be read in more than one way'),
        });
      });
    }
  }

  it('inspectText marks the page of a link named with a wrong generation as unreadable', async () => {
    // The editor then needs the page as a picture for a box there, before core refuses.
    const pages = await inspect(await build('annots', true));
    expect(pages[0]!.annotations).toEqual([
      expect.objectContaining({ x: 0, y: 0, width: 1, height: 1 }),
    ]);
  });

  it('removing text, not only redacting, is refused', async () => {
    const bytes = await build('contents', false);
    const info = await inspect(bytes);
    const edits: EditItem[] = [{ kind: 'removeText', page: 0, hash: info[0]!.hash, runs: [0] }];
    await expect(
      runOp(
        'edit',
        { file: { name: 'in.pdf', bytes: buf(bytes) }, images: [], edits, unpainted: false },
        noopCtx,
      ),
    ).rejects.toMatchObject({ code: 'invalid_input' });
  });

  it('a reference to a number no object has is refused too', async () => {
    const doc = await PDFDocument.create();
    const ctx = doc.context;
    const font = await doc.embedFont(StandardFonts.Helvetica);
    const page = doc.addPage([612, 792]);
    page.node.set(
      PDFName.of('Contents'),
      ctx.register(ctx.stream(enc.encode(`${SECRET}\n${KEEP}`))),
    );
    page.node.set(PDFName.of('Resources'), ctx.obj({ Font: { F1: font.ref } }) as PDFDict);
    // Saving makes new objects (an object stream, a content stream) that could take this number.
    doc.catalog.set(PDFName.of('X'), PDFRef.of(ctx.largestObjectNumber + 1));
    const bytes = await doc.save({ useObjectStreams: false });
    expect(checkRefs((await PDFDocument.load(bytes)).context).missing).toBe(1);
    await expect(redact(bytes)).rejects.toMatchObject({ code: 'invalid_input' });
  });

  it('adding text to such a file is still allowed (nothing is removed)', async () => {
    const bytes = await build('annots', false);
    const out = await runOp(
      'edit',
      {
        file: { name: 'in.pdf', bytes: buf(bytes) },
        images: [],
        edits: [
          {
            kind: 'text',
            page: 0,
            x: 0.1,
            y: 0.1,
            text: 'Added',
            font: 'sans',
            bold: false,
            italic: false,
            size: 12,
            color: '#000000',
          } as EditItem,
        ],
        unpainted: false,
      },
      noopCtx,
    );
    expect(out.files[0]!.bytes.length).toBeGreaterThan(0);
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
        await expect(redact(bytes)).rejects.toMatchObject({
          code: 'invalid_input',
          message: expect.stringContaining('can be read in more than one way'),
        });
      },
    );
  }

  it('a stale twin no reference reaches is still refused', async () => {
    // The review of the first version of this fix: pdf.js may read the twin (an object in an
    // object stream is read without its generation), so any number defined twice is refused,
    // reached or not, by the comparison with the cross-reference table.
    const doc = await PDFDocument.create();
    const ctx = doc.context;
    doc.addPage([612, 792]);
    const a = ctx.register(ctx.obj({ Old: true } as never));
    ctx.assign(PDFRef.of(a.objectNumber, 1), ctx.obj({ New: true } as never));
    doc.catalog.set(PDFName.of('X'), PDFRef.of(a.objectNumber, 1));
    const bytes = await doc.save({ useObjectStreams: false });
    const loaded = await PDFDocument.load(bytes, { updateMetadata: false });
    expect(readersDisagree(bytes, loaded.context)).toMatch(/defined more than once/);
  });
});

describe('the reference checks', () => {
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

  it('checkRefs counts and changes nothing', async () => {
    const doc = await PDFDocument.create();
    const ctx = doc.context;
    doc.addPage([612, 792]);
    expect(checkRefs(ctx)).toEqual({ wrongGeneration: 0, missing: 0, tooLarge: false });
    const x = ctx.register(ctx.obj({ Y: true } as never));
    doc.catalog.set(PDFName.of('X'), ctx.obj([wrong(x), PDFRef.of(99999), wrong(x)]));
    expect(checkRefs(ctx)).toEqual({ wrongGeneration: 1, missing: 1, tooLarge: false });
    expect(String(doc.catalog.get(PDFName.of('X')))).toBe(
      `[ ${x.objectNumber} 3 R 99999 0 R ${x.objectNumber} 3 R ]`,
    );
  });
});

describe("readersDisagree: pdf-lib's objects against the cross-reference table", () => {
  const latin1 = (b: Uint8Array) => new TextDecoder('latin1').decode(b);
  const load = (b: Uint8Array) => PDFDocument.load(b, { updateMetadata: false });

  /** A pdf-lib file, then an incremental update appended by hand (a classic xref section). */
  async function updated(
    change: (ids: { root: PDFRef; font: PDFRef; orphan: PDFRef; pages: PDFRef }) => {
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
    const pages = doc.catalog.get(PDFName.of('Pages')) as PDFRef;
    const plan = change({ root, font: font.ref, orphan, pages });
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
      // readers agree on every object; checkRefs refuses the reference.)
      expect(readersDisagree(bytes, doc.context)).toBe(null);
      const plain = await PDFDocument.create();
      plain.addPage([612, 792]);
      const saved = await plain.save({ useObjectStreams: objectStreams });
      expect(readersDisagree(saved, (await load(saved)).context)).toBe(null);
    }
  });

  it('agrees on an honest incremental update: a new catalog, and an unreached object freed', async () => {
    const bytes = await updated(({ root, orphan, pages }) => ({
      objects: [[root, `<< /Type /Catalog /Pages ${pages.objectNumber} 0 R /Extra 1 >>`]],
      free: [orphan],
    }));
    const doc = await load(bytes);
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
    const bytes = await updated(({ root, pages }) => ({
      objects: [[root, `<< /Type /Catalog /Pages ${pages.objectNumber} 0 R /Extra 1 >>`]],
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

  it('an unreadable table is refused (how pdf.js would rebuild it is not modelled)', async () => {
    const doc = await PDFDocument.create();
    doc.addPage([612, 792]);
    const good = latin1(await doc.save({ useObjectStreams: false }));
    const broken = good.replace(/startxref\s+\d+/, 'startxref\n999999999');
    const b = Uint8Array.from(broken, (c) => c.charCodeAt(0));
    expect(readersDisagree(b, (await load(b)).context)).toMatch(/can't be read/);
  });

  describe('the first gate refuses what it cannot compare', () => {
    const base = async () => {
      const doc = await PDFDocument.create();
      doc.addPage([612, 792]);
      return latin1(await doc.save({ useObjectStreams: false }));
    };
    const bytes = (s: string) => Uint8Array.from(s, (c) => c.charCodeAt(0));
    const why = async (s: string) => readersDisagree(bytes(s), (await load(bytes(s))).context);

    it('bytes before %PDF-', async () => {
      expect(await why(`junk\n${await base()}`)).toMatch(/before the %PDF- header/);
    });

    it('a newest trailer without /Root', async () => {
      const s = (await base()).replace(/\/Root \d+ 0 R/, '');
      // pdf-lib still finds the catalog by scanning; the table names none.
      expect(await why(s)).not.toBe(null);
    });

    for (const [name, header] of [
      ['a generation of six digits', '3 000000 obj'],
      ['an object number of eleven digits', '12345678901 0 obj'],
      ['a header split by a comment', '3 0 %x\nobj'],
    ] as const) {
      it(`an "obj" keyword the header scan does not count: ${name}`, async () => {
        const s = (await base()).replace('%%EOF', `%%EOF\n% ${header} << >>\n`);
        expect(strayHeader(bytes(s))).not.toBe(null);
        expect(await why(s)).toMatch(/object header at byte \d+/);
      });
    }

    describe('a page tree the two readers walk differently (review 3)', () => {
      /** Objects 1..n with a classic table; 1 is the catalog, 2 the root /Pages. */
      const tree = (bodies: string[]) => {
        let out = '%PDF-1.7\n';
        const at: number[] = [];
        bodies.forEach((b, i) => {
          at.push(out.length);
          out += `${i + 1} 0 obj\n${b}\nendobj\n`;
        });
        const x = out.length;
        out += `xref\n0 ${bodies.length + 1}\n0000000000 65535 f \n`;
        for (const o of at) out += `${String(o).padStart(10, '0')} 00000 n \n`;
        out += `trailer\n<< /Size ${bodies.length + 1} /Root 1 0 R >>\nstartxref\n${x}\n%%EOF\n`;
        return out;
      };
      const PG = '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] >>';
      const CAT = '<< /Type /Catalog /Pages 2 0 R >>';
      for (const [name, bodies, reason] of [
        [
          'an honest two-level tree',
          [
            CAT,
            '<< /Type /Pages /Kids [3 0 R 4 0 R] /Count 2 >>',
            '<< /Type /Pages /Parent 2 0 R /Kids [5 0 R] /Count 1 >>',
            PG,
            PG,
          ],
          null,
        ],
        [
          '/Count lower than the leaves',
          [CAT, '<< /Type /Pages /Kids [3 0 R 4 0 R] /Count 1 >>', PG, PG],
          /Count 1 but has 2/,
        ],
        [
          '/Count higher than the leaves',
          [CAT, '<< /Type /Pages /Kids [3 0 R] /Count 2 >>', PG],
          /Count 2 but has 1/,
        ],
        [
          'a kid without /Type',
          [
            CAT,
            '<< /Type /Pages /Kids [3 0 R 4 0 R] /Count 2 >>',
            PG,
            '<< /Parent 2 0 R /MediaBox [0 0 612 792] >>',
          ],
          /neither \/Page nor \/Pages/,
        ],
        [
          'a kid that is not a reference',
          [CAT, `<< /Type /Pages /Kids [3 0 R ${PG}] /Count 2 >>`, PG],
          /not a reference/,
        ],
        [
          'the same page twice',
          [CAT, '<< /Type /Pages /Kids [3 0 R 3 0 R] /Count 2 >>', PG],
          /reached twice/,
        ],
        [
          'a cycle',
          [
            CAT,
            '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
            '<< /Type /Pages /Parent 2 0 R /Kids [2 0 R] /Count 1 >>',
          ],
          /reached twice/,
        ],
        [
          'a /Page with /Kids',
          [
            CAT,
            '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
            '<< /Type /Page /Parent 2 0 R /Kids [] /MediaBox [0 0 612 792] >>',
          ],
          /also has \/Kids/,
        ],
      ] as const) {
        it(name, async () => {
          const reason2 = await why(tree([...bodies]));
          if (reason === null) expect(reason2).toBe(null);
          else expect(reason2).toMatch(reason);
        });
      }
    });

    it('the word "obj" in text, and "endobj", are not headers', async () => {
      const s = `${await base()}\n(an obj here) (3 0 endobj)\n`;
      expect(strayHeader(bytes(s))).toBe(null);
    });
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
});
