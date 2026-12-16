// Edit PDF release 2: removing text that is already on a page. Every test checks the removed
// words are gone from the saved bytes themselves (qpdf, streams uncompressed), not only from
// what a viewer shows.
import {
  PDFDict,
  PDFDocument,
  PDFName,
  PDFNumber,
  PDFRef,
  PDFString,
  StandardFonts,
} from 'pdf-lib';
import { describe, expect, it } from 'vitest';
import { interpret, type Resources } from '../src/content/interpreter.ts';
import { removeRuns, splice, sweepUnreachable, verifyRemovals } from '../src/content/remove.ts';
import { loadPdf, savePdf } from '../src/pdf.ts';
import { runOp } from '../src/dispatch.ts';
import type { EditItem, EditResult } from '../src/ops/edit.ts';
import type { InspectTextResult, PageTextInfo, TextRun } from '../src/ops/inspect-text.ts';
import { expectValidPdf, noopCtx, openWithPdfjs, pageTexts, renderPage } from './helpers.ts';
import { qpdf } from './qpdf.ts';

const enc = new TextEncoder();
const buf = (b: Uint8Array) => b.slice().buffer as ArrayBuffer;

interface PageSpec {
  /** Content streams; a string shared between pages by `shared` index. */
  contents: (string | { shared: number })[];
  properties?: Record<string, Record<string, string | number>>;
  /** Extra page keys (names only). */
  extra?: string[];
}

/** Build a PDF whose pages draw exactly the given content, with /F1 = Helvetica. */
async function build(
  pages: PageSpec[],
  opts: {
    shared?: string[];
    orphan?: string;
    /** A structure element describing one MCID; `noPg` leaves out its /Pg. */
    tagged?: { page: number; mcid: number; noPg?: boolean; actualText?: string };
    /** Builds a structure tree by hand (for malformed shapes). */
    tree?: (doc: PDFDocument) => void;
  } = {},
): Promise<Uint8Array> {
  const doc = await PDFDocument.create();
  const ctx = doc.context;
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const shared = (opts.shared ?? []).map((s) => ctx.register(ctx.flateStream(enc.encode(s))));
  for (const spec of pages) {
    const page = doc.addPage([612, 792]);
    const refs = spec.contents.map((c) =>
      typeof c === 'string' ? ctx.register(ctx.flateStream(enc.encode(c))) : shared[c.shared]!,
    );
    page.node.set(PDFName.of('Contents'), refs.length === 1 ? refs[0]! : ctx.obj(refs));
    const fonts = ctx.obj({ F1: font.ref });
    const resources = ctx.obj({ Font: fonts }) as PDFDict;
    if (spec.properties) {
      const props = ctx.obj({}) as PDFDict;
      for (const [name, entries] of Object.entries(spec.properties)) {
        const d = ctx.obj({}) as PDFDict;
        for (const [k, v] of Object.entries(entries)) {
          d.set(PDFName.of(k), typeof v === 'number' ? PDFNumber.of(v) : PDFString.of(v));
        }
        props.set(PDFName.of(name), d);
      }
      resources.set(PDFName.of('Properties'), props);
    }
    page.node.set(PDFName.of('Resources'), resources);
    for (const key of spec.extra ?? []) {
      page.node.set(
        PDFName.of(key),
        ctx.register(ctx.stream(enc.encode(`BT /F1 9 Tf (${key}COPY) Tj ET`))),
      );
    }
  }
  // Uncompressed, so a surviving copy shows in the saved bytes as they are.
  if (opts.orphan) ctx.register(ctx.stream(enc.encode(opts.orphan)));
  if (opts.tagged) {
    const pageRef = doc.getPages()[opts.tagged.page]!.ref;
    const elem = ctx.obj({ Type: 'StructElem', S: 'Figure', K: opts.tagged.mcid }) as PDFDict;
    if (!opts.tagged.noPg) elem.set(PDFName.of('Pg'), pageRef);
    if (opts.tagged.actualText) {
      elem.set(PDFName.of('ActualText'), PDFString.of(opts.tagged.actualText));
    } else elem.set(PDFName.of('Alt'), PDFString.of('described'));
    const root = ctx.obj({ Type: 'StructTreeRoot', K: ctx.register(elem) });
    doc.catalog.set(PDFName.of('StructTreeRoot'), ctx.register(root));
  }
  opts.tree?.(doc);
  return doc.save({ useObjectStreams: false });
}

/**
 * A one-page PDF drawing `content`, with a structure tree of `n` paragraph elements under one
 * Document element, paragraph i owning MCID i (paragraph 0 has /Alt), all listed in the
 * /ParentTree.
 */
function largeTaggedPdf(content: string, n: number): Uint8Array {
  const P = 9; // first paragraph object number
  const paras = Array.from({ length: n }, (_, i) => `${P + i} 0 R`).join(' ');
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R /StructTreeRoot 6 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 5 0 R ' +
      '/Resources << /Font << /F1 4 0 R >> >> /StructParents 0 >>',
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>',
    `<< /Length ${content.length} >>\nstream\n${content}\nendstream`,
    '<< /Type /StructTreeRoot /K 7 0 R /ParentTree 8 0 R >>',
    `<< /Type /StructElem /S /Document /P 6 0 R /K [${paras}] >>`,
    `<< /Nums [0 [${paras}]] >>`,
    ...Array.from(
      { length: n },
      (_, i) =>
        `<< /Type /StructElem /S /P /P 7 0 R /Pg 3 0 R /K ${i}${i === 0 ? ' /Alt (described)' : ''} >>`,
    ),
  ];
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
  return enc.encode(out);
}

async function inspect(bytes: Uint8Array): Promise<PageTextInfo[]> {
  const out = await runOp('inspectText', { file: { name: 'in.pdf', bytes: buf(bytes) } }, noopCtx);
  return (out.data as InspectTextResult).pages;
}

async function edit(bytes: Uint8Array, edits: EditItem[]) {
  const out = await runOp(
    'edit',
    { file: { name: 'in.pdf', bytes: buf(bytes) }, images: [], edits },
    noopCtx,
  );
  return { bytes: out.files[0]!.bytes, data: out.data as EditResult };
}

const remove = (page: PageTextInfo, runs: TextRun[]): EditItem => ({
  kind: 'removeText',
  page: page.index,
  hash: page.hash,
  runs: runs.map((r) => r.id),
});

/** The whole file with every stream uncompressed, as text, for substring checks. */
async function rawText(bytes: Uint8Array): Promise<string> {
  const r = await qpdf(
    ['--qdf', '--object-streams=disable', '--stream-data=uncompress', '/in.pdf', '/out.pdf'],
    { 'in.pdf': bytes },
    ['out.pdf'],
  );
  expect(r.code === 0 || r.code === 3, r.stderr).toBe(true);
  return new TextDecoder('latin1').decode(r.files['out.pdf']);
}

/** The saved bytes as they are (qpdf --qdf would drop unreachable objects itself). */
const plain = (bytes: Uint8Array) => new TextDecoder('latin1').decode(bytes);

/** pdf.js text items of page 1, as [string, x, y]. */
async function items(bytes: Uint8Array, pageNumber = 1): Promise<[string, number, number][]> {
  const task = openWithPdfjs(bytes);
  const doc = await task.promise;
  const content = await (await doc.getPage(pageNumber)).getTextContent();
  const out = content.items
    .filter((it) => 'str' in it && it.str.trim() !== '')
    .map((it) => {
      const t = (it as { transform: number[]; str: string }).transform;
      return [(it as { str: string }).str, Math.round(t[4]!), Math.round(t[5]!)] as [
        string,
        number,
        number,
      ];
    });
  await task.destroy();
  return out;
}

const TWO_LINES =
  'BT /F1 12 Tf 72 700 Td (SECRETALPHA) Tj ET\nBT /F1 12 Tf 72 680 Td (keepme) Tj ET';

describe('removeText', () => {
  it('removes the bytes of a run and keeps the rest', async () => {
    const input = await build([{ contents: [TWO_LINES] }]);
    const [page] = await inspect(input);
    expect(page!.runs.map((r) => r.editable)).toEqual([true, true]);
    const { bytes, data } = await edit(input, [remove(page!, [page!.runs[0]!])]);
    expect(data.removed).toEqual([{ page: 0, runs: 1 }]);
    await expectValidPdf(bytes);
    const raw = await rawText(bytes);
    expect(raw).not.toContain('SECRETALPHA');
    expect(raw).toContain('keepme');
    expect(await items(bytes)).toEqual([['keepme', 72, 680]]);
  });

  it('changes nothing outside the removed run when rendered', async () => {
    const input = await build([{ contents: [TWO_LINES] }]);
    const [page] = await inspect(input);
    const run = page!.runs[0]!;
    const { bytes } = await edit(input, [remove(page!, [run])]);
    const a = await renderPage(input, 1, 1);
    const b = await renderPage(bytes, 1, 1);
    expect([b.width, b.height]).toEqual([a.width, a.height]);
    const margin = 3;
    const x1 = run.box.x * a.width - margin;
    const x2 = (run.box.x + run.box.width) * a.width + margin;
    const y1 = run.box.y * a.height - margin;
    const y2 = (run.box.y + run.box.height) * a.height + margin;
    let inside = 0;
    for (let y = 0; y < a.height; y++) {
      for (let x = 0; x < a.width; x++) {
        const i = (y * a.width + x) * 4;
        const differs = [0, 1, 2, 3].some((k) => a.data[i + k] !== b.data[i + k]);
        if (!differs) continue;
        const within = x >= x1 && x <= x2 && y >= y1 && y <= y2;
        expect(within, `pixel ${x},${y} changed outside the run`).toBe(true);
        inside++;
      }
    }
    expect(inside).toBeGreaterThan(0);
  });

  it('deletes objects left unreachable, such as old revisions', async () => {
    const input = await build([{ contents: [TWO_LINES] }], {
      orphan: 'BT /F1 12 Tf (ORPHANCOPY) Tj ET',
    });
    expect(plain(input)).toContain('ORPHANCOPY');
    const [page] = await inspect(input);
    const { bytes } = await edit(input, [remove(page!, [page!.runs[0]!])]);
    expect(plain(bytes)).not.toContain('ORPHANCOPY');
  });

  it('drops /Thumb and /PieceInfo, which can hold a copy of the page', async () => {
    const input = await build([{ contents: [TWO_LINES], extra: ['Thumb', 'PieceInfo'] }]);
    const [page] = await inspect(input);
    const { bytes } = await edit(input, [remove(page!, [page!.runs[0]!])]);
    expect(plain(input)).toContain('ThumbCOPY');
    expect(plain(bytes)).not.toContain('ThumbCOPY');
    expect(plain(bytes)).not.toContain('PieceInfoCOPY');
  });

  it('leaves a stream shared with another page for that page', async () => {
    const header = 'BT /F1 12 Tf 72 750 Td (SHAREDHEAD) Tj ET';
    const input = await build(
      [
        { contents: [{ shared: 0 }, 'BT /F1 12 Tf 72 700 Td (PAGEONE) Tj ET'] },
        { contents: [{ shared: 0 }, 'BT /F1 12 Tf 72 700 Td (PAGETWO) Tj ET'] },
      ],
      { shared: [header] },
    );
    const [p1, p2] = await inspect(input);
    // The editor warns from this that removed text stays on the other page.
    expect(p1!.sharedWith).toEqual([1]);
    expect(p2!.sharedWith).toEqual([0]);
    const head = p1!.runs[0]!;
    const { bytes } = await edit(input, [remove(p1!, [head])]);
    await expectValidPdf(bytes);
    const texts = await pageTexts(bytes);
    expect(texts[0]).not.toContain('SHAREDHEAD');
    expect(texts[0]).toContain('PAGEONE');
    expect(texts[1]).toContain('SHAREDHEAD');
    expect(texts[1]).toContain('PAGETWO');
    const [q1, q2] = await inspect(bytes);
    expect(q1!.sharedWith).toEqual([]);
    expect(q2!.sharedWith).toEqual([]);
  });

  it('refuses, before saving, when a comment’s appearance is the page’s content', async () => {
    const input = await build([{ contents: ['BT /F1 12 Tf 72 700 Td (INAPPEARANCE) Tj ET'] }]);
    const doc = await PDFDocument.load(input);
    const page = doc.getPage(0);
    const contents = page.node.get(PDFName.of('Contents'))!;
    const annot = doc.context.obj({
      Type: 'Annot',
      Subtype: 'Square',
      Rect: [0, 0, 10, 10],
      AP: { N: contents },
    });
    page.node.set(PDFName.of('Annots'), doc.context.obj([doc.context.register(annot)]));
    const shared = await doc.save();
    const [p1] = await inspect(shared);
    // Saving would keep a copy of the removed text in the comment: refused, typed, no file.
    await expect(edit(shared, [remove(p1!, p1!.runs)])).rejects.toMatchObject({
      code: 'unsupported',
    });
  });

  it("keeps the next line in place when a run started by ' is removed", async () => {
    const input = await build([
      { contents: ["BT /F1 12 Tf 14 TL 72 700 Td (first) Tj (GONE) ' (third) ' ET"] },
    ]);
    const [page] = await inspect(input);
    expect(page!.runs).toHaveLength(3);
    const before = await items(input);
    const { bytes } = await edit(input, [remove(page!, [page!.runs[1]!])]);
    const after = await items(bytes);
    expect(after).toEqual(before.filter(([s]) => s !== 'GONE'));
  });

  it('keeps spacing set by " when its run is removed', async () => {
    const input = await build([
      { contents: ['BT /F1 12 Tf 14 TL 72 700 Td 5 1 (GONE) " 0 -14 Td (a b) Tj ET'] },
    ]);
    const [page] = await inspect(input);
    const before = await items(input);
    const { bytes } = await edit(input, [remove(page!, [page!.runs[0]!])]);
    expect(await items(bytes)).toEqual(before.filter(([s]) => s !== 'GONE'));
  });

  it('removes and adds text in one save (a replacement)', async () => {
    const input = await build([{ contents: [TWO_LINES] }]);
    const [page] = await inspect(input);
    const { bytes } = await edit(input, [
      remove(page!, [page!.runs[0]!]),
      {
        kind: 'text',
        page: 0,
        x: 0.1,
        y: 0.1,
        text: 'Replacement',
        font: 'sans',
        bold: false,
        italic: false,
        size: 12,
        color: '#000000',
      },
    ]);
    const text = (await pageTexts(bytes))[0]!;
    expect(text).toContain('Replacement');
    expect(text).toContain('keepme');
    expect(await rawText(bytes)).not.toContain('SECRETALPHA');
  });

  it('refuses a stale page hash', async () => {
    const input = await build([{ contents: [TWO_LINES] }]);
    const [page] = await inspect(input);
    const item = { ...remove(page!, [page!.runs[0]!]), hash: '0'.repeat(64) } as EditItem;
    await expect(edit(input, [item])).rejects.toMatchObject({ code: 'invalid_input' });
  });

  it('refuses an unknown run id and a refused run', async () => {
    const input = await build([
      { contents: ['BT /F1 12 Tf 7 Tr 72 700 Td (CLIPPED) Tj ET\n' + TWO_LINES] },
    ]);
    const [page] = await inspect(input);
    const clipped = page!.runs[0]!;
    expect(clipped.editable).toBe('clipping-text');
    await expect(edit(input, [remove(page!, [clipped])])).rejects.toMatchObject({
      code: 'invalid_input',
    });
    const missing = { ...remove(page!, []), runs: [123456] } as EditItem;
    await expect(edit(input, [missing])).rejects.toMatchObject({ code: 'invalid_input' });
  });

  it('marks invisible text (Tr 3) as hidden but removable', async () => {
    const input = await build([{ contents: ['BT /F1 12 Tf 3 Tr 72 700 Td (OCRLAYER) Tj ET'] }]);
    const [page] = await inspect(input);
    expect(page!.runs[0]).toMatchObject({ hidden: true, editable: true });
    const { bytes } = await edit(input, [remove(page!, [page!.runs[0]!])]);
    expect(await rawText(bytes)).not.toContain('OCRLAYER');
  });
});

describe('removeText and replacement text (/ActualText)', () => {
  it('removes an inline /ActualText span with its text', async () => {
    const input = await build([
      {
        contents: [
          '/Span <</ActualText (ALTSECRET)>> BDC BT /F1 12 Tf 72 700 Td (shown) Tj ET EMC\n' +
            'BT /F1 12 Tf 72 680 Td (keepme) Tj ET',
        ],
      },
    ]);
    const [page] = await inspect(input);
    expect(page!.runs[0]!.editable).toBe(true);
    const { bytes } = await edit(input, [remove(page!, [page!.runs[0]!])]);
    const raw = await rawText(bytes);
    expect(raw).not.toContain('ALTSECRET');
    expect(raw).not.toContain('shown');
    expect(await items(bytes)).toEqual([['keepme', 72, 680]]);
  });

  it('groups runs that share a span and removes them only together', async () => {
    const input = await build([
      {
        contents: [
          '/Span <</ActualText (ALTSECRET)>> BDC BT /F1 12 Tf 72 700 Td (one) Tj ET ' +
            'BT /F1 12 Tf 72 680 Td (two) Tj ET EMC',
        ],
      },
    ]);
    const [page] = await inspect(input);
    const [a, b] = page!.runs;
    expect(a!.group).not.toBeNull();
    expect(a!.group).toBe(b!.group);
    await expect(edit(input, [remove(page!, [a!])])).rejects.toMatchObject({
      code: 'invalid_input',
    });
    const { bytes } = await edit(input, [remove(page!, [a!, b!])]);
    expect(await rawText(bytes)).not.toContain('ALTSECRET');
  });

  it('refuses text whose replacement is in a /Properties resource', async () => {
    const input = await build([
      {
        contents: ['/Span /P1 BDC BT /F1 12 Tf 72 700 Td (shown) Tj ET EMC'],
        properties: { P1: { ActualText: 'ALTSECRET' } },
      },
    ]);
    const [page] = await inspect(input);
    expect(page!.runs[0]!.editable).toBe('actual-text');
  });

  it('refuses text the structure tree describes with /Alt', async () => {
    const input = await build(
      [
        {
          contents: [
            '/P <</MCID 0>> BDC BT /F1 12 Tf 72 700 Td (described) Tj ET EMC\n' +
              '/P <</MCID 1>> BDC BT /F1 12 Tf 72 680 Td (plain) Tj ET EMC',
          ],
        },
      ],
      { tagged: { page: 0, mcid: 0 } },
    );
    const [page] = await inspect(input);
    expect(page!.runs.map((r) => r.editable)).toEqual(['tagged-alt-text', true]);
  });

  it('refuses described text when the structure element names no page', async () => {
    // Review regression: with no /Pg the run was offered and STRUCTSECRET stayed in the file.
    const input = await build(
      [
        {
          contents: [
            '/P <</MCID 0>> BDC BT /F1 12 Tf 72 700 Td (described) Tj ET EMC\n' +
              '/P <</MCID 1>> BDC BT /F1 12 Tf 72 680 Td (plain) Tj ET EMC',
          ],
        },
        { contents: ['/P <</MCID 0>> BDC BT /F1 12 Tf 72 700 Td (other) Tj ET EMC'] },
      ],
      { tagged: { page: 0, mcid: 0, noPg: true, actualText: 'STRUCTSECRET' } },
    );
    const pages = await inspect(input);
    expect(pages[0]!.runs.map((r) => r.editable)).toEqual(['tagged-alt-text', true]);
    // The page is unknown, so the MCID counts on every page.
    expect(pages[1]!.runs[0]!.editable).toBe('tagged-alt-text');
    await expect(edit(input, [remove(pages[0]!, [pages[0]!.runs[0]!])])).rejects.toThrow();
  });
});

describe('removeText and expansion text (/E)', () => {
  it('cuts an inline /E span with its text', async () => {
    // Pre-merge check regression: the run was removable and ZZEXPANDZZ stayed in the stream.
    const input = await build([
      {
        contents: [
          '/Span <</E (ZZEXPANDZZ)>> BDC BT /F1 12 Tf 72 700 Td (Conf.) Tj ET EMC\n' +
            'BT /F1 12 Tf 72 680 Td (keepme) Tj ET',
        ],
      },
    ]);
    const [page] = await inspect(input);
    const [abbr] = page!.runs;
    expect(abbr!.editable).toBe(true);
    const { bytes } = await edit(input, [remove(page!, [abbr!])]);
    const raw = await rawText(bytes);
    expect(raw).not.toContain('ZZEXPANDZZ');
    expect(raw).not.toContain('Conf.');
    expect(await items(bytes)).toEqual([['keepme', 72, 680]]);
  });

  it('refuses text whose /E is in a /Properties resource', async () => {
    const input = await build([
      {
        contents: ['/Span /P1 BDC BT /F1 12 Tf 72 700 Td (Conf.) Tj ET EMC'],
        properties: { P1: { E: 'ZZEXPANDZZ' } },
      },
    ]);
    const [page] = await inspect(input);
    expect(page!.runs[0]!.editable).toBe('actual-text');
  });
});

describe('removeText and malformed structure trees', () => {
  const content =
    '/P <</MCID 0>> BDC BT /F1 12 Tf 72 700 Td (described) Tj ET EMC\n' +
    '/P <</MCID 1>> BDC BT /F1 12 Tf 72 680 Td (plain) Tj ET EMC';

  it('refuses text an element describes with /E', async () => {
    const input = await build([{ contents: [content] }], {
      tree(doc) {
        const ctx = doc.context;
        const page = doc.getPages()[0]!.ref;
        const elem = ctx.obj({ Type: 'StructElem', S: 'Span', Pg: page, K: 0 }) as PDFDict;
        elem.set(PDFName.of('E'), PDFString.of('STRUCTSECRET'));
        const root = ctx.obj({ Type: 'StructTreeRoot', K: ctx.register(elem) });
        doc.catalog.set(PDFName.of('StructTreeRoot'), ctx.register(root));
      },
    });
    const [page] = await inspect(input);
    expect(page!.runs.map((r) => r.editable)).toEqual(['tagged-alt-text', true]);
  });

  it('refuses text reached through a marked-content reference without /Type /MCR', async () => {
    // Pre-merge check regression: the reference was skipped and STRUCTSECRET stayed in the file.
    const input = await build([{ contents: [content] }], {
      tree(doc) {
        const ctx = doc.context;
        const page = doc.getPages()[0]!.ref;
        const mcr = ctx.obj({ Pg: page, MCID: 0 });
        const elem = ctx.obj({ Type: 'StructElem', S: 'Figure', K: [mcr] }) as PDFDict;
        elem.set(PDFName.of('ActualText'), PDFString.of('STRUCTSECRET'));
        const root = ctx.obj({ Type: 'StructTreeRoot', K: ctx.register(elem) });
        doc.catalog.set(PDFName.of('StructTreeRoot'), ctx.register(root));
      },
    });
    const [page] = await inspect(input);
    expect(page!.runs.map((r) => r.editable)).toEqual(['tagged-alt-text', true]);
    await expect(edit(input, [remove(page!, [page!.runs[0]!])])).rejects.toThrow();
  });

  it('refuses text whose element is reachable only through the /ParentTree', async () => {
    // Pre-merge check regression: /K did not lead to the element, so its text was offered.
    const input = await build(
      [{ contents: [content] }, { contents: [content.replace('(described)', '(other)')] }],
      {
        tree(doc) {
          const ctx = doc.context;
          const [first, second] = doc.getPages();
          first!.node.set(PDFName.of('StructParents'), PDFNumber.of(0));
          second!.node.set(PDFName.of('StructParents'), PDFNumber.of(1));
          const root = ctx.obj({ Type: 'StructTreeRoot', K: [] }) as PDFDict;
          const rootRef = ctx.register(root);
          // Neither element gives /Pg or /K: only the /ParentTree ties them to the pages.
          const elem = ctx.obj({ Type: 'StructElem', S: 'Figure', P: rootRef }) as PDFDict;
          elem.set(PDFName.of('Alt'), PDFString.of('STRUCTSECRET'));
          const plain = ctx.obj({ Type: 'StructElem', S: 'P', P: rootRef });
          const elemRef = ctx.register(elem);
          const plainRef = ctx.register(plain);
          const leaf = ctx.obj({ Nums: [1, [plainRef, plainRef]] });
          const tree = ctx.obj({ Nums: [0, [elemRef, plainRef]], Kids: [ctx.register(leaf)] });
          root.set(PDFName.of('ParentTree'), ctx.register(tree));
          doc.catalog.set(PDFName.of('StructTreeRoot'), rootRef);
        },
      },
    );
    const pages = await inspect(input);
    expect(pages[0]!.runs.map((r) => r.editable)).toEqual(['tagged-alt-text', true]);
    // The second page's MCID 0 belongs to an undescribed element.
    expect(pages[1]!.runs.map((r) => r.editable)).toEqual([true, true]);
  });

  it('refuses text whose element inherits a description from its parent via /P', async () => {
    const input = await build([{ contents: [content] }], {
      tree(doc) {
        const ctx = doc.context;
        doc.getPages()[0]!.node.set(PDFName.of('StructParents'), PDFNumber.of(0));
        const root = ctx.obj({ Type: 'StructTreeRoot' }) as PDFDict;
        const rootRef = ctx.register(root);
        const parent = ctx.obj({ Type: 'StructElem', S: 'Figure', P: rootRef }) as PDFDict;
        parent.set(PDFName.of('ActualText'), PDFString.of('STRUCTSECRET'));
        const child = ctx.obj({ Type: 'StructElem', S: 'Span', P: ctx.register(parent) });
        const tree = ctx.obj({ Nums: [0, [ctx.register(child)]] });
        root.set(PDFName.of('ParentTree'), ctx.register(tree));
        doc.catalog.set(PDFName.of('StructTreeRoot'), rootRef);
      },
    });
    const [page] = await inspect(input);
    expect(page!.runs.map((r) => r.editable)).toEqual(['tagged-alt-text', true]);
  });
});

describe('removeText and large structure trees', () => {
  const content =
    '/P <</MCID 0>> BDC BT /F1 12 Tf 72 700 Td (described) Tj ET EMC\n' +
    '/P <</MCID 1>> BDC BT /F1 12 Tf 72 680 Td (plain) Tj ET EMC';

  it('reads a large, well-formed tree in full instead of locking every tagged run', async () => {
    // Shaped like a long Word export: a Document element over many paragraphs, each owning one
    // MCID, listed again in the /ParentTree. The passes used to share one budget, so a tree
    // this size counted as too big and every tagged run was refused. Written as raw bytes:
    // pdf-lib takes far longer to save this many objects.
    const [page] = await inspect(largeTaggedPdf(content, 40_000));
    expect(page!.runs.map((r) => r.editable)).toEqual(['tagged-alt-text', true]);
  }, 60_000);

  it('re-walks an element the /ParentTree shows is described after /K found it undescribed', async () => {
    // Doubly malformed: /K reaches the child directly (its describing parent is not under /K),
    // and the /ParentTree array lists the child only at MCID 1, while the child's own /K
    // also owns MCID 0.
    const input = await build([{ contents: [content] }], {
      tree(doc) {
        const ctx = doc.context;
        const page = doc.getPages()[0]!;
        page.node.set(PDFName.of('StructParents'), PDFNumber.of(0));
        const root = ctx.obj({ Type: 'StructTreeRoot' }) as PDFDict;
        const rootRef = ctx.register(root);
        const parent = ctx.obj({ Type: 'StructElem', S: 'Figure', P: rootRef }) as PDFDict;
        parent.set(PDFName.of('ActualText'), PDFString.of('STRUCTSECRET'));
        const child = ctx.register(
          ctx.obj({ Type: 'StructElem', S: 'Span', P: ctx.register(parent), Pg: page.ref, K: 0 }),
        );
        const other = ctx.register(ctx.obj({ Type: 'StructElem', S: 'P', P: rootRef }));
        root.set(PDFName.of('K'), child);
        root.set(PDFName.of('ParentTree'), ctx.register(ctx.obj({ Nums: [0, [other, child]] })));
        doc.catalog.set(PDFName.of('StructTreeRoot'), rootRef);
      },
    });
    const [page] = await inspect(input);
    expect(page!.runs.map((r) => r.editable)).toEqual(['tagged-alt-text', 'tagged-alt-text']);
  });
});

describe('content splicing', () => {
  const res: Resources = {
    font: () => ({
      codeLength: 1,
      width: () => 500,
      ascent: 700,
      descent: -200,
      family: 'sans',
      bold: false,
      italic: false,
    }),
    propertiesReplaceText: () => false,
    form: () => undefined,
  };

  it('is the identity when nothing is removed', () => {
    const content = enc.encode(TWO_LINES);
    expect(splice(content, [])).toEqual(content);
  });

  it('re-reads the same surviving runs after a cut', () => {
    const content = enc.encode(TWO_LINES + '\nBT /F1 12 Tf 72 660 Td [(x) -20 (y)] TJ ET');
    const before = interpret(content, res);
    const out = splice(content, before.runs[1]!.ops);
    const after = interpret(out, res);
    expect(after.runs.map((r) => r.matrix)).toEqual(
      [before.runs[0]!, before.runs[2]!].map((r) => r.matrix),
    );
  });

  it('refuses overlapping cuts', () => {
    const content = enc.encode(TWO_LINES);
    expect(() =>
      splice(content, [
        { start: 0, end: 10, keep: '' },
        { start: 5, end: 12, keep: '' },
      ]),
    ).toThrow();
  });
});

describe('removeText on the fuzz content corpus', () => {
  it('removes every removable run of each page and verifies the result', async () => {
    const { contentPdfs } = await import('../fuzz/content-corpus.ts');
    for (const { name, bytes: input } of await contentPdfs()) {
      const [page] = await inspect(input);
      const editable = page!.runs.filter((r) => r.editable === true);
      expect(editable.length, name).toBeGreaterThan(0);
      const { bytes, data } = await edit(input, [remove(page!, editable)]);
      expect(data.removed, name).toEqual([{ page: 0, runs: editable.length }]);
      await expectValidPdf(bytes);
      const left = (await inspect(bytes))[0]!.runs;
      expect(
        left.filter((r) => r.editable === true),
        name,
      ).toEqual([]);
    }
  });
});

describe('removeText on hand-written files', () => {
  it('handles streams whose /Length is an indirect object', async () => {
    // pdf-lib always writes direct lengths, so this file is written by hand, with its table.
    // (Removal from a file without a readable table is refused: see content/versions.ts.)
    const content = 'BT /F1 12 Tf 72 700 Td (GONEWORD) Tj ET BT /F1 12 Tf 72 680 Td (stays) Tj ET';
    const objects = [
      '<< /Type /Catalog /Pages 2 0 R >>',
      '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
      '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R\n/Resources << /Font << /F1 6 0 R >> >> >>',
      `<< /Length 5 0 R >> stream\n${content}\nendstream`,
      `${content.length}`,
      '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
    ];
    let pdf = '%PDF-1.7\n';
    const at: number[] = [];
    objects.forEach((body, i) => {
      at.push(pdf.length);
      pdf += `${i + 1} 0 obj ${body} endobj\n`;
    });
    const xref = pdf.length;
    pdf += `xref\n0 7\n0000000000 65535 f \n${at.map((o) => `${String(o).padStart(10, '0')} 00000 n \n`).join('')}`;
    pdf += `trailer << /Root 1 0 R /Size 7 >>\nstartxref\n${xref}\n%%EOF\n`;
    const input = enc.encode(pdf);
    const [page] = await inspect(input);
    const { bytes } = await edit(input, [remove(page!, [page!.runs[0]!])]);
    const raw = await rawText(bytes);
    expect(raw).not.toContain('GONEWORD');
    expect(raw).toContain('stays');
  });
});

/** The document information dictionary (pdf-lib keeps its getter private). */
const info = (doc: PDFDocument) => (doc as unknown as { getInfoDict(): PDFDict }).getInfoDict();

describe('old content kept elsewhere', () => {
  // Review regression: a stream marked /Subtype /Image was skipped by the old-copy check.
  const SECRET_PAGE =
    'BT /F1 12 Tf 72 700 Td (SECRETWORD) Tj ET\nBT /F1 12 Tf 72 600 Td (keepme) Tj ET';
  async function make(opts: { subtypeOnContents?: boolean; stash?: 'same' | 'copy-as-image' }) {
    const doc = await PDFDocument.create();
    const ctx = doc.context;
    const font = await doc.embedFont(StandardFonts.Helvetica);
    const page = doc.addPage([612, 792]);
    const content = ctx.flateStream(enc.encode(SECRET_PAGE));
    if (opts.subtypeOnContents) content.dict.set(PDFName.of('Subtype'), PDFName.of('Image'));
    const ref = ctx.register(content);
    page.node.set(PDFName.of('Contents'), ref);
    page.node.set(PDFName.of('Resources'), ctx.obj({ Font: { F1: font.ref } }));
    if (opts.stash === 'same') info(doc).set(PDFName.of('Stash'), ref);
    if (opts.stash === 'copy-as-image') {
      const copy = ctx.flateStream(enc.encode(SECRET_PAGE), { Subtype: 'Image' } as never);
      info(doc).set(PDFName.of('Stash'), ctx.register(copy));
    }
    return doc.save({ useObjectStreams: false });
  }

  it('refuses page content that calls itself an image', async () => {
    const [page] = await inspect(await make({ subtypeOnContents: true }));
    expect(page!.refuse).toBe('malformed');
    expect(page!.runs.every((r) => r.editable !== true)).toBe(true);
  });

  it('refuses when the old content object is still referenced elsewhere', async () => {
    const input = await make({ stash: 'same' });
    const [page] = await inspect(input);
    // Refused by the op before saving (typed), not left to the save-time verification.
    await expect(edit(input, [remove(page!, [page!.runs[0]!])])).rejects.toMatchObject({
      code: 'unsupported',
      message: expect.stringMatching(/also used by another part of the file/),
    });
  });

  it('refuses when a copy of the old content is kept as an image stream', async () => {
    const input = await make({ stash: 'copy-as-image' });
    const [page] = await inspect(input);
    await expect(edit(input, [remove(page!, [page!.runs[0]!])])).rejects.toThrow(/old copy/);
  });
});

describe('verifyRemovals', () => {
  // Each check must catch a doctored result on its own (a no-op check would pass every other test).
  async function prepared() {
    const input = await build([{ contents: [TWO_LINES] }]);
    const [page] = await inspect(input);
    const doc = await loadPdf(buf(input));
    const removal = await removeRuns(doc, doc.getPage(0), page!.hash, [page!.runs[0]!.id]);
    await doc.flush();
    sweepUnreachable(doc.context);
    const saved = await savePdf(doc);
    const removals = new Map([[0, removal]]);
    const out = async () => loadPdf(buf(saved));
    return { removals, out, removal };
  }
  const setContent = (doc: PDFDocument, text: string) =>
    doc
      .getPage(0)
      .node.set(
        PDFName.of('Contents'),
        doc.context.register(doc.context.flateStream(enc.encode(text))),
      );

  it('passes the real result', async () => {
    const { removals, out } = await prepared();
    await expect(verifyRemovals(await out(), removals)).resolves.toBeUndefined();
  });

  it('fails when the old content object is still in the file', async () => {
    const { removals, out, removal } = await prepared();
    const doc = await out();
    // The backstop for the op's own check: an old content object kept under /Info.
    const [num, gen] = removal.oldRefs[0]!.split(' ').map(Number);
    doc.context.assign(
      PDFRef.of(num!, gen!),
      doc.context.flateStream(enc.encode('BT /F1 12 Tf 72 700 Td (OLD) Tj ET')),
    );
    await expect(verifyRemovals(doc, removals)).rejects.toThrow(/old content is also used/);
  });

  it('fails when text that should stay changed', async () => {
    const { removals, out } = await prepared();
    const doc = await out();
    setContent(doc, 'BT /F1 12 Tf 72 680 Td (keepmX) Tj ET');
    await expect(verifyRemovals(doc, removals)).rejects.toThrow(/should stay changed/);
  });

  it('fails when text that should stay is gone', async () => {
    const { removals, out } = await prepared();
    const doc = await out();
    setContent(doc, 'q Q');
    await expect(verifyRemovals(doc, removals)).rejects.toThrow(/should stay is gone/);
  });

  it('fails when an old copy of the page is still in the file', async () => {
    const { removals, removal, out } = await prepared();
    const doc = await out();
    const copy = doc.context.register(doc.context.flateStream(removal.original));
    doc.catalog.set(PDFName.of('Junk'), copy);
    await expect(verifyRemovals(doc, removals)).rejects.toThrow(/old copy/);
  });

  it('fails when the file has unreachable objects', async () => {
    const { removals, out } = await prepared();
    const doc = await out();
    doc.context.register(doc.context.obj({ Leftover: 1 }));
    await expect(verifyRemovals(doc, removals)).rejects.toThrow(/unused objects/);
  });

  it('fails when an edited page is missing', async () => {
    const { removal, out } = await prepared();
    await expect(verifyRemovals(await out(), new Map([[5, removal]]))).rejects.toThrow(
      /page is missing/,
    );
  });
});
