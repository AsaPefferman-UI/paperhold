// Review of #68 (inherited /Annots, 67fc169). Inherited and merged page attributes: pdf.js reads
// /Annots, /Resources, /MediaBox, /CropBox and /Rotate up the /Parent chain, stops at the first
// entry that is present (even `null`), and MERGES /Resources dictionaries top-level key by key
// (Dict.merge); pdf-lib takes the first entry that is not null, whole.
//
// The reviewer's tests (review68.test.ts). F1-F3 asserted the unsafe behaviour on main 2367788 and
// 67fc169; they now assert the fix.
import {
  PDFArray,
  PDFDict,
  PDFDocument,
  PDFName,
  PDFNull,
  type PDFPage,
  PDFString,
  StandardFonts,
} from 'pdf-lib';
import { describe, expect, it } from 'vitest';
import { readFileSync, readdirSync, existsSync } from 'node:fs';
import { readersDisagree } from '../src/content/versions.ts';
import { runOp } from './run-op.ts';
import type { EditItem } from '../src/ops/edit.ts';
import type { FractionBox, InspectTextResult } from '../src/ops/inspect-text.ts';
import { noopCtx, pageTexts, proofOf, renderPage } from './helpers.ts';

const enc = new TextEncoder();
const buf = (b: Uint8Array) => b.slice().buffer as ArrayBuffer;
const SECRET = 'BT /F1 14 Tf 72 700 Td (SECRET 4711) Tj ET';
const KEEP = 'BT /F1 14 Tf 72 500 Td (Keep this line) Tj ET';
// User space x 70..200, y 688..712 (fractions from the top left of a 612x792 page).
const OVER_SECRET = { x: 70 / 612, y: 80 / 792, width: 130 / 612, height: 24 / 792 };

async function file(
  content: string,
  build: (doc: PDFDocument, page: PDFPage, root: PDFDict, font: unknown) => void,
  objectStreams = false,
): Promise<Uint8Array> {
  const doc = await PDFDocument.create();
  const ctx = doc.context;
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const page = doc.addPage([612, 792]);
  page.node.set(PDFName.of('Contents'), ctx.register(ctx.stream(enc.encode(content))));
  page.node.set(PDFName.of('Resources'), ctx.obj({ Font: { F1: font.ref } } as never));
  const root = ctx.lookup(page.node.get(PDFName.of('Parent'))) as PDFDict;
  build(doc, page, root, font.ref);
  return doc.save({ useObjectStreams: objectStreams });
}

const gate = async (bytes: Uint8Array) =>
  readersDisagree(bytes, (await PDFDocument.load(bytes, { updateMetadata: false })).context);

async function inspect(bytes: Uint8Array) {
  const out = await runOp('inspectText', { file: { name: 'in.pdf', bytes: buf(bytes) } }, noopCtx);
  return (out.data as InspectTextResult).pages;
}

async function tryEdit(bytes: Uint8Array, edits: EditItem[], unpainted = false) {
  try {
    const out = await runOp(
      'edit',
      { file: { name: 'in.pdf', bytes: buf(bytes) }, images: [], edits, unpainted } as never,
      noopCtx,
    );
    return {
      ok: true as const,
      bytes: new Uint8Array(out.files[0]!.bytes as unknown as ArrayBuffer),
    };
  } catch (e) {
    return { ok: false as const, error: String((e as Error).message ?? e) };
  }
}

/** Dark pixels pdf.js renders (scale 1) in user-space rect [x1, y1, x2, y2]. */
async function dark(bytes: Uint8Array, [x1, y1, x2, y2]: number[]) {
  const r = await renderPage(bytes, 1, 1);
  let n = 0;
  for (let y = 792 - y2!; y < 792 - y1!; y++)
    for (let x = x1!; x < x2!; x++) if (r.data[(y * r.width + x) * 4]! < 128) n++;
  return n;
}

const link = (doc: PDFDocument) =>
  doc.context.register(
    doc.context.obj({
      Type: 'Annot',
      Subtype: 'Link',
      Rect: [80, 695, 150, 710],
      A: { S: 'URI', URI: PDFString.of('https://example.invalid/X') },
    } as never),
  );

describe('review 68: the /Parent walk for /Annots', () => {
  it('refuses /Annots on a direct-dictionary /Parent', async () => {
    const bytes = await file(SECRET, (doc, page) => {
      page.node.set(
        PDFName.of('Parent'),
        doc.context.obj({
          Type: 'Pages',
          Annots: [link(doc)],
          Parent: page.node.get(PDFName.of('Parent')),
        } as never),
      );
    });
    expect(await gate(bytes)).toMatch(/inherits \/Annots/);
  });

  it('refuses inherited /Annots when the page tree is in an object stream', async () => {
    const bytes = await file(
      SECRET,
      (doc, _page, root) => root.set(PDFName.of('Annots'), doc.context.obj([link(doc)])),
      true,
    );
    expect(await gate(bytes)).toMatch(/inherits \/Annots/);
  });
});

describe('review 68: merged /Resources (pdf.js Dict.merge) are refused or read conservatively', () => {
  it('an XObject only in the parent /Resources: every text-only box is refused', async () => {
    const bytes = await file(`${SECRET}\n${KEEP}\nq /X Do Q`, (doc, _page, root, f) => {
      const x = doc.context.register(
        doc.context.stream(enc.encode('BT /F1 14 Tf 72 600 Td (XOBJ SECRET 99) Tj ET'), {
          Type: 'XObject',
          Subtype: 'Form',
          BBox: [0, 0, 612, 792],
          Resources: { Font: { F1: f } },
        } as never),
      );
      root.set(PDFName.of('Resources'), doc.context.obj({ XObject: { X: x } } as never));
    });
    expect((await pageTexts(bytes))[0]).toContain('XOBJ SECRET 99'); // pdf.js merges it in
    const hash = (await inspect(bytes))[0]!.hash;
    const out = await tryEdit(bytes, [{ kind: 'redact', page: 0, hash, ...OVER_SECRET }]);
    expect(out.ok).toBe(false);
  });

  it('an ExtGState only in the parent /Resources: the page text is not trusted', async () => {
    const content = `BT /F1 14 Tf /GS1 gs 72 700 Td (SECRET 4711) Tj ET\n${KEEP}`;
    const bytes = await file(content, (doc, _page, root, f) => {
      root.set(
        PDFName.of('Resources'),
        doc.context.obj({ ExtGState: { GS1: { Font: [f, 40] } } } as never),
      );
    });
    const hash = (await inspect(bytes))[0]!.hash;
    expect((await tryEdit(bytes, [{ kind: 'redact', page: 0, hash, ...OVER_SECRET }])).ok).toBe(
      false,
    );
  });
});

describe('review 68: findings, fixed (they were on main 2367788 too)', () => {
  // F1. The page's own /Resources lacks /Font; the parent's has F1. pdf.js merges it in and draws
  // the text in Helvetica. pdf-lib/core find no F1: the run is 'missing-font', measured with
  // FALLBACK_FONT widths (500/1000) and NOT marked `guessed`, so its box is ~15pt short and the
  // page-wide guessed-width blocker in underBox doesn't fire. A box over the drawn tail of the line
  // is accepted, removes nothing, and core's proof passes. (Same with no F1 anywhere: pdf.js then
  // draws with its fallback font.) Caught only by the editor's checkUnderBoxes on the proof copy.
  it('F1 FIXED: a font only in the parent /Resources is refused by the first gate', async () => {
    const merged = await file(`${SECRET}\n${KEEP}`, (doc, page, root, f) => {
      page.node.set(PDFName.of('Resources'), doc.context.obj({ ProcSet: ['PDF'] } as never));
      root.set(PDFName.of('Resources'), doc.context.obj({ Font: { F1: f } } as never));
    });
    const info = await inspect(merged);
    expect(info[0]!.runs[0]!.editable).toBe('missing-font');
    const tail: FractionBox = { ...OVER_SECRET, x: 152 / 612, width: 11 / 612 };
    expect(await dark(merged, [152, 695, 163, 712])).toBeGreaterThan(0); // pdf.js draws "11" there
    expect(await gate(merged)).toMatch(/takes \/Resources \/Font from its page tree/);
    const out = await tryEdit(merged, [{ kind: 'redact', page: 0, hash: info[0]!.hash, ...tail }]);
    expect(out.ok).toBe(false);
  });

  it('F1 FIXED (B2): with no F1 anywhere, a missing-font run counts as guessed widths', async () => {
    // pdf.js draws the text in a fallback font of its own, wider than core's 500/1000 guess.
    const missing = await file(`${SECRET}\n${KEEP}`, (doc, page) => {
      page.node.set(PDFName.of('Resources'), doc.context.obj({ ProcSet: ['PDF'] } as never));
    });
    expect(await gate(missing)).toBe(null);
    const info = await inspect(missing);
    expect(info[0]!.runs[0]!.editable).toBe('missing-font');
    const tail: FractionBox = { ...OVER_SECRET, x: 152 / 612, width: 11 / 612 };
    expect(await dark(missing, [152, 695, 163, 712])).toBeGreaterThan(0); // pdf.js draws there
    const out = await tryEdit(missing, [{ kind: 'redact', page: 0, hash: info[0]!.hash, ...tail }]);
    expect(out.ok).toBe(false);
    if (!out.ok) expect(out.error).toMatch(/can’t be removed/);
  });

  // F2. A box painted by a text-only Redact makes pdf-lib normalize() the page, which adds empty
  // /Font, /XObject and /ExtGState to the page's own /Resources. pdf.js then stops merging the
  // parent's /Font: text drawn invisibly in the preview (a Type 3 font with blank glyphs) is drawn
  // visibly, in pdf.js's fallback font, in the download. The proof copy is unpainted, so it isn't
  // normalized: proof and checkUnderBoxes pass, and the saved file passes the first gate.
  it('F2 FIXED: a font merged from the parent /Resources is refused before anything is painted', async () => {
    const bytes = await file(`${SECRET}\n${KEEP}`, (doc, page, root) => {
      const ctx = doc.context;
      const blank = ctx.register(ctx.stream(enc.encode('500 0 d0'), {}));
      const diffs: unknown[] = [32];
      for (let c = 32; c <= 126; c++) diffs.push(PDFName.of('a'));
      const t3 = ctx.register(
        ctx.obj({
          Type: 'Font',
          Subtype: 'Type3',
          FontBBox: [0, 0, 1000, 1000],
          FontMatrix: [0.001, 0, 0, 0.001, 0, 0],
          CharProcs: { a: blank },
          Encoding: { Type: 'Encoding', Differences: diffs },
          FirstChar: 32,
          LastChar: 126,
          Widths: Array.from({ length: 95 }, () => 500),
          Resources: {},
        } as never),
      );
      page.node.set(PDFName.of('Resources'), ctx.obj({ ProcSet: ['PDF'] } as never));
      root.set(PDFName.of('Resources'), ctx.obj({ Font: { F1: t3 } } as never));
    });
    const blankBox: FractionBox = {
      x: 300 / 612,
      y: 600 / 792,
      width: 100 / 612,
      height: 50 / 792,
    };
    const hash = (await inspect(bytes))[0]!.hash;
    const items: EditItem[] = [{ kind: 'redact', page: 0, hash, ...blankBox }];
    expect(await dark(bytes, [70, 690, 200, 715])).toBe(0); // preview: invisible
    expect(await gate(bytes)).toMatch(/takes \/Resources \/Font from its page tree/);
    expect((await tryEdit(bytes, items)).ok).toBe(false);
    expect((await tryEdit(bytes, items, true)).ok).toBe(false);
  });

  it('F2 FIXED: the proof copy differs from the download by the box alone', async () => {
    // pdf-lib normalises a page it draws on; the proof copy (unpainted) now gets the same.
    const bytes = await file(`${SECRET}\n${KEEP}`, () => {});
    const hash = (await inspect(bytes))[0]!.hash;
    const blankBox: FractionBox = {
      x: 300 / 612,
      y: 600 / 792,
      width: 100 / 612,
      height: 50 / 792,
    };
    const items: EditItem[] = [{ kind: 'redact', page: 0, hash, ...blankBox }];
    const out = await tryEdit(bytes, items);
    const copy = await tryEdit(bytes, items, true);
    expect(out.ok && copy.ok).toBe(true);
    if (!out.ok || !copy.ok) return;
    const shape = async (b: Uint8Array) => {
      const doc = await PDFDocument.load(b, { updateMetadata: false });
      const node = doc.getPage(0).node;
      const res = doc.context.lookup(node.get(PDFName.of('Resources'))) as PDFDict;
      const contents = doc.context.lookup(node.get(PDFName.of('Contents')));
      return {
        keys: node.keys().map(String).sort(),
        resources: res.keys().map(String).sort(),
        streams: contents instanceof PDFArray ? contents.size() : 1,
      };
    };
    expect(await shape(copy.bytes)).toEqual(await shape(out.bytes));
    expect((await shape(copy.bytes)).resources).toEqual(
      expect.arrayContaining(['/ExtGState', '/Font', '/XObject']),
    );
    // Painted: dark pixels in the box; proof copy: none; elsewhere the same.
    expect(await dark(out.bytes, [310, 152, 390, 182])).toBeGreaterThan(100);
    expect(await dark(copy.bytes, [310, 152, 390, 182])).toBe(0);
    // The page with the box is rendered, not drawing-compared, as the editor now does.
    expect(await proofOf(bytes, copy.bytes, new Map([[0, []]]))).toBe(null);
  });

  // F3. An own entry set to null: pdf.js stops there (getInheritableProperty takes any value !==
  // undefined), pdf-lib skips it and inherits. Core then maps the box elsewhere and accepts it
  // without removing SECRET. Caught by the editor (pixel proof and checkUnderBoxes), not by core.
  it('F3 FIXED: own /Rotate, /CropBox or /MediaBox null over an inherited one is refused', async () => {
    const cases: ((doc: PDFDocument, page: PDFPage, root: PDFDict) => void)[] = [
      (d, p, r) => {
        p.node.set(PDFName.of('Rotate'), PDFNull);
        r.set(PDFName.of('Rotate'), d.context.obj(90));
      },
      (d, p, r) => {
        p.node.set(PDFName.of('CropBox'), PDFNull);
        r.set(PDFName.of('CropBox'), d.context.obj([0, 300, 400, 792]));
      },
      (d, p, r) => {
        p.node.set(PDFName.of('MediaBox'), PDFNull);
        r.set(PDFName.of('MediaBox'), d.context.obj([0, 0, 612, 792]));
      },
      (_d, _p, r) => r.set(PDFName.of('Resources'), PDFNull),
    ];
    for (const build of cases) {
      const bytes = await file(`${SECRET}\n${KEEP}`, (doc, page, root) => build(doc, page, root));
      expect(await gate(bytes)).toMatch(/set to null on its page tree/);
      const hash = (await inspect(bytes))[0]!.hash;
      const out = await tryEdit(bytes, [{ kind: 'redact', page: 0, hash, ...OVER_SECRET }]);
      expect(out.ok).toBe(false);
    }
  });

  it('F3 FIXED: an empty or unreadable /MediaBox or /CropBox is refused (pdf.js replaces it)', async () => {
    const cases: [string, unknown][] = [
      ['MediaBox', [0, 0, 0, 792]],
      ['MediaBox', [0, 0, 612, 792, 1]],
      ['CropBox', [100, 100, 100, 400]],
      ['CropBox', 7],
    ];
    for (const [key, value] of cases) {
      const bytes = await file(`${SECRET}\n${KEEP}`, (doc, page) =>
        page.node.set(PDFName.of(key), doc.context.obj(value as never)),
      );
      expect([key, value, await gate(bytes)]).toEqual([
        key,
        value,
        expect.stringMatching(new RegExp(`empty or unreadable /${key}`)),
      ]);
    }
  });

  it('controls: the same /Resources object on page and parent, and a parent subset, pass', async () => {
    const shared = await file(SECRET, (doc, page, root) => {
      const res = doc.context.register(page.node.get(PDFName.of('Resources'))! as never);
      page.node.set(PDFName.of('Resources'), res);
      root.set(PDFName.of('Resources'), res);
    });
    expect(await gate(shared)).toBe(null);
    const subset = await file(SECRET, (doc, _page, root, f) =>
      root.set(PDFName.of('Resources'), doc.context.obj({ Font: { F2: f } } as never)),
    );
    expect(await gate(subset)).toBe(null);
  });
});

describe('review 68: no false refusals on ordinary files', () => {
  it('real fixtures and LibreOffice/MiKTeX samples pass the gate; removeText works on a hyperref file', async () => {
    const real = new URL('../fixtures/real/', import.meta.url);
    const samples =
      'C:/Users/asape/AppData/Local/Temp/claude/f3b8aac4cffb3cae/a687f4a1-fa08-4f6a-8344-9761f7527a1b/scratchpad/samples68/';
    const files: [string, Uint8Array][] = readdirSync(real)
      .filter((f) => f.endsWith('.pdf'))
      .map((f) => [f, new Uint8Array(readFileSync(new URL(f, real)))]);
    if (existsSync(samples)) {
      for (const f of readdirSync(samples).filter((f) => f.endsWith('.pdf'))) {
        files.push([f, new Uint8Array(readFileSync(samples + f))]);
      }
    }
    for (const [name, bytes] of files) expect([name, await gate(bytes)]).toEqual([name, null]);
    const links = files.find(([n]) => n === 'links.pdf');
    if (links) {
      const p = (await inspect(links[1]))[0]!;
      const run = p.runs.find((r) => r.editable === true)!;
      const out = await tryEdit(links[1], [
        { kind: 'removeText', page: 0, hash: p.hash, runs: [run.id] },
      ]);
      expect(out.ok).toBe(true);
    }
  });
});
