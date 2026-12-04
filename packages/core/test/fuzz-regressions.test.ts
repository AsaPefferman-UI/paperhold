import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { runOp } from '../src/dispatch.ts';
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
