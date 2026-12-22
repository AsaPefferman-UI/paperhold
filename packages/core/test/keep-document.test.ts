// What isn't on a page (form, bookmarks, attachments, labels, properties) survives Organize and an
// insert, and a page taken out leaves nothing behind, whatever else in the file pointed at it.
import { readdirSync, readFileSync } from 'node:fs';
import {
  decodePDFRawStream,
  PDFArray,
  type PDFContext,
  PDFDict,
  PDFDocument,
  PDFHexString,
  PDFName,
  PDFNumber,
  type PDFObject,
  PDFPageLeaf,
  PDFRawStream,
  PDFString,
} from 'pdf-lib';
import { describe, expect, it } from 'vitest';
import { fixtureBuffer } from '../fixtures/corpus.ts';
import { expectValidPdf, noopCtx, openWithPdfjs, pageTexts, renderPage } from './helpers.ts';
import { qpdfCheck } from './qpdf.ts';
import { runOp } from './run-op.ts';
import { nodeServices } from './services.ts';

const N = (s: string) => PDFName.of(s);
const str = (s: string) => PDFString.of(s);
const SIZE: [number, number] = [300, 300];

/**
 * Everything the file holds: each object, also ones nothing refers to (qpdf would leave those
 * out), with its strings as text and its streams decoded.
 */
async function raw(bytes: Uint8Array): Promise<string> {
  const { context } = await PDFDocument.load(bytes, { updateMetadata: false });
  const out: string[] = [];
  for (const [, top] of context.enumerateIndirectObjects()) {
    const stack: PDFObject[] = [top];
    while (stack.length > 0) {
      const o = stack.pop()!;
      if (o instanceof PDFString || o instanceof PDFHexString) out.push(o.decodeText());
      else if (o instanceof PDFName) out.push(String(o));
      else if (o instanceof PDFArray) stack.push(...o.asArray());
      else if (o instanceof PDFDict) {
        out.push(...o.keys().map(String));
        if (o instanceof PDFPageLeaf) out.push('/Type /Page');
        stack.push(...o.values());
      } else if (o instanceof PDFRawStream) {
        stack.push(o.dict);
        let text = Buffer.from(o.contents).toString('latin1');
        try {
          text = Buffer.from(decodePDFRawStream(o).decode()).toString('latin1');
        } catch {
          // A picture: as it is.
        }
        out.push(text);
        for (const m of text.matchAll(/<([0-9a-fA-F]+)>/g))
          out.push(Buffer.from(m[1]!, 'hex').toString('latin1'));
      }
    }
  }
  return out.join('\n');
}

/** The text of every graphic in the file, drawn or not. */
async function graphicsText(bytes: Uint8Array): Promise<string> {
  const doc = await PDFDocument.load(bytes, { updateMetadata: false });
  for (const [ref, o] of doc.context.enumerateIndirectObjects()) {
    if (!(o instanceof PDFRawStream) || o.dict.get(N('Subtype')) !== N('Form')) continue;
    const page = doc.addPage(SIZE);
    page.node.set(N('Resources'), doc.context.obj({ XObject: { X: ref } }));
    page.node.set(N('Contents'), doc.context.register(doc.context.stream('/X Do')));
  }
  return (await pageTexts(await doc.save())).join('\n');
}

const input = async (doc: PDFDocument, name = 'a.pdf') => ({
  name,
  bytes: (await doc.save({ updateFieldAppearances: false })).slice().buffer as ArrayBuffer,
});
const organize = async (doc: PDFDocument, order: (number | [number, 0 | 90 | 180 | 270])[]) => {
  const pages = order.map((o) =>
    typeof o === 'number' ? { index: o, rotate: 0 as const } : { index: o[0], rotate: o[1] },
  );
  const out = await runOp('organize', { file: await input(doc), pages }, noopCtx);
  await expectValidPdf(out.files[0]!.bytes);
  return out.files[0]!.bytes;
};

/** Three pages, each with a secret in every place that can point at, or tell of, a page. */
async function full() {
  const doc = await PDFDocument.create();
  const c = doc.context;
  doc.setTitle('The title');
  doc.setAuthor('The author');
  const pages = [0, 1, 2].map((i) => {
    const p = doc.addPage(SIZE);
    p.drawText(`BODY-${i}`, { x: 20, y: 250 });
    return p;
  });
  const form = doc.getForm();
  pages.forEach((p, i) => {
    const f = form.createTextField(`person.name${i}`);
    f.setText(`VALUE-${i}`);
    f.addToPage(p, { x: 20, y: 20, width: 100, height: 20 });
  });
  const shared = form.createTextField('everywhere');
  shared.setText('SHARED');
  for (const p of pages) shared.addToPage(p, { x: 150, y: 20, width: 100, height: 20 });
  // Links between the pages, comments with pop-ups, and bookmarks, one nested.
  const comments = pages.map((p, i) => {
    const popup = c.nextRef();
    const note = c.register(
      c.obj({
        Type: 'Annot',
        Subtype: 'Text',
        Rect: [100, 100, 120, 120],
        Contents: str(`COMMENT-${i}`),
        P: p.ref,
        Popup: popup,
      }),
    );
    c.assign(popup, c.obj({ Type: 'Annot', Subtype: 'Popup', Rect: [0, 0, 9, 9], Parent: note }));
    p.node.addAnnot(note);
    p.node.addAnnot(popup);
    return note;
  });
  pages.forEach((p, i) => {
    for (const other of [0, 1, 2]) {
      if (other === i) continue;
      p.node.addAnnot(
        c.register(
          c.obj({
            Type: 'Annot',
            Subtype: 'Link',
            Rect: [10 + 20 * other, 150, 25 + 20 * other, 160],
            ...(other === 2
              ? { A: { S: 'GoTo', D: str(`PLACE-${other}`) } }
              : { Dest: [pages[other]!.ref, 'Fit'] }),
          }),
        ),
      );
    }
    p.node.set(N('StructParents'), PDFNumber.of(i));
  });
  // A script action on page 1 that lists fields and comments of page 2.
  pages[0]!.node.set(N('AA'), c.obj({ O: { S: 'Hide', T: [comments[1]!] } }));

  const outlines = c.nextRef();
  const items = [0, 1, 2].map(() => c.nextRef());
  const child = c.nextRef();
  items.forEach((ref, i) =>
    c.assign(
      ref,
      c.obj({
        Title: PDFHexString.fromText(`HEADING-${i}`),
        Parent: outlines,
        ...(i > 0 ? { Prev: items[i - 1]! } : {}),
        ...(i < 2 ? { Next: items[i + 1]! } : {}),
        ...(i === 2 ? { A: { S: 'GoTo', D: str('PLACE-2') } } : { Dest: [pages[i]!.ref, 'Fit'] }),
        ...(i === 0 ? { First: child, Last: child, Count: 1 } : {}),
      }),
    ),
  );
  c.assign(
    child,
    c.obj({ Title: str('UNDER-0-TO-1'), Parent: items[0]!, Dest: [pages[1]!.ref, 'Fit'] }),
  );
  c.assign(outlines, c.obj({ Type: 'Outlines', First: items[0]!, Last: items[2]!, Count: 4 }));
  doc.catalog.set(N('Outlines'), outlines);
  const dests = c.obj([]) as PDFArray;
  pages.forEach((p, i) => {
    dests.push(str(`PLACE-${i}`));
    dests.push(c.obj([p.ref, 'Fit']));
  });
  const names = c.obj({ Dests: { Names: dests } }) as PDFDict;
  names.set(N('Templates'), c.obj({ Names: [str('TEMPLATE'), pages[1]!.ref] }));
  doc.catalog.set(N('Names'), names);
  // Tags, with alternative text.
  const tree = c.nextRef();
  const tags = pages.map((p, i) =>
    c.register(
      c.obj({ Type: 'StructElem', S: 'P', P: tree, Pg: p.ref, K: 0, Alt: str(`ALT-${i}`) }),
    ),
  );
  c.assign(tree, c.obj({ Type: 'StructTreeRoot', K: tags }));
  doc.catalog.set(N('StructTreeRoot'), tree);
  doc.catalog.set(N('PieceInfo'), c.obj({ App: { Private: str('PRIVATE-1') } }));
  await doc.attach(new TextEncoder().encode('ATTACHED'), 'note.txt');
  await doc.flush();
  return doc;
}

const SECRETS = 'BODY VALUE COMMENT HEADING PLACE ALT'.split(' ');

async function bookmarks(bytes: Uint8Array) {
  const task = openWithPdfjs(bytes);
  const doc = await task.promise;
  type Item = { title: string; dest: unknown; items: Item[] };
  const out: string[] = [];
  const walk = async (items: Item[] | null, depth: number) => {
    for (const it of items ?? []) {
      const dest =
        typeof it.dest === 'string' ? await doc.getDestination(it.dest) : (it.dest as unknown[]);
      const page = dest ? (await doc.getPageIndex(dest[0] as never)) + 1 : '-';
      out.push(`${'>'.repeat(depth)}${it.title}:${page}`);
      await walk(it.items, depth + 1);
    }
  };
  await walk((await doc.getOutline()) as Item[] | null, 0);
  await task.destroy();
  return out;
}
async function facts(bytes: Uint8Array) {
  const task = openWithPdfjs(bytes);
  const doc = await task.promise;
  const labels = await doc.getPageLabels();
  const attached = (await doc.getAttachments()) as Map<string, unknown> | null;
  const files = [...(attached?.keys() ?? [])];
  await task.destroy();
  const lib = await PDFDocument.load(bytes, { updateMetadata: false });
  const fields = lib
    .getForm()
    .getFields()
    .map((f) => f.getName());
  return { labels, files, fields, title: lib.getTitle(), author: lib.getAuthor(), lib };
}
const boxes = (doc: PDFDocument, name: string) =>
  doc.getForm().getTextField(name).acroField.getWidgets().length;

describe('organize keeps the document', () => {
  it('reordered and turned: form, bookmarks, attachments, tags and properties stay', async () => {
    const bytes = await organize(await full(), [2, [0, 90], 1]);
    const f = await facts(bytes);
    expect(f.fields).toEqual(['person.name0', 'person.name1', 'person.name2', 'everywhere']);
    expect(f.lib.getForm().getTextField('person.name1').getText()).toBe('VALUE-1');
    expect(f.files).toEqual(['note.txt']);
    expect([f.title, f.author]).toEqual(['The title', 'The author']);
    expect(f.lib.catalog.has(N('StructTreeRoot'))).toBe(true);
    expect(f.lib.getPages().map((p) => p.getRotation().angle)).toEqual([0, 90, 0]);
    expect(await bookmarks(bytes)).toEqual([
      'HEADING-0:2',
      '>UNDER-0-TO-1:3',
      'HEADING-1:3',
      'HEADING-2:1',
    ]);
    const text = await pageTexts(bytes);
    expect(text.map((t) => /BODY-\d/.exec(t)?.[0])).toEqual(['BODY-2', 'BODY-0', 'BODY-1']);
  });

  it.each([
    [0, [1, 2]],
    [1, [0, 2]],
    [2, [1, 0]],
  ])('page %i taken out: nothing of it is left, and the rest is', async (gone, order) => {
    const bytes = await organize(await full(), order);
    const text = await raw(bytes);
    for (const s of SECRETS) {
      // Its bookmark stays when others are under it (below).
      if (s !== 'HEADING' || gone !== 0) expect(text, s).not.toContain(`${s}-${gone}`);
    }
    expect(text).not.toContain('PRIVATE-1');
    expect(text).not.toContain('TEMPLATE');
    for (const s of ['BODY', 'VALUE', 'COMMENT', 'HEADING', 'PLACE'])
      for (const p of order) expect(text, s).toContain(`${s}-${p}`);
    // Exactly the pages asked for, not hidden ones.
    expect(text.match(/^\/Type \/Page$/gm)).toHaveLength(2);
    const f = await facts(bytes);
    expect(f.fields).toEqual(
      ['person.name0', 'person.name1', 'person.name2', 'everywhere'].filter(
        (n) => n !== `person.name${gone}`,
      ),
    );
    expect(boxes(f.lib, 'everywhere')).toBe(2);
    expect(f.files).toEqual(['note.txt']);
    expect(f.title).toBe('The title');
    const at = (p: number) => order.indexOf(p) + 1;
    expect(await bookmarks(bytes)).toEqual(
      gone === 0
        ? // Page 0's own bookmark stays as the heading of the one under it, leading nowhere.
          [`HEADING-0:-`, `>UNDER-0-TO-1:${at(1)}`, `HEADING-1:${at(1)}`, `HEADING-2:${at(2)}`]
        : gone === 1
          ? [`HEADING-0:${at(0)}`, `HEADING-2:${at(2)}`]
          : [`HEADING-0:${at(0)}`, `>UNDER-0-TO-1:${at(1)}`, `HEADING-1:${at(1)}`],
    );
  });

  it('a page used twice: each copy has its own boxes for the same fields', async () => {
    const bytes = await organize(await full(), [0, 1, 0, 0, 2]);
    const { lib } = await facts(bytes);
    expect(boxes(lib, 'person.name0')).toBe(3);
    expect(boxes(lib, 'everywhere')).toBe(5);
    const annots = lib.getPages().map((p) => p.node.Annots()!.asArray().map(String));
    expect(new Set(annots.flat()).size).toBe(annots.flat().length);
    for (const p of lib.getPages()) {
      for (const a of p.node.Annots()!.asArray()) {
        const own = lib.context.lookup(a, PDFDict).get(N('P'));
        if (own) expect(own).toBe(p.ref);
      }
    }
    const filled = await runOp(
      'fillForm',
      {
        file: { name: 'a.pdf', bytes: bytes.slice().buffer as ArrayBuffer },
        values: { 'person.name0': 'CHANGED' },
        flatten: true,
      },
      noopCtx,
    );
    const text = await pageTexts(filled.files[0]!.bytes);
    expect(text.map((t) => t.includes('CHANGED'))).toEqual([true, false, true, true, false]);
  });

  it('a field that is its own box, repeated, stays one working field', async () => {
    const doc = await PDFDocument.create();
    const p = doc.addPage(SIZE);
    const c = doc.context;
    const field = c.register(
      c.obj({
        Type: 'Annot',
        Subtype: 'Widget',
        FT: 'Tx',
        T: str('solo'),
        V: str('WAS'),
        DA: str('/Helv 12 Tf 0 g'),
        Rect: [10, 10, 100, 30],
        P: p.ref,
        F: 4,
      }),
    );
    p.node.set(N('Annots'), c.obj([field]));
    doc.catalog.set(N('AcroForm'), c.obj({ Fields: [field], CO: [field] }));
    const { lib, fields } = await facts(await organize(doc, [0, 0]));
    expect(fields).toEqual(['solo']);
    expect(boxes(lib, 'solo')).toBe(2);
    expect(lib.getForm().getTextField('solo').getText()).toBe('WAS');
    const co = lib.catalog.lookup(N('AcroForm'), PDFDict).lookup(N('CO'), PDFArray);
    expect(lib.context.lookup(co.get(0), PDFDict).has(N('T'))).toBe(true);
  });

  it('page labels go with their pages; plain 1, 2, 3 just counts up', async () => {
    const make = async (nums: (c: PDFContext) => unknown[]) => {
      const doc = await PDFDocument.create();
      for (let i = 0; i < 5; i++) doc.addPage(SIZE).drawText(`p${i}`);
      doc.catalog.set(N('PageLabels'), doc.context.obj({ Nums: nums(doc.context) as never }));
      return doc;
    };
    const roman = () => make(() => [0, { S: 'r' }, 2, { S: 'D', P: str('A-'), St: 7 }]);
    expect((await facts(await organize(await roman(), [0, 1, 2, 3, 4]))).labels).toEqual(
      'i ii A-7 A-8 A-9'.split(' '),
    );
    expect((await facts(await organize(await roman(), [3, 4, 1, 0]))).labels).toEqual(
      'A-8 A-9 ii i'.split(' '),
    );
    const plain = await organize(await make(() => [0, { S: 'D' }]), [0, 3, 4]);
    expect((await facts(plain)).labels).toBeNull();
  });

  it('a destination written as a page number follows its page', async () => {
    const doc = await PDFDocument.create();
    const c = doc.context;
    for (let i = 0; i < 3; i++) doc.addPage(SIZE).drawText(`p${i}`);
    const item = c.nextRef();
    const root = c.register(c.obj({ First: item, Last: item, Count: 1 }));
    c.assign(item, c.obj({ Title: str('to-2'), Parent: root, Dest: [2, 'Fit'] }));
    doc.catalog.set(N('Outlines'), root);
    expect(await bookmarks(await organize(doc, [2, 0, 1]))).toEqual(['to-2:1']);
  });
});

describe('pictures of a page taken out, in a list all pages share', () => {
  /** FPDF and others give every page the same resources. Page i draws picture i. */
  async function sharing(filler = '') {
    const doc = await PDFDocument.create();
    const c = doc.context;
    const picture = (i: number) =>
      c.register(
        c.stream(`PICTURE-${i}${i}${i}`.padEnd(48, '.'), {
          Type: 'XObject',
          Subtype: 'Image',
          Width: 4,
          Height: 4,
          BitsPerComponent: 8,
          ColorSpace: 'DeviceRGB',
        }),
      );
    // Picture 2 is drawn through a graphic that has no resources of its own.
    const inner = c.register(
      c.stream('/I2 Do', { Type: 'XObject', Subtype: 'Form', BBox: [0, 0, 9, 9] }),
    );
    const res = c.register(
      c.obj({ XObject: { I0: picture(0), I1: picture(1), I2: picture(2), G: inner } }),
    );
    for (const draw of ['/I0 Do', '/I1 Do', '/G Do']) {
      const p = doc.addPage(SIZE);
      p.node.set(N('Resources'), res);
      p.node.set(N('Contents'), c.register(c.stream(`${filler} q ${draw} Q`)));
    }
    return doc;
  }
  const left = async (b: Uint8Array) => {
    const t = await raw(b);
    return [0, 1, 2].filter((i) => t.includes(`PICTURE-${i}`));
  };
  const split = async (doc: PDFDocument, ranges: string) =>
    (await runOp('split', { file: await input(doc), mode: { kind: 'extract', ranges } }, noopCtx))
      .files[0]!.bytes;

  it('only those of the pages kept stay', async () => {
    expect(await left(await organize(await sharing(), [0, 2]))).toEqual([0, 2]);
    expect(await left(await organize(await sharing(), [2]))).toEqual([2]);
    expect(await left(await split(await sharing(), '3'))).toEqual([2]);
    expect(await left(await split(await sharing(), '1-2'))).toEqual([0, 1]);
  });
  it('also when the drawing instructions of the page kept are very large', async () => {
    const filler = Buffer.alloc(40 * 1024 * 1024, '0 0 m 9 9 l n\n');
    for (const flate of [true, false]) {
      const doc = await sharing();
      const c = doc.context;
      const content = Buffer.concat([filler, Buffer.from('q /I0 Do Q')]);
      const big = flate ? c.flateStream(content) : c.stream(content);
      doc.getPage(0).node.set(N('Contents'), c.register(big));
      const pages = [{ index: 0, rotate: 0 as const }];
      const out = await runOp('organize', { file: await input(doc), pages }, noopCtx);
      const saved = Buffer.from(out.files[0]!.bytes);
      expect(saved.includes('PICTURE-0')).toBe(true);
      expect(saved.includes('PICTURE-1')).toBe(false);
      expect(saved.includes('PICTURE-2')).toBe(false);
    }
  }, 60_000);
  it('a name cut in two where the content is read in pieces still counts', async () => {
    const PIECE = 1024 * 1024;
    for (const name of ['/I0', '/#49#30'])
      for (let before = 0; before <= name.length; before++) {
        const doc = await sharing();
        const c = doc.context;
        const text = `${' '.repeat(PIECE - before)}${name} Do`;
        doc.getPage(0).node.set(N('Contents'), c.register(c.stream(text)));
        const pages = [{ index: 0, rotate: 0 as const }];
        const out = await runOp('organize', { file: await input(doc), pages }, noopCtx);
        const saved = Buffer.from(out.files[0]!.bytes);
        expect(saved.includes('PICTURE-0'), `${name} ${before}`).toBe(true);
        expect(saved.includes('PICTURE-1'), `${name} ${before}`).toBe(false);
      }
  });
  it('all stay when no page goes', async () => {
    expect(await left(await organize(await sharing(), [2, 1, 0]))).toEqual([0, 1, 2]);
  });
});

describe('split', () => {
  it.each([1, 2, 3])('page %i alone: nothing of the others comes along', async (n) => {
    const out = await runOp(
      'split',
      { file: await input(await full()), mode: { kind: 'extract', ranges: String(n) } },
      noopCtx,
    );
    const bytes = out.files[0]!.bytes;
    await expectValidPdf(bytes);
    const text = await raw(bytes);
    for (const other of [0, 1, 2]) {
      if (other === n - 1) continue;
      for (const s of ['BODY', 'VALUE', 'COMMENT', 'ALT'])
        expect(text, s).not.toContain(`${s}-${other}`);
    }
    expect(text).toContain(`BODY-${n - 1}`);
    expect(text.match(/^\/Type \/Page$/gm)).toHaveLength(1);
  });

  it('links between the pages kept lead to them, not to hidden copies', async () => {
    const out = await runOp(
      'split',
      { file: await input(await full()), mode: { kind: 'extract', ranges: '1-2' } },
      noopCtx,
    );
    const doc = await PDFDocument.load(out.files[0]!.bytes);
    const [one, two] = doc.getPages();
    const link = one!.node
      .Annots()!
      .asArray()
      .map((a) => doc.context.lookup(a, PDFDict))
      .find((a) => a.has(N('Dest')))!;
    expect(link.lookup(N('Dest'), PDFArray).get(0)).toBe(two!.ref);
    expect((await raw(out.files[0]!.bytes)).match(/^\/Type \/Page$/gm)).toHaveLength(2);
  });
});

/** Keep the first page only, with each tool. */
const KEEP_FIRST = [
  ['organize', (doc: PDFDocument) => organize(doc, [0])],
  [
    'split',
    async (doc: PDFDocument) =>
      (
        await runOp(
          'split',
          { file: await input(doc), mode: { kind: 'extract', ranges: '1' } },
          noopCtx,
        )
      ).files[0]!.bytes,
  ],
] as const;

describe.each(KEEP_FIRST)('%s: less usual ways a page lingers', (_, keepFirst) => {
  const two = async () => {
    const doc = await PDFDocument.create();
    const [a, b] = [doc.addPage(SIZE), doc.addPage(SIZE)];
    a.drawText('KEPT');
    b.drawText('SECRET-BODY');
    await doc.flush();
    return { doc, c: doc.context, a, b };
  };
  const form = (c: PDFContext, content: string, more: Record<string, unknown> = {}) =>
    c.register(
      c.stream(content, { Type: 'XObject', Subtype: 'Form', BBox: [0, 0, 9, 9], ...more } as never),
    );

  it.each(['XObject', 'Pattern', 'ExtGState', 'Properties'])(
    'one list for everything, with an entry of the other page in /%s',
    async (kind) => {
      const { doc, c, a, b } = await two();
      const res = c.nextRef();
      const secret = form(c, '% SECRET-GRAPHIC', { Resources: res });
      const entry =
        kind === 'ExtGState'
          ? { SMask: { S: 'Alpha', G: secret } }
          : kind === 'Properties'
            ? { ActualText: str('SECRET-WORDS') }
            : secret;
      const graphic = form(c, '% USED-GRAPHIC', { Resources: res });
      const look = form(c, '% LOOK', { Resources: res });
      const glyph = c.register(c.stream('9 0 d0 % GLYPH'));
      const font = c.register(
        c.obj({ Type: 'Font', Subtype: 'Type3', CharProcs: { x: glyph }, Resources: res }),
      );
      c.assign(res, c.obj({ [kind]: { Other: entry }, Font: { T3: font } } as never));
      const list = c.lookup(res, PDFDict);
      const mine = list.lookupMaybe(N('XObject'), PDFDict) ?? (c.obj({}) as PDFDict);
      mine.set(N('Mine'), graphic);
      list.set(N('XObject'), mine);
      for (const p of [a, b]) p.node.set(N('Resources'), res);
      a.node.set(N('Contents'), c.register(c.stream('/Mine Do')));
      b.node.set(N('Contents'), c.register(c.stream('/Other Do')));
      a.node.set(
        N('Annots'),
        c.obj([c.obj({ Subtype: 'Stamp', Rect: [0, 0, 9, 9], AP: { N: look } })]),
      );
      const text = await raw(await keepFirst(doc));
      expect(text).not.toContain('SECRET');
      for (const s of ['USED-GRAPHIC', 'LOOK', 'GLYPH']) expect(text).toContain(s);
    },
  );

  it('a page that lists, itself, pictures it does not draw', async () => {
    const { doc, c, a } = await two();
    a.node.set(N('Resources'), c.obj({ XObject: { Other: form(c, '% SECRET-GRAPHIC') } }));
    a.node.set(N('Contents'), c.register(c.stream('q Q')));
    expect(await raw(await keepFirst(doc))).not.toContain('SECRET');
  });

  it('a link to a tag, tags without a /Type, and private data on the page', async () => {
    const { doc, c, a, b } = await two();
    const tree = c.nextRef();
    const [one, other] = [c.nextRef(), c.nextRef()];
    c.assign(one, c.obj({ S: 'P', P: tree, Pg: a.ref, K: 0 }));
    c.assign(other, c.obj({ S: 'P', P: tree, Pg: b.ref, K: 0, Alt: str('SECRET-ALT') }));
    c.assign(tree, c.obj({ K: [one, other] }));
    doc.catalog.set(N('StructTreeRoot'), tree);
    const go = { S: 'GoTo', D: [a.ref, 'Fit'], SD: [one, 'Fit'] };
    a.node.addAnnot(c.register(c.obj({ Subtype: 'Link', Rect: [0, 0, 9, 9], A: go })));
    doc.catalog.set(N('Dests'), c.obj({ place: { D: [a.ref, 'Fit'], SD: [one, 'Fit'] } }));
    const loose = c.register(c.obj({ S: 'P', Alt: str('SECRET-LOOSE') }));
    const only = { S: 'GoTo', SD: [loose, 'Fit'] };
    a.node.addAnnot(c.register(c.obj({ Subtype: 'Link', Rect: [0, 0, 9, 9], A: only })));
    a.node.set(N('PieceInfo'), c.obj({ App: { Private: str('SECRET-PRIVATE') } }));
    a.node.set(N('DPart'), c.register(c.obj({ DPM: { To: str('SECRET-NAME') } })));
    const bead = c.register(c.obj({ T: { I: { Title: str('SECRET-THREAD') } }, P: b.ref }));
    a.node.set(N('B'), c.obj([bead]));
    expect(await raw(await keepFirst(doc))).not.toContain('SECRET');
  });

  it('form fields put together loosely', async () => {
    const { doc, c, a, b } = await two();
    const box = { Type: 'Annot', Subtype: 'Widget', Rect: [0, 0, 9, 9] };
    // A field that doesn't list its box; two written in place, one with its box in place too.
    const unlisted = c.register(c.obj({ T: str('u'), FT: 'Tx', V: str('SECRET-1') }));
    b.node.addAnnot(c.register(c.obj({ ...box, Parent: unlisted })));
    const inPlace = c.obj({ ...box, T: str('p'), FT: 'Tx', V: str('SECRET-2'), P: b.ref });
    const lone = c.register(c.obj({ ...box, P: b.ref }));
    const group = c.obj({ T: str('g'), FT: 'Tx', V: str('SECRET-3'), Kids: [lone] });
    const stays = c.register(
      c.obj({ ...box, T: str('stays'), FT: 'Tx', V: str('STAYS'), P: a.ref }),
    );
    a.node.addAnnot(stays);
    doc.catalog.set(N('AcroForm'), c.obj({ Fields: [unlisted, inPlace, group, stays] }));
    // A comment the page doesn't list, answered on the page kept.
    const comment = c.register(
      c.obj({ Subtype: 'Text', Rect: [0, 0, 9, 9], Contents: str('SECRET-4'), P: b.ref }),
    );
    a.node.addAnnot(
      c.register(c.obj({ Subtype: 'Text', Rect: [0, 0, 9, 9], Contents: str('R'), IRT: comment })),
    );
    const text = await raw(await keepFirst(doc));
    expect(text).not.toContain('SECRET');
    expect(text).toContain('STAYS');
  });
});

it('a bookmark whose action goes on to the page taken out goes too', async () => {
  const doc = await full();
  const c = doc.context;
  const item = c.nextRef();
  const root = c.register(c.obj({ First: item, Last: item, Count: 1 }));
  const next = { S: 'GoTo', D: str('PLACE-1') };
  c.assign(
    item,
    c.obj({ Title: str('CHAIN'), Parent: root, A: { S: 'Named', N: 'Print', Next: next } }),
  );
  doc.catalog.set(N('Outlines'), root);
  const text = await raw(await organize(doc, [0, 2]));
  expect(text).not.toMatch(/CHAIN|PLACE-1/);
});

// LibreOffice gives every page, and every see-through graphic, one list for the whole file.
describe('LibreOffice files: graphics of the page taken out are gone', () => {
  const real = ['lo-draw-2pages-transp', 'lo-impress-2slides-transp', 'lo-impress-2slides-form'];
  it.each(real)('%s', async (name) => {
    const source = readFileSync(new URL(`../fixtures/real/${name}.pdf`, import.meta.url));
    const file = () => ({ name, bytes: new Uint8Array(source).buffer as ArrayBuffer });
    expect(await graphicsText(new Uint8Array(source))).toContain('SECRET');
    const a = await runOp('organize', { file: file(), pages: [{ index: 1, rotate: 0 }] }, noopCtx);
    const b = await runOp(
      'split',
      { file: file(), mode: { kind: 'extract', ranges: '2' } },
      noopCtx,
    );
    // Split doesn't keep the form, so a viewer draws a field's text its own way.
    for (const out of name.endsWith('form') ? [a] : [a, b])
      expect(await differing(new Uint8Array(source), 2, out.files[0]!.bytes, 1)).toBe(0);
    for (const out of [a, b])
      expect(await graphicsText(out.files[0]!.bytes)).not.toContain('SECRET');
  });
});

/** How many pixels two pages differ in, clearly. */
async function differing(a: Uint8Array, pageA: number, b: Uint8Array, pageB: number) {
  const [x, y] = [await renderPage(a, pageA), await renderPage(b, pageB)];
  expect([y.width, y.height]).toEqual([x.width, x.height]);
  let n = 0;
  for (let i = 0; i < x.data.length; i++) if (Math.abs(x.data[i]! - y.data[i]!) > 32) n++;
  return n;
}

describe.each(KEEP_FIRST)('%s: a kept page still draws what it drew', (_, keepFirst) => {
  const SQUARE = '1 0 0 rg 0 0 150 150 re f';
  const page = async (
    content: string,
    resources: (c: PDFContext, square: ReturnType<PDFContext['register']>) => unknown,
  ) => {
    const doc = await PDFDocument.create();
    const [a] = [doc.addPage(SIZE), doc.addPage(SIZE)];
    const c = doc.context;
    const square = c.register(
      c.stream(SQUARE, { Type: 'XObject', Subtype: 'Form', BBox: [0, 0, 300, 300] }),
    );
    a.node.set(N('Resources'), c.obj(resources(c, square) as Record<string, never>));
    a.node.set(N('Contents'), c.register(c.stream(content)));
    const before = await doc.save();
    const blank = await PDFDocument.create();
    blank.addPage(SIZE);
    expect(await differing(before, 1, await blank.save(), 1)).toBeGreaterThan(1000);
    expect(await differing(before, 1, await keepFirst(doc), 1)).toBe(0);
  };

  it.each([
    ['byte A0', '\xd0\xa0\xd0\xb8', '\xd0\xa0\xd0\xb8'],
    ['byte 0B', 'I\x0bm', 'I\x0bm'],
    ['byte 85', 'I\x85m', 'I\x85m'],
    ['an escape in lower case', 'I#6d1', 'Im1'],
    ['an escape in upper case', 'I#6D1', 'Im1'],
  ])('a name with %s', (_name, inContent, inList) =>
    page(`/${inContent} Do`, (_c, square) => ({ XObject: { [inList]: square, Not: square } })),
  );

  const glyphFont = (c: PDFContext) =>
    c.register(
      c.obj({
        Type: 'Font',
        Subtype: 'Type3',
        FontBBox: [0, 0, 1, 1],
        FontMatrix: [1, 0, 0, 1, 0, 0],
        FirstChar: 97,
        LastChar: 97,
        Widths: [1],
        Encoding: { Type: 'Encoding', Differences: [97, 'g'] },
        CharProcs: { g: c.register(c.stream('1 0 d0 0.01 0 0 0.01 0 0 cm /Pic Do')) },
      }),
    );
  it('a picture only a letter of a font draws', () =>
    page('BT /F 100 Tf 10 10 Td (a) Tj ET', (c, square) => ({
      Font: { F: glyphFont(c) },
      XObject: { Pic: square, Not: square },
    })));

  it.each(['Fitness#20Red', 'Fit', 'XYZ1'])('a spot colour called %s', (name) =>
    page('/C cs 1 scn 0 0 150 150 re f', (c) => {
      const tint = { FunctionType: 2, Domain: [0, 1], C0: [1, 1, 1], C1: [1, 0, 0], N: 1 };
      return {
        ColorSpace: { C: c.obj(['Separation', name.replace('#20', ' '), 'DeviceRGB', tint]) },
      };
    }),
  );

  it('a picture and a colour called SD, next to a D', () =>
    page('/SD cs 1 scn 0 0 90 90 re f /D Do /SD Do', (c, square) => {
      const tint = { FunctionType: 2, Domain: [0, 1], C0: [1, 1, 1], C1: [0, 0, 1], N: 1 };
      const blank = c.register(c.stream('', { Subtype: 'Form', BBox: [0, 0, 1, 1] }));
      const colour = c.obj(['Separation', 'Spot', 'DeviceRGB', tint]);
      return { ColorSpace: { D: 'DeviceRGB', SD: colour }, XObject: { D: blank, SD: square } };
    }));

  it('a spot colour whose kind is written elsewhere', () =>
    page('/C cs 1 scn 0 0 150 150 re f', (c) => {
      const tint = { FunctionType: 2, Domain: [0, 1], C0: [1, 1, 1], C1: [1, 0, 0], N: 1 };
      const kind = c.register(N('Separation'));
      return { ColorSpace: { C: c.obj([kind, 'Fit', 'DeviceRGB', tint]) } };
    }));

  it.each(['Fit_a', 'Fit'])('a letter called %s', (glyph) =>
    page('BT /F 100 Tf 10 10 Td (a) Tj ET', (c, square) => {
      const font = glyphFont(c);
      const d = c.lookup(font, PDFDict);
      d.set(N('Encoding'), c.obj({ Type: 'Encoding', Differences: [97, glyph] }));
      const glyphs = d.lookup(N('CharProcs'), PDFDict);
      glyphs.set(N(glyph), glyphs.get(N('g'))!);
      return { Font: { F: font }, XObject: { Pic: square } };
    }),
  );

  it('a font of drawings written in the list it uses itself', async () => {
    const doc = await PDFDocument.create();
    const [a, b] = [doc.addPage(SIZE), doc.addPage(SIZE)];
    const c = doc.context;
    const form = (text: string) =>
      c.register(c.stream(text, { Subtype: 'Form', BBox: [0, 0, 1, 1] }));
    const font = c.lookup(glyphFont(c), PDFDict).clone();
    const res = c.register(
      c.obj({ Font: { F: font }, XObject: { Pic: form('% PIC'), Not: form('% SECRET') } }),
    );
    font.set(N('Resources'), res);
    for (const p of [a, b]) p.node.set(N('Resources'), res);
    a.node.set(N('Contents'), c.register(c.stream('BT /F 9 Tf (a) Tj ET')));
    const text = await raw(await keepFirst(doc));
    expect(text).toContain('% PIC');
    expect(text).not.toContain('SECRET');
  });

  it('what a graphic or an annotation names without listing it stays in the page list', async () => {
    const doc = await PDFDocument.create();
    const [a] = [doc.addPage(SIZE), doc.addPage(SIZE)];
    const c = doc.context;
    const form = (text: string, more = {}) =>
      c.register(c.stream(text, { Subtype: 'Form', BBox: [0, 0, 1, 1], ...more }));
    const outer = form('/Inner Do', { Resources: { XObject: { Own: form('% OWN') } } });
    a.node.set(
      N('Resources'),
      c.obj({
        XObject: {
          Outer: outer,
          Inner: form('% INNER'),
          Look: form('% LOOK'),
          Not: form('% SECRET'),
        },
      }),
    );
    a.node.set(N('Contents'), c.register(c.stream('/Outer Do')));
    a.node.addAnnot(
      c.register(c.obj({ Subtype: 'Stamp', Rect: [0, 0, 9, 9], AP: { N: form('/Look Do') } })),
    );
    const text = await raw(await keepFirst(doc));
    for (const s of ['% INNER', '% LOOK']) expect(text).toContain(s);
    expect(text).not.toMatch(/% (SECRET|OWN)/);
  });

  it('a font chosen through a graphics state keeps its pictures', async () => {
    const doc = await PDFDocument.create();
    const [a] = [doc.addPage(SIZE), doc.addPage(SIZE)];
    const c = doc.context;
    const pic = c.register(c.stream('% PIC', { Subtype: 'Form', BBox: [0, 0, 1, 1] }));
    a.node.set(
      N('Resources'),
      c.obj({ ExtGState: { G: { Font: [glyphFont(c), 100] } }, XObject: { Pic: pic } }),
    );
    a.node.set(N('Contents'), c.register(c.stream('/G gs BT (a) Tj ET')));
    expect(await raw(await keepFirst(doc))).toContain('% PIC');
  });
});

describe('a group of buttons across pages', () => {
  /** One, Two and Three on a page each. */
  const group = async (chosen: string, withOpt = true) => {
    const doc = await PDFDocument.create();
    const g = doc.getForm().createRadioGroup('g');
    for (const o of ['One', 'Two', 'Three'])
      g.addOptionToPage(o, doc.addPage(SIZE), { x: 50, y: 50, width: 50, height: 50 });
    g.select(chosen);
    if (!withOpt) g.acroField.dict.delete(N('Opt'));
    return doc;
  };
  const bufferOf = (b: Uint8Array) => ({ name: 'a.pdf', bytes: b.slice().buffer as ArrayBuffer });
  const inspect = async (b: Uint8Array) =>
    (
      (await runOp('inspectForm', { file: bufferOf(b), places: true }, noopCtx)).data as {
        value: string;
        options: string[];
        places: { page: number; option: string }[];
      }[]
    )[0]!;
  const where = (f: Awaited<ReturnType<typeof inspect>>) => f.places.map((p) => [p.page, p.option]);

  it('keeps the answer and the labels when another page goes', async () => {
    const out = await organize(await group('Three'), [1, 2]);
    const f = await inspect(out);
    expect(f).toMatchObject({ value: 'Three', options: ['Two', 'Three'] });
    expect(where(f)).toEqual([
      [0, 'Two'],
      [1, 'Three'],
    ]);
    // Readers that take a state for a position in the options agree.
    const g = (await PDFDocument.load(out)).getForm().getRadioGroup('g').acroField;
    expect(g.getOnValues().map(String)).toEqual(['/0', '/1']);
    expect(String(g.getValue())).toBe('/1');
    expect(g.getWidgets().map((w) => String(w.getAppearanceState()))).toEqual(['/Off', '/1']);
    for (const option of ['Two', 'Three']) {
      const filled = await runOp(
        'fillForm',
        { file: bufferOf(out), values: { g: option }, flatten: false },
        noopCtx,
      );
      expect((await inspect(filled.files[0]!.bytes)).value).toBe(option);
    }
  });

  it.each([
    ['fewer', 'Two', '2'],
    ['more', 'Two', 'Three'],
  ])('keeps labels in step when there are %s than boxes', async (kind, two, three) => {
    const source = async () => {
      const doc = await group('Two');
      const { dict } = doc.getForm().getRadioGroup('g').acroField;
      const opt = dict.lookup(N('Opt'), PDFArray);
      if (kind === 'fewer') opt.remove(2);
      else opt.push(PDFHexString.fromText('Four'));
      return doc;
    };
    const cut = await inspect(await organize(await source(), [1, 2]));
    expect(cut).toMatchObject({ value: 'Two', options: [two, three] });
    // The copy, then only the copy.
    const twice = await organize(await source(), [0, 1, 2, 1]);
    expect(where(await inspect(twice))).toEqual([
      [0, 'One'],
      [1, two],
      [2, three],
      [3, two],
    ]);
    const copy = await inspect(await organize(await PDFDocument.load(twice), [3]));
    expect(copy).toMatchObject({ value: 'Two', options: ['Two'] });
  });

  it.each([true, false])('forgets an answer whose page goes (with /Opt: %s)', async (withOpt) => {
    const f = await inspect(await organize(await group('One', withOpt), [1, 2]));
    expect(f.value).toBe('');
    expect(f.options).toEqual(withOpt ? ['Two', 'Three'] : ['1', '2']);
  });

  it.each([true, false])('works on both copies of a page (with /Opt: %s)', async (withOpt) => {
    const f = await inspect(await organize(await group('Two', withOpt), [0, 1, 2, 1]));
    const [one, two, three] = withOpt ? ['One', 'Two', 'Three'] : ['0', '1', '2'];
    expect(f).toMatchObject({ value: two, options: [one, two, three] });
    expect(where(f)).toEqual([
      [0, one],
      [1, two],
      [2, three],
      [3, two],
    ]);
  });

  it('split leaves no label of the others', async () => {
    const out = await runOp(
      'split',
      { file: await input(await group('Three')), mode: { kind: 'extract', ranges: '2' } },
      noopCtx,
    );
    const text = await raw(out.files[0]!.bytes);
    expect(text).toContain('Two');
    expect(text).not.toMatch(/One|Three/);
  });
});

describe('found in review', () => {
  it('a form whose own list is the one every page uses keeps none of its pictures', async () => {
    const doc = await PDFDocument.create();
    const [a, b] = [doc.addPage(SIZE), doc.addPage(SIZE)];
    const c = doc.context;
    const pic = c.register(c.stream('% SECRET', { Subtype: 'Form', BBox: [0, 0, 1, 1] }));
    const res = c.register(c.obj({ XObject: { P: pic }, Font: { Helv: { Type: 'Font' } } }));
    for (const p of [a, b]) p.node.set(N('Resources'), res);
    // The field's box is written in the page's own list, and the field doesn't know it.
    const field = c.register(c.obj({ T: str('f'), FT: 'Tx', V: str('SECRET-VALUE') }));
    b.node.set(
      N('Annots'),
      c.obj([c.obj({ Subtype: 'Widget', Rect: [0, 0, 9, 9], Parent: field })]),
    );
    doc.catalog.set(N('AcroForm'), c.obj({ Fields: [field], DR: res }));
    const text = await raw(await organize(doc, [0]));
    expect(text).not.toContain('SECRET');
    expect(text).toContain('Helv');
  });

  it('a page of another file, named by number, stays a number', async () => {
    const doc = await PDFDocument.create();
    const [a] = [doc.addPage(SIZE), doc.addPage(SIZE), doc.addPage(SIZE)];
    const c = doc.context;
    const place = c.register(c.obj([2, 'Fit']));
    const go = { S: 'GoToR', F: str('other.pdf'), D: place };
    a.node.addAnnot(c.register(c.obj({ Subtype: 'Link', Rect: [0, 0, 9, 9], A: go })));
    const out = await PDFDocument.load(await organize(doc, [2, 0]));
    const link = out.getPage(1).node.Annots()!.lookup(0, PDFDict);
    const d = link.lookup(N('A'), PDFDict).lookup(N('D'), PDFArray);
    expect(String(d.get(0))).toBe('2');
  });

  it('a link to a tag survives a new order', async () => {
    const doc = await PDFDocument.create();
    const [a] = [doc.addPage(SIZE), doc.addPage(SIZE)];
    const c = doc.context;
    const [tree, tag] = [c.nextRef(), c.nextRef()];
    c.assign(tag, c.obj({ S: 'P', P: tree, Pg: a.ref, K: 0, Alt: str('TAG') }));
    c.assign(tree, c.obj({ Type: 'StructTreeRoot', K: [tag] }));
    doc.catalog.set(N('StructTreeRoot'), tree);
    const go = { S: 'GoTo', D: [a.ref, 'Fit'], SD: [tag, 'Fit'] };
    a.node.addAnnot(c.register(c.obj({ Subtype: 'Link', Rect: [0, 0, 9, 9], A: go })));
    const out = await PDFDocument.load(await organize(doc, [1, 0]));
    const link = out.getPage(1).node.Annots()!.lookup(0, PDFDict);
    const sd = link.lookup(N('A'), PDFDict).lookup(N('SD'), PDFArray);
    expect(sd.lookup(0, PDFDict).has(N('Alt'))).toBe(true);
  });

  it('graphics that all lead to each other are refused, not worked on for minutes', async () => {
    const doc = await PDFDocument.create();
    const [a] = [doc.addPage(SIZE), doc.addPage(SIZE)];
    const c = doc.context;
    const refs = Array.from({ length: 200 }, () => c.nextRef());
    const all = Object.fromEntries(refs.map((r, i) => [`G${i}`, r]));
    const content = refs.map((_, i) => `/G${i} Do`).join(' ');
    refs.forEach((r, i) => {
      const own = i % 2 ? { Resources: { XObject: all } } : {};
      c.assign(r, c.stream(content, { Subtype: 'Form', BBox: [0, 0, 1, 1], ...own } as never));
    });
    a.node.set(N('Resources'), c.obj({ XObject: all }));
    a.node.set(N('Contents'), c.register(c.stream(content)));
    await expect(organize(doc, [0])).rejects.toMatchObject({ code: 'too_large' });
  }, 60_000);

  it('one font under very many names is read once', async () => {
    const doc = await PDFDocument.create();
    const [a] = [doc.addPage(SIZE), doc.addPage(SIZE)];
    const c = doc.context;
    const letter = c.register(c.stream('9 0 d0 /P Do'));
    const many = (v: unknown) =>
      Object.fromEntries(Array.from({ length: 20_000 }, (_, i) => [`x${i}`, v]));
    const font = c.register(c.obj({ Subtype: 'Type3', CharProcs: many(letter) } as never));
    const pic = c.register(c.stream('% PIC', { Subtype: 'Form', BBox: [0, 0, 1, 1] }));
    a.node.set(N('Resources'), c.obj({ Font: many(font), XObject: { P: pic, Q: pic } } as never));
    for (const [, keep] of KEEP_FIRST) expect(await raw(await keep(doc))).toContain('% PIC');
  });

  it('a long document with bitmap fonts on every page is no trouble', async () => {
    const doc = await PDFDocument.create();
    const c = doc.context;
    const letter =
      'q 9 0 0 9 0 0 cm BI /IM true /W 9 /H 9 /BPC 1 /D [1 0] /F /CCF /DP <</K -1 /Columns 9>> ID x EI Q';
    const fonts = Array.from({ length: 12 }, (_, f) => {
      const CharProcs = Object.fromEntries(
        Array.from({ length: 70 }, (_, i) => [
          `a${i}`,
          c.register(c.stream(`${f}${i} 0 d0 ${letter}`)),
        ]),
      );
      return [`F${f}`, c.register(c.obj({ Type: 'Font', Subtype: 'Type3', CharProcs }))];
    });
    const res = {
      Font: Object.fromEntries(fonts),
      ExtGState: { R7: c.register(c.obj({ OPM: 1 })) },
    };
    const content = c.register(c.stream('/R7 gs BT /F0 9 Tf (a) Tj ET'));
    for (let i = 0; i < 1500; i++) {
      const { node } = doc.addPage(SIZE);
      node.set(N('Resources'), c.obj(res as never));
      node.set(N('Contents'), content);
    }
    for (const [, keep] of KEEP_FIRST) await keep(doc);
  });

  it('a very long list is no trouble', async () => {
    const doc = await PDFDocument.create();
    doc.addPage(SIZE);
    doc.addPage(SIZE);
    const long = PDFArray.withContext(doc.context);
    for (let i = 0; i < 300_000; i++) long.push(PDFNumber.of(1));
    doc.catalog.set(N('AcroForm'), doc.context.obj({ Fields: [], CO: long }));
    for (const [, keep] of KEEP_FIRST) await keep(doc);
  });

  it('merge: the same file twice, and no numbers into tags that did not come', async () => {
    const doc = await PDFDocument.create();
    const c = doc.context;
    const a = doc.addPage(SIZE);
    const link = { Subtype: 'Link', Rect: [0, 0, 9, 9], StructParent: 0, Contents: str('L') };
    a.node.addAnnot(c.register(c.obj(link)));
    const file = await input(doc);
    const out = await runOp('merge', { files: [file, file], base: 0 }, noopCtx);
    const merged = await PDFDocument.load(out.files[0]!.bytes);
    expect(merged.getPageCount()).toBe(2);
    const added = merged.getPage(1).node.Annots()!.lookup(0, PDFDict);
    expect(added.has(N('StructParent'))).toBe(false);
  });

  it('split: an object only a link calls a page stays out', async () => {
    const doc = await PDFDocument.create();
    const [a] = [doc.addPage(SIZE), doc.addPage(SIZE)];
    const c = doc.context;
    const odd = c.register(c.obj({ Contents: c.register(c.stream('% SECRET')) }));
    a.node.addAnnot(c.register(c.obj({ Subtype: 'Link', Rect: [0, 0, 9, 9], Dest: [odd, 'Fit'] })));
    for (const [, keep] of KEEP_FIRST) expect(await raw(await keep(doc))).not.toContain('SECRET');
  });
});

describe('merge into a base', () => {
  const extra = async () => {
    const doc = await PDFDocument.create();
    doc.setTitle('Other title');
    doc.addPage(SIZE).drawText('EXTRA');
    doc.addPage(SIZE).drawText('EXTRA');
    return input(doc, 'b.pdf');
  };
  it.each(['end', 'start'])('adds pages at the %s and keeps the base whole', async (where) => {
    const files = [await input(await full()), await extra()];
    if (where === 'start') files.reverse();
    const base = where === 'start' ? 1 : 0;
    const out = await runOp('merge', { files, base }, noopCtx);
    const bytes = out.files[0]!.bytes;
    expect(await expectValidPdf(bytes)).toBe(5);
    const f = await facts(bytes);
    expect([f.title, f.author]).toEqual(['The title', 'The author']);
    expect(f.files).toEqual(['note.txt']);
    expect(f.fields).toHaveLength(4);
    const by = where === 'start' ? 2 : 0;
    expect(await bookmarks(bytes)).toEqual([
      `HEADING-0:${1 + by}`,
      `>UNDER-0-TO-1:${2 + by}`,
      `HEADING-1:${2 + by}`,
      `HEADING-2:${3 + by}`,
    ]);
    const text = await pageTexts(bytes);
    expect(text.map((t) => /BODY-\d|EXTRA/.exec(t)?.[0])).toEqual(
      where === 'start'
        ? ['EXTRA', 'EXTRA', 'BODY-0', 'BODY-1', 'BODY-2']
        : ['BODY-0', 'BODY-1', 'BODY-2', 'EXTRA', 'EXTRA'],
    );
  });

  it('labels: the base keeps its own, wherever pages are added', async () => {
    const labelled = async () => {
      const doc = await PDFDocument.create();
      doc.addPage(SIZE);
      doc.addPage(SIZE);
      doc.catalog.set(N('PageLabels'), doc.context.obj({ Nums: [0, { S: 'r' }] }));
      return input(doc);
    };
    const run = async (files: Awaited<ReturnType<typeof input>>[], base: number) =>
      (await facts((await runOp('merge', { files, base }, noopCtx)).files[0]!.bytes)).labels;
    expect(await run([await labelled(), await extra()], 0)).toEqual(['i', 'ii', 'iii', 'iv']);
    expect(await run([await extra(), await labelled()], 1)).toEqual(['1', '2', 'i', 'ii']);
  });

  it('refuses a base that is not one of the files, and names a base that can’t be read', async () => {
    const files = [await extra(), await extra()];
    await expect(runOp('merge', { files, base: 2 }, noopCtx)).rejects.toMatchObject({
      code: 'invalid_input',
    });
    const bad = { name: 'encrypted.pdf', bytes: fixtureBuffer('encrypted.pdf') };
    await expect(
      runOp('merge', { files: [await extra(), bad], base: 1 }, noopCtx),
    ).rejects.toMatchObject({
      code: 'encrypted',
      message: expect.stringContaining('encrypted.pdf'),
    });
  });
});

describe('damaged and hostile structure', () => {
  it('loops in bookmarks, fields, names and labels end', async () => {
    const doc = await PDFDocument.create();
    const c = doc.context;
    const [a, b] = [doc.addPage(SIZE), doc.addPage(SIZE)];
    a.drawText('A');
    b.drawText('B');
    const item = c.nextRef();
    c.assign(
      item,
      c.obj({ Title: str('x'), First: item, Next: item, Parent: item, Dest: [b.ref, 'Fit'] }),
    );
    doc.catalog.set(N('Outlines'), c.register(c.obj({ First: item, Last: item })));
    const field = c.nextRef();
    c.assign(field, c.obj({ T: str('f'), Kids: [field], Parent: field }));
    doc.catalog.set(N('AcroForm'), c.obj({ Fields: [field] }));
    const node = c.nextRef();
    c.assign(node, c.obj({ Kids: [node], Names: [str('n'), [b.ref, 'Fit']] }));
    doc.catalog.set(N('Names'), c.obj({ Dests: node }));
    doc.catalog.set(N('PageLabels'), node);
    for (const order of [[0], [1, 0], [0, 0, 1]])
      expect(await pageTexts(await organize(doc, order))).toHaveLength(order.length);
  });

  it('a page only a bookmark or template knows does not survive a deletion', async () => {
    const doc = await full();
    const c = doc.context;
    const hidden = c.register(
      c.obj({
        Type: 'Page',
        MediaBox: [0, 0, 9, 9],
        Contents: c.register(c.stream('(HIDDEN-PAGE) Tj')),
      }),
    );
    doc.getPage(0).node.set(N('AA'), c.obj({ O: { S: 'GoTo', D: [hidden, 'Fit'] } }));
    expect(await raw(await organize(doc, [0, 1]))).not.toContain('HIDDEN-PAGE');
  });
});

describe('most pages taken out', () => {
  it('leaves a file the other tools take, with its objects numbered from 1', async () => {
    const file = { name: 'big.pdf', bytes: fixtureBuffer('large-page-count.pdf') };
    const one = await runOp('organize', { file, pages: [{ index: 9, rotate: 0 }] }, noopCtx);
    const { context } = await PDFDocument.load(one.files[0]!.bytes);
    expect(context.largestObjectNumber).toBeLessThan(20);
    const bytes = one.files[0]!.bytes.slice().buffer as ArrayBuffer;
    const locked = await runOp(
      'protect',
      {
        file: { name: 'one.pdf', bytes },
        userPassword: 'correct horse',
        allowPrinting: true,
        allowCopying: true,
        allowEditing: true,
      },
      { ...noopCtx, services: nodeServices },
    );
    expect(await pageTexts(locked.files[0]!.bytes, 'correct horse')).toHaveLength(1);
  });
});

describe('ordinary files', () => {
  /** Valid, but for a warning pdf-lib's own save gives some LibreOffice files too. */
  const expectSound = async (bytes: Uint8Array) => {
    const { code, stderr } = await qpdfCheck(bytes);
    const known = /input stream is complete but output may still be valid/;
    const other = stderr.split('\n').filter((l) => l.startsWith('WARNING') && !known.test(l));
    expect(other).toEqual([]);
    expect([0, 3], stderr).toContain(code);
  };
  const dir = (d: string) => new URL(`../fixtures/${d}/`, import.meta.url);
  const files = ['corpus', 'real'].flatMap((d) =>
    readdirSync(dir(d))
      .filter((f) => f.endsWith('.pdf'))
      .filter((f) => !/^(empty|encrypted|not-a-pdf|nested-bomb|truncated|broken)/.test(f))
      .map((f) => [f, new URL(f, dir(d))] as const),
  );
  it.each(files)(
    '%s: same pages after a change of order, a deletion and an insert',
    async (f, url) => {
      const source = readFileSync(url);
      const bytes = () => source.buffer.slice(source.byteOffset, source.byteOffset + source.length);
      const file = () => ({ name: f, bytes: bytes() as ArrayBuffer });
      const text = await pageTexts(new Uint8Array(source));
      const n = text.length;
      const back = Array.from({ length: n }, (_, i) => n - 1 - i);
      const run = async (pages: number[]) => {
        const out = await runOp(
          'organize',
          { file: file(), pages: pages.map((index) => ({ index, rotate: 0 as const })) },
          noopCtx,
        );
        await expectSound(out.files[0]!.bytes);
        return pageTexts(out.files[0]!.bytes);
      };
      expect(await run(back)).toEqual(back.map((i) => text[i]));
      expect(await run([n - 1])).toEqual([text[n - 1]]);
      const extra = { name: 'simple.pdf', bytes: fixtureBuffer('simple.pdf') };
      const out = await runOp('merge', { files: [extra, file()], base: 1 }, noopCtx);
      await expectSound(out.files[0]!.bytes);
      expect((await pageTexts(out.files[0]!.bytes)).slice(3)).toEqual(text);
    },
  );
});
