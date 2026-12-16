// The removal proof (proof.ts): pdf.js's reading of the original against its reading of the
// saved file. These model what the editor runs before it offers a download.
import { PDFDict, PDFDocument, PDFName, StandardFonts } from 'pdf-lib';
import { describe, expect, it } from 'vitest';
import { runOp } from './run-op.ts';
import type { EditItem, EditResult } from '../src/ops/edit.ts';
import type { FractionBox, InspectTextResult } from '../src/ops/inspect-text.ts';
import { PROOF, pixelDifference } from '../src/proof.ts';
import { noopCtx, proofOf } from './helpers.ts';

const enc = new TextEncoder();
const buf = (b: Uint8Array) => b.slice().buffer as ArrayBuffer;
const SECRET = 'BT /F1 14 Tf 72 700 Td (SECRET 4711) Tj ET';
const KEEP = 'BT /F1 14 Tf 72 500 Td (Keep this line) Tj ET';
const BOX = { x: 70 / 612, y: 80 / 792, width: 130 / 612, height: 24 / 792 };

async function pdf(
  contents: string[],
  annots?: (doc: PDFDocument) => unknown,
): Promise<Uint8Array> {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  for (const c of contents) {
    const page = doc.addPage([612, 792]);
    page.node.set(PDFName.of('Contents'), doc.context.register(doc.context.stream(enc.encode(c))));
    page.node.set(PDFName.of('Resources'), doc.context.obj({ Font: { F1: font.ref } }) as PDFDict);
    if (annots) page.node.set(PDFName.of('Annots'), doc.context.obj([annots(doc)] as never));
  }
  return doc.save();
}

async function inspect(bytes: Uint8Array) {
  const out = await runOp('inspectText', { file: { name: 'in.pdf', bytes: buf(bytes) } }, noopCtx);
  return (out.data as InspectTextResult).pages;
}

/** Run the edit op as the editor's proof copy does (boxes unpainted), and prove its result. */
async function proven(
  bytes: Uint8Array,
  edits: (pages: Awaited<ReturnType<typeof inspect>>) => EditItem[],
) {
  const pages = await inspect(bytes);
  const out = await runOp(
    'edit',
    {
      file: { name: 'in.pdf', bytes: buf(bytes) },
      images: [],
      edits: edits(pages),
      unpainted: true,
    },
    noopCtx,
  );
  const proof = (out.data as EditResult).proof!;
  const removed = new Map<number, FractionBox[]>();
  for (const { page, ids } of proof.removedRuns) {
    removed.set(
      page,
      ids.map((id) => pages[page]!.runs.find((r) => r.id === id)!.box),
    );
  }
  return {
    out: out.files[0]!.bytes,
    removed,
    why: await proofOf(bytes, out.files[0]!.bytes, removed),
  };
}

describe('the proof passes ordinary removals', () => {
  it('a redaction box on page 1 of 2; page 2 untouched', async () => {
    const bytes = await pdf([`${SECRET}\n${KEEP}`, KEEP]);
    const r = await proven(bytes, (p) => [{ kind: 'redact', page: 0, hash: p[0]!.hash, ...BOX }]);
    expect(r.removed.get(0)).toHaveLength(1);
    expect(r.why).toBe(null);
  });

  it('removing a run that pdf.js reads as part of a longer item (two chains touching)', async () => {
    // "Hello" ends at 103.9 pt; "SECRET" starts there, in its own chain: pdf.js joins them.
    const bytes = await pdf([
      'BT /F1 14 Tf 72 700 Td (Hello) Tj ET BT /F1 14 Tf 103.906 700 Td (SECRET) Tj ET\n' + KEEP,
    ]);
    const pages = await inspect(bytes);
    const secret = pages[0]!.runs.find((r) => r.box.x * 612 > 100)!;
    const r = await proven(bytes, (p) => [
      { kind: 'removeText', page: 0, hash: p[0]!.hash, runs: [secret.id] },
    ]);
    expect(r.why).toBe(null);
  });

  it('removing a title under a diagonal watermark (review 10: a Paperhold-watermarked file)', async () => {
    // The watermark's box crosses the title's, and its middle is inside it: it is not a piece of
    // the title (another direction and baseline), so it must not count as what is left of it.
    const title = 'BT /F1 48 Tf 54 389 Td (Drills and Exercises) Tj ET';
    const mark = 'BT /F1 64 Tf 0.7071 0.7071 -0.7071 0.7071 140 235 Tm (CONFIDENTIAL) Tj ET';
    const bytes = await pdf([`${title}\n${mark}\n${KEEP}`]);
    const pages = await inspect(bytes);
    const run = pages[0]!.runs.find((r) => r.size === 48)!;
    const r = await proven(bytes, (p) => [
      { kind: 'removeText', page: 0, hash: p[0]!.hash, runs: [run.id] },
    ]);
    expect(r.why).toBe(null);
  });

  it('removing every run of a page, and a whole line', async () => {
    const bytes = await pdf([`${SECRET}\n${KEEP}`]);
    const r = await proven(bytes, (p) => [
      { kind: 'removeText', page: 0, hash: p[0]!.hash, runs: p[0]!.runs.map((x) => x.id) },
    ]);
    expect(r.why).toBe(null);
  });
});

describe('the proof refuses what the user did not see removed', () => {
  const removedAt700 = async (bytes: Uint8Array) => {
    const pages = await inspect(bytes);
    return new Map([[0, pages[0]!.runs.filter((r) => r.box.y < 0.2).map((r) => r.box)]]);
  };

  it('the same words left elsewhere on the page (the review breaks: 700 to 100)', async () => {
    const before = await pdf([`${SECRET}\n${KEEP}`]);
    const after = await pdf([`BT /F1 14 Tf 72 100 Td (SECRET 4711) Tj ET\n${KEEP}`]);
    expect(await proofOf(before, after, await removedAt700(before))).toMatch(
      /SECRET 4711.*not in the original/,
    );
  });

  it('a hidden 6 pt word outside the box', async () => {
    const before = await pdf([`${SECRET}\n${KEEP}`]);
    const after = await pdf([`${KEEP}\nBT 3 Tr /F1 6 Tf 300 300 Td (HIDE) Tj ET`]);
    expect(await proofOf(before, after, await removedAt700(before))).toMatch(/HIDE/);
  });

  it('a visible 6 pt word added to a line next to the removed text', async () => {
    const before = await pdf([`${SECRET}\n${KEEP}`]);
    const after = await pdf([`BT /F1 6 Tf 72 700 Td (x) Tj ET\n${KEEP}`]);
    expect(await proofOf(before, after, await removedAt700(before))).not.toBe(null);
  });

  it('a kept line moved by a point, or changed by a letter', async () => {
    const before = await pdf([`${SECRET}\n${KEEP}`]);
    const moved = await pdf([`${SECRET}\nBT /F1 14 Tf 72 501 Td (Keep this line) Tj ET`]);
    expect(await proofOf(before, moved, new Map(), new Set(), new Set([0]))).toMatch(
      /Keep this line.*missing or moved/,
    );
    const changed = await pdf([`${SECRET}\nBT /F1 14 Tf 72 500 Td (Keep this lime) Tj ET`]);
    expect(await proofOf(before, changed, new Map(), new Set(), new Set([0]))).not.toBe(null);
  });

  it('text removed that core did not report removing', async () => {
    const before = await pdf([`${SECRET}\n${KEEP}`]);
    const after = await pdf([SECRET]);
    expect(await proofOf(before, after, await removedAt700(before))).toMatch(/Keep this line/);
  });

  it('a page that differs where nothing was edited, and a different page count', async () => {
    const before = await pdf([`${SECRET}\n${KEEP}`, KEEP]);
    const after = await pdf([`${SECRET}\n${KEEP}`, `${KEEP}\n${SECRET}`]);
    // Every page's text is compared (review 3b: content a page the user didn't edit shows).
    expect(await proofOf(before, after)).toMatch(/^page 2:/);
    const wide = await PDFDocument.load(after);
    wide.getPage(1).setSize(792, 612);
    expect(await proofOf(before, await wide.save())).toMatch(/page 2 has another size/);
    expect(await proofOf(before, await pdf([KEEP]))).toMatch(/page count/);
  });

  it('a link that differs', async () => {
    const link = (url: string) => (doc: PDFDocument) =>
      doc.context.register(
        doc.context.obj({
          Type: 'Annot',
          Subtype: 'Link',
          Rect: [300, 300, 400, 320],
          A: { S: 'URI', URI: url },
        } as never),
      );
    const before = await pdf([KEEP], link('https://example.invalid/a'));
    expect(
      await proofOf(
        before,
        await pdf([KEEP], link('https://example.invalid/a')),
        new Map(),
        new Set(),
        new Set([0]),
      ),
    ).toBe(null);
    expect(
      await proofOf(
        before,
        await pdf([KEEP], link('https://example.invalid/b')),
        new Map(),
        new Set(),
        new Set([0]),
      ),
    ).toMatch(/annotations/);
    expect(await proofOf(before, await pdf([KEEP]), new Map(), new Set(), new Set([0]))).toMatch(
      /annotations/,
    );
  });

  it('a pictured page with text or annotations left', async () => {
    const before = await pdf([`${SECRET}\n${KEEP}`]);
    expect(await proofOf(before, await pdf(['']), new Map(), new Set([0]))).toBe(null);
    expect(await proofOf(before, await pdf([KEEP]), new Map(), new Set([0]))).toMatch(/pictured/);
  });
});

describe('pixelDifference', () => {
  const W = 200;
  const H = 100;
  const white = () => new Uint8ClampedArray(W * H * 4).fill(255);
  /** A 6 pt word at the editor's scale (2 px a point): about 12 px tall, 24 px wide. */
  const word = (img: Uint8ClampedArray, x: number, y: number) => {
    for (let j = y; j < y + 12; j += 2) {
      for (let i = x; i < x + 24; i += 3) img.fill(0, (j * W + i) * 4, (j * W + i) * 4 + 3);
    }
  };
  it('a 6 pt word outside the masks is far over the limit; inside them it counts nothing', () => {
    const a = white();
    const b = white();
    word(b, 150, 60);
    expect(pixelDifference(a, b, W, H, [])).toBeGreaterThan(PROOF.pixels * 10);
    expect(pixelDifference(a, b, W, H, [[140, 50, 190, 80]])).toBe(0);
  });
  it('faint differences under the channel threshold are not counted', () => {
    const a = white();
    const b = white();
    b.fill(255 - PROOF.channel, 0, 4 * W * 10);
    expect(pixelDifference(a, b, W, H, [])).toBe(0);
  });
});

describe('annotations a redaction box removes (amendment 1)', () => {
  const link = (rect: number[], url: string) => (doc: PDFDocument) =>
    doc.context.register(
      doc.context.obj({
        Type: 'Annot',
        Subtype: 'Link',
        Rect: rect,
        A: { S: 'URI', URI: url },
      } as never),
    );
  const UNDER = [80, 700, 180, 714];

  it('a link under the box is removed by redaction, and the proof allows exactly that', async () => {
    const bytes = await pdf([`${SECRET}\n${KEEP}`], link(UNDER, 'https://example.invalid/s'));
    const pages = await inspect(bytes);
    const out = await runOp(
      'edit',
      {
        file: { name: 'in.pdf', bytes: buf(bytes) },
        images: [],
        edits: [{ kind: 'redact', page: 0, hash: pages[0]!.hash, ...BOX }],
        unpainted: true,
      },
      noopCtx,
    );
    const saved = out.files[0]!.bytes;
    const proof = (out.data as EditResult).proof!;
    const removed = new Map(
      proof.removedRuns.map(({ page, ids }) => [
        page,
        ids.map((id) => pages[page]!.runs.find((r) => r.id === id)!.box),
      ]),
    );
    const covers = new Map([[0, [BOX]]]);
    expect(await proofOf(bytes, saved, removed, new Set(), new Set(), covers)).toBe(null);
    // Without the box as a cover, the missing link is a difference.
    expect(await proofOf(bytes, saved, removed)).toMatch(/annotations/);
  });

  it('a link away from the box may not go, nor change', async () => {
    const before = await pdf([KEEP], link([300, 300, 400, 320], 'https://example.invalid/a'));
    const covers = new Map([[0, [BOX]]]);
    expect(
      await proofOf(before, await pdf([KEEP]), new Map(), new Set(), new Set(), covers),
    ).toMatch(/annotations/);
    const moved = await pdf([KEEP], link(UNDER, 'https://example.invalid/a'));
    expect(await proofOf(before, moved, new Map(), new Set(), new Set(), covers)).toMatch(
      /annotations/,
    );
  });
});
