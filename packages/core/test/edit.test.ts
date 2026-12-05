import {
  concatTransformationMatrix,
  degrees,
  PDFDocument,
  PDFName,
  PDFRawStream,
  pushGraphicsState,
} from 'pdf-lib';
import { describe, expect, it } from 'vitest';
import { fixtureBuffer, readFixture } from '../fixtures/corpus.ts';
import { runOp } from '../src/dispatch.ts';
import { EDIT_LIMITS } from '../src/limits.ts';
import type { EditItem } from '../src/ops/edit.ts';
import { expectMatchesGolden, expectValidPdf, noopCtx, pageTexts, renderPage } from './helpers.ts';

const file = (name: string) => ({ name, bytes: fixtureBuffer(name) });
const bytesFile = (name: string, bytes: Uint8Array) => ({
  name,
  bytes: bytes.slice().buffer as ArrayBuffer,
});

/** A small PNG used as an added picture. */
async function picturePng(): Promise<ArrayBuffer> {
  const { createCanvas } = await import('@napi-rs/canvas');
  const c = createCanvas(120, 80);
  const g = c.getContext('2d');
  g.fillStyle = '#1565c0';
  g.fillRect(0, 0, 120, 80);
  g.fillStyle = '#ffca28';
  g.beginPath();
  g.arc(60, 40, 25, 0, Math.PI * 2);
  g.fill();
  return new Uint8Array(await c.encode('png')).buffer as ArrayBuffer;
}

const text = (over: Partial<Extract<EditItem, { kind: 'text' }>> = {}): EditItem => ({
  kind: 'text',
  page: 0,
  x: 0.1,
  y: 0.1,
  text: 'Hello',
  font: 'sans',
  bold: false,
  italic: false,
  size: 14,
  color: '#000000',
  ...over,
});
const rect = (over: Record<string, unknown> = {}): EditItem =>
  ({
    kind: 'rectangle',
    page: 0,
    x: 0.1,
    y: 0.1,
    width: 0.2,
    height: 0.1,
    stroke: '#000000',
    fill: null,
    strokeWidth: 2,
    ...over,
  }) as EditItem;
const imageItem = (over: Record<string, unknown> = {}): EditItem =>
  ({
    kind: 'image',
    page: 0,
    x: 0.1,
    y: 0.5,
    width: 0.3,
    height: 0.2,
    image: 0,
    ...over,
  }) as EditItem;

async function run(
  edits: EditItem[],
  images: ArrayBuffer[] = [],
  name = 'simple.pdf',
  bytes?: Uint8Array,
) {
  const input = bytes ? bytesFile(name, bytes) : file(name);
  const out = await runOp('edit', { file: input, images, edits }, noopCtx);
  return out.files[0]!;
}

describe('edit', () => {
  it('draws every kind of item on one page', async () => {
    const png = await picturePng();
    const out = await run(
      [
        text({
          x: 0.08,
          y: 0.08,
          text: 'Added heading\nSecond line',
          font: 'serif',
          bold: true,
          size: 24,
          color: '#b71c1c',
        }),
        imageItem({ x: 0.55, y: 0.08, width: 0.35, height: 0.2 }),
        rect({
          x: 0.08,
          y: 0.3,
          width: 0.35,
          height: 0.12,
          stroke: '#1b5e20',
          fill: '#c8e6c9',
          strokeWidth: 3,
        }),
        {
          ...rect({ x: 0.55, y: 0.3, width: 0.35, height: 0.12, stroke: '#4a148c' }),
          kind: 'ellipse',
        } as EditItem,
        {
          kind: 'line',
          page: 0,
          x1: 0.08,
          y1: 0.5,
          x2: 0.9,
          y2: 0.55,
          stroke: '#0d47a1',
          strokeWidth: 2,
        },
        { kind: 'highlight', page: 0, x: 0.08, y: 0.6, width: 0.5, height: 0.04, color: '#ffeb3b' },
        { kind: 'cover', page: 0, x: 0.08, y: 0.7, width: 0.5, height: 0.08, color: '#ffffff' },
      ],
      [png],
    );
    expect(await expectValidPdf(out.bytes)).toBe(3);
    await expectMatchesGolden(await renderPage(out.bytes, 1), 'edit-all-kinds');
  });

  it('adds extractable text on the right page only', async () => {
    const out = await run([
      text({ text: 'Alpha line\nBeta line' }),
      text({ page: 1, text: 'OnlyOnPageTwo' }),
    ]);
    const texts = await pageTexts(out.bytes);
    expect(texts[0]).toContain('Alpha line');
    expect(texts[0]).toContain('Beta line');
    expect(texts[0]).not.toContain('OnlyOnPageTwo');
    expect(texts[1]).toContain('OnlyOnPageTwo');
    expect(texts[2]).not.toContain('OnlyOnPageTwo');
  });

  it('keeps text and shapes upright on a rotated page', async () => {
    const src = await PDFDocument.load(readFixture('simple.pdf'));
    src.getPage(0).setRotation(degrees(90));
    const out = await runOp(
      'edit',
      {
        file: bytesFile('r.pdf', await src.save()),
        images: [],
        edits: [
          text({ x: 0.05, y: 0.05, text: 'Upright text', size: 28, color: '#b71c1c' }),
          rect({ x: 0.05, y: 0.15, width: 0.3, height: 0.1, stroke: '#0d47a1', fill: '#bbdefb' }),
        ],
      },
      noopCtx,
    );
    await expectMatchesGolden(await renderPage(out.files[0]!.bytes, 1), 'edit-rotated-90');
  });

  it('cover hides on screen but does not remove the original text', async () => {
    const before = (await pageTexts(new Uint8Array(fixtureBuffer('simple.pdf'))))[0]!;
    const word = before.split(/\s+/).find((w) => /^[A-Za-z]{4,}$/.test(w));
    expect(word, 'a word on page 1').toBeDefined();
    const out = await run([
      { kind: 'cover', page: 0, x: 0, y: 0, width: 1, height: 1, color: '#ffffff' },
    ]);
    expect((await pageTexts(out.bytes))[0]).toContain(word!);
  });

  it('embeds an image used twice only once', async () => {
    const png = await picturePng();
    const imageCount = async (bytes: Uint8Array) => {
      const doc = await PDFDocument.load(bytes);
      let n = 0;
      for (const [, obj] of doc.context.enumerateIndirectObjects()) {
        if (
          obj instanceof PDFRawStream &&
          obj.dict.get(PDFName.of('Subtype')) === PDFName.of('Image')
        )
          n++;
      }
      return n;
    };
    const one = await run([imageItem()], [png]);
    const two = await run([imageItem(), imageItem({ x: 0.5, y: 0.5 })], [png]);
    expect(await imageCount(one.bytes)).toBe(1);
    expect(await imageCount(two.bytes)).toBe(1);
    expect(two.bytes.length).toBeLessThan(one.bytes.length + 1000);
  });

  it('rejects invalid edits', async () => {
    const png = await picturePng();
    const many = Array.from({ length: EDIT_LIMITS.edits + 1 }, () => rect());
    const cases: [string, EditItem[], ArrayBuffer[]][] = [
      ['empty edits', [], []],
      ['too many edits', many, []],
      ['page out of range', [text({ page: 3 })], []],
      ['negative page', [text({ page: -1 })], []],
      ['non-integer page', [text({ page: 0.5 })], []],
      ['empty text', [text({ text: '' })], []],
      ['whitespace text', [text({ text: '  \n ' })], []],
      ['non-Latin text', [text({ text: '日本' })], []],
      ['font size 2', [text({ size: 2 })], []],
      ['font size 500', [text({ size: 500 })], []],
      ['bad colour', [text({ color: 'red' })], []],
      ['box x 1.5', [rect({ x: 1.5 })], []],
      ['width 0', [rect({ width: 0 })], []],
      ['shape without stroke or fill', [rect({ stroke: null, fill: null })], []],
      ['strokeWidth 0', [rect({ strokeWidth: 0 })], []],
      ['strokeWidth 100', [rect({ strokeWidth: 100 })], []],
      ['missing image', [imageItem({ image: 3 })], [png]],
      ['non-image bytes', [imageItem()], [fixtureBuffer('simple.pdf')]],
      ['unknown kind', [{ kind: 'blur', page: 0 } as unknown as EditItem], []],
      ['unknown font', [text({ font: 'comic' as never })], []],
    ];
    for (const [label, edits, images] of cases) {
      await expect(
        runOp('edit', { file: file('simple.pdf'), images, edits }, noopCtx),
        label,
      ).rejects.toMatchObject({ code: 'invalid_input' });
    }
  });

  it('reports encrypted and damaged inputs', async () => {
    const edits = [text()];
    await expect(
      runOp('edit', { file: file('encrypted.pdf'), images: [], edits }, noopCtx),
    ).rejects.toMatchObject({ code: 'encrypted' });
    await expect(
      runOp('edit', { file: file('not-a-pdf.pdf'), images: [], edits }, noopCtx),
    ).rejects.toMatchObject({ code: 'damaged' });
  });

  it('names the output after the input', async () => {
    expect((await run([text()])).name).toBe('simple-edited.pdf');
  });
});

/** RGB of the pixel at fractions (fx, fy) of a rendered page, measured from the top-left. */
function pixelAt(
  r: { width: number; height: number; data: Uint8ClampedArray },
  fx: number,
  fy: number,
) {
  const x = Math.min(r.width - 1, Math.floor(fx * r.width));
  const y = Math.min(r.height - 1, Math.floor(fy * r.height));
  const i = (y * r.width + x) * 4;
  return [r.data[i]!, r.data[i + 1]!, r.data[i + 2]!] as const;
}
const near = (a: readonly number[], b: readonly number[], tol = 12) =>
  a.every((v, i) => Math.abs(v - b[i]!) <= tol);

describe('edit geometry', () => {
  it('places items correctly on a 270 degree page with an offset crop box', async () => {
    const src = await PDFDocument.create();
    const page = src.addPage([612, 792]);
    page.setCropBox(50, 80, 500, 600);
    page.setRotation(degrees(270));
    const out = await run(
      [
        text({ x: 0.05, y: 0.6, text: 'Bottom left', size: 28, color: '#b71c1c' }),
        {
          ...rect({
            x: 0.1,
            y: 0.1,
            width: 0.3,
            height: 0.2,
            stroke: '#0d47a1',
            fill: '#2e7d32',
            strokeWidth: 3,
          }),
          kind: 'ellipse',
        } as EditItem,
        imageItem({ x: 0.55, y: 0.6, width: 0.35, height: 0.25 }),
        rect({ x: 0.6, y: 0.1, width: 0.3, height: 0.15, stroke: '#4a148c' }),
      ],
      [await picturePng()],
      'cropped.pdf',
      await src.save(),
    );
    const r = await renderPage(out.bytes, 1);
    // Visual page is the crop box turned sideways: 600 x 500.
    expect(r.width / r.height).toBeCloseTo(600 / 500, 1);
    expect(near(pixelAt(r, 0.25, 0.2), [0x2e, 0x7d, 0x32])).toBe(true);
    const img = pixelAt(r, 0.725, 0.725);
    expect(near(img, [255, 255, 255], 10)).toBe(false);
    await expectMatchesGolden(r, 'edit-rotated-270-cropbox');
  });

  it('is not flipped by an unbalanced graphics state in the existing content', async () => {
    const src = await PDFDocument.create();
    const page = src.addPage([612, 792]);
    page.pushOperators(pushGraphicsState(), concatTransformationMatrix(1, 0, 0, -1, 0, 792));
    const out = await run(
      [rect({ x: 0.1, y: 0.1, width: 0.2, height: 0.1, stroke: null, fill: '#ff0000' })],
      [],
      'flipped.pdf',
      await src.save(),
    );
    const r = await renderPage(out.bytes, 1);
    expect(near(pixelAt(r, 0.2, 0.15), [255, 0, 0])).toBe(true);
    expect(near(pixelAt(r, 0.2, 0.85), [255, 0, 0])).toBe(false);
  });
});
