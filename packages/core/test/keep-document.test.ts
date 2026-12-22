// What isn't on a page (form, bookmarks, attachments, labels, properties) survives Organize and an
// insert, and a page taken out leaves nothing behind, whatever else in the file pointed at it.
import { readdirSync, readFileSync } from 'node:fs';
import {
  type PDFContext,
  PDFArray,
  PDFDict,
  PDFDocument,
  PDFHexString,
  PDFName,
  PDFNumber,
  PDFString,
} from 'pdf-lib';
import { describe, expect, it } from 'vitest';
import { fixtureBuffer } from '../fixtures/corpus.ts';
import { expectValidPdf, noopCtx, openWithPdfjs, pageTexts } from './helpers.ts';
import { qpdf, qpdfCheck } from './qpdf.ts';
import { runOp } from './run-op.ts';
import { nodeServices } from './services.ts';

const N = (s: string) => PDFName.of(s);
const str = (s: string) => PDFString.of(s);
const SIZE: [number, number] = [300, 300];

async function raw(bytes: Uint8Array): Promise<string> {
  const r = await qpdf(
    ['--qdf', '--object-streams=disable', '/in.pdf', '/out.pdf'],
    { 'in.pdf': bytes },
    ['out.pdf'],
  );
  const text = Buffer.from(r.files['out.pdf']!).toString('latin1');
  // pdf-lib writes strings as hex, sometimes UTF-16: read those too.
  const hex = [...text.matchAll(/<([0-9a-fA-F\s]+)>/g)].map((m) =>
    Buffer.from(m[1]!.replace(/\s/g, ''), 'hex').toString('latin1').replaceAll('\0', ''),
  );
  return `${text}\n${hex.join('\n')}`;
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
    expect(text.match(/\/Type \/Page\b/g)).toHaveLength(2);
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
    expect(text.match(/\/Type \/Page\b/g)).toHaveLength(1);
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
    expect((await raw(out.files[0]!.bytes)).match(/\/Type \/Page\b/g)).toHaveLength(2);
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
          { file: file(), pages: pages.map((index) => ({ index, rotate: 0 })) },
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
