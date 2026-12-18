import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { runOp } from './run-op.ts';
import { declaredPixels } from '../src/images.ts';
import { preflight } from '../src/pdf.ts';
import { noopCtx } from './helpers.ts';
import { nodeServices } from './services.ts';

const read = (name: string) =>
  new Uint8Array(readFileSync(new URL(`../fixtures/regressions/${name}`, import.meta.url)));
const ctx = { ...noopCtx, services: nodeServices };

describe('fuzz-found hangs stay fixed', () => {
  it(
    'a cross-reference stream with absurd field widths is rejected quickly',
    { timeout: 5000 },
    async () => {
      const bytes = read('xref-huge-field-width.pdf');
      for (const op of ['split', 'merge', 'compress', 'protect'] as const) {
        const file = { name: 'x.pdf', bytes: bytes.slice().buffer as ArrayBuffer };
        const args =
          op === 'split'
            ? { file, mode: { kind: 'every', every: 1 } }
            : op === 'merge'
              ? { files: [file, file] }
              : op === 'compress'
                ? { file, preset: 'balanced' }
                : {
                    file,
                    userPassword: 'x',
                    allowPrinting: true,
                    allowCopying: true,
                    allowEditing: true,
                  };
        await expect(runOp(op, args as never, ctx)).rejects.toMatchObject({ code: 'damaged' });
      }
    },
  );

  it('a PNG with truncated image data is rejected quickly', { timeout: 5000 }, async () => {
    const bytes = read('png-truncated-idat.png');
    await expect(
      runOp(
        'imagesToPdf',
        {
          files: [{ name: 't.png', bytes: bytes.buffer as ArrayBuffer, mime: 'image/png' }],
          pageSize: 'fit',
          margin: 0,
        },
        ctx,
      ),
    ).rejects.toMatchObject({ code: 'damaged', message: expect.stringContaining('t.png') });
  });

  it('a GIF frame claiming ~450 million pixels is rejected before decoding', async () => {
    const bytes = read('gif-huge-frame.gif');
    let decoded = false;
    const services = {
      ...nodeServices,
      decodeImage: () => {
        decoded = true;
        return Promise.reject(new Error('decoder must not run'));
      },
    };
    await expect(
      runOp(
        'imagesToPdf',
        {
          files: [{ name: 'h.gif', bytes: bytes.buffer as ArrayBuffer, mime: '' }],
          pageSize: 'a4',
          margin: 36,
        },
        { ...noopCtx, services },
      ),
    ).rejects.toMatchObject({ code: 'too_large', message: expect.stringContaining('h.gif') });
    expect(decoded).toBe(false);
  });
});

describe('declaredPixels reads sizes from headers without decoding', () => {
  const gif = (screenW: number, screenH: number, frame?: [number, number, number, number]) => {
    const b = [0x47, 0x49, 0x46, 0x38, 0x39, 0x61, screenW & 255, screenW >> 8, screenH & 255];
    b.push(screenH >> 8, 0, 0, 0); // packed (no colour table), background, aspect
    if (frame) {
      b.push(0x2c);
      for (const v of frame) b.push(v & 255, v >> 8);
      b.push(0, 2, 1, 0, 0); // packed, LZW size, one 1-byte sub-block, terminator
    }
    b.push(0x3b);
    return new Uint8Array(b);
  };

  it('uses the larger of the GIF screen and each frame extent', () => {
    expect(declaredPixels(gif(10, 10), 'gif')).toBe(100);
    expect(declaredPixels(gif(1, 1, [0, 0, 4306, 40000]), 'gif')).toBe(4306 * 40000);
    expect(declaredPixels(gif(1, 1, [100, 50, 10, 10]), 'gif')).toBe(110 * 60);
  });

  it('reads WebP and BMP headers', () => {
    const webpX = new Uint8Array(30);
    webpX.set(
      [...'RIFF'].map((c) => c.charCodeAt(0)),
      0,
    );
    webpX.set(
      [...'WEBPVP8X'].map((c) => c.charCodeAt(0)),
      8,
    );
    webpX.set([0x0f, 0x27, 0x00, 0x0f, 0x27, 0x00], 24); // 9999+1 by 9999+1
    expect(declaredPixels(webpX, 'webp')).toBe(10000 * 10000);

    const bmp = new Uint8Array(26);
    const view = new DataView(bmp.buffer);
    view.setUint32(14, 40, true);
    view.setInt32(18, 2000, true);
    view.setInt32(22, -3000, true); // negative height means top-down rows
    expect(declaredPixels(bmp, 'bmp')).toBe(2000 * 3000);
  });

  it('returns undefined for headers too short to read', () => {
    expect(declaredPixels(new Uint8Array(5), 'gif')).toBeUndefined();
    expect(declaredPixels(new Uint8Array(5), 'webp')).toBeUndefined();
  });
});

describe('cross-reference stream traps are refused before pdf-lib parses them', () => {
  const file = (name: string) => ({ name: 'x.pdf', bytes: read(name).buffer as ArrayBuffer });

  it('a huge /Size with no /Index (merge and unlock)', { timeout: 5000 }, async () => {
    const simple = new Uint8Array(
      readFileSync(new URL('../fixtures/corpus/simple.pdf', import.meta.url)),
    );
    await expect(
      runOp(
        'merge',
        {
          files: [
            file('xref-huge-size-merge.pdf'),
            { name: 'y.pdf', bytes: simple.buffer as ArrayBuffer },
          ],
        },
        ctx,
      ),
    ).rejects.toMatchObject({ code: 'damaged' });
    await expect(
      runOp('unlock', { file: file('xref-huge-size-unlock.pdf'), password: 'correct horse' }, ctx),
    ).rejects.toMatchObject({ code: 'damaged' });
  });

  it('a negative field width (Fill form inspection)', { timeout: 5000 }, async () => {
    await expect(
      runOp('inspectForm', { file: file('xref-negative-width.pdf') }, ctx),
    ).rejects.toMatchObject({ code: 'damaged' });
  });

  it(
    'an absurd width delimited by NUL, which PDF reads as whitespace',
    { timeout: 5000 },
    async () => {
      await expect(
        runOp('inspectText', { file: file('xref-width-nul-delimiter.pdf'), pages: [0] }, ctx),
      ).rejects.toMatchObject({ code: 'damaged' });
      const nul = (dict: string) =>
        new TextEncoder().encode(`%PDF-1.7\n7 0 obj << ${dict} >> stream\n`);
      for (const dict of [
        '/Type /XRef /W [ 1 2 999999999\x00]',
        '/Type\x00/XRef /W\x00[\x00-1 2 2 ]',
        '/Type /XRef /Size\x00999999999999',
        '/Type /XRef /Index [ 0\x00999999999999 ]',
      ])
        expect(() => preflight(nul(dict)), dict).toThrow(/cross-reference/);
      expect(() =>
        preflight(nul('/Type /XRef /W [ 1\x00 2\x00 2\x00] /Index [ 0\x00 3 ]')),
      ).not.toThrow();
    },
  );

  it('font glyph widths (/W in a CID font) are not mistaken for an xref stream', () => {
    const font = new TextEncoder().encode(
      '%PDF-1.7\n5 0 obj << /Type /Font /Subtype /CIDFontType2 /W [ 1 10 556.5 ] ' +
        '/DW 1000 >> endobj\n6 0 obj << /Size 99999999999 /Widths [ -5 ] >> endobj\n',
    );
    expect(() => preflight(font)).not.toThrow();
    const xref = new TextEncoder().encode(
      '%PDF-1.7\n7 0 obj << /Type /XRef /W [ 1 -1 2 ] /Size 3 >> stream\n',
    );
    expect(() => preflight(xref)).toThrow(/cross-reference/);
  });
});

describe('fuzz-found removal and picture failures stay typed', () => {
  const file = (name: string) => ({ name, bytes: read(name).slice().buffer as ArrayBuffer });
  const firstRemovable = async (name: string) => {
    const out = await runOp('inspectText', { file: file(name) }, ctx);
    const pages = (
      out.data as {
        pages: { index: number; hash: string; runs: { id: number; editable: unknown }[] }[];
      }
    ).pages;
    const page = pages.find((p) => p.runs.some((r) => r.editable === true))!;
    return { page, runs: page.runs.filter((r) => r.editable === true).map((r) => r.id) };
  };

  for (const name of ['remove-content-under-junk-key.pdf', 'remove-content-as-font.pdf']) {
    it(`${name}: removal is refused before saving, not by the verification`, async () => {
      const { page, runs } = await firstRemovable(name);
      const edits = [{ kind: 'removeText', page: page.index, hash: page.hash, runs }];
      // (The junk-key file also names an object it doesn't have, which refuses any removal
      // first, as invalid_input: see content/refs.ts.)
      await expect(
        runOp('edit', { file: file(name), images: [], edits } as never, ctx),
      ).rejects.toMatchObject({
        code: name === 'remove-content-under-junk-key.pdf' ? 'invalid_input' : 'unsupported',
      });
    });
  }

  it('a page with no usable MediaBox is refused (typed) when turned into a picture', async () => {
    const name = 'picture-no-mediabox.pdf';
    const out = await runOp('inspectText', { file: file(name), pages: [0] }, ctx);
    const hash = (out.data as { pages: { hash: string }[] }).pages[0]!.hash;
    const png = readFileSync(new URL('../fixtures/corpus/graphic.png', import.meta.url));
    const box = { x: 0.1, y: 0.1, width: 0.2, height: 0.1 };
    const edits = [{ kind: 'redactPage', page: 0, hash, image: 0, boxes: [box] }];
    await expect(
      runOp('edit', { file: file(name), images: [png.buffer], edits } as never, ctx),
      // Its cross-reference table can't be read either, which refuses any removal first.
    ).rejects.toMatchObject({ code: 'invalid_input' });
  });
});
