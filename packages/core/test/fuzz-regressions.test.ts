import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { runOp } from '../src/dispatch.ts';
import { declaredPixels } from '../src/images.ts';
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
