// Since 1.6.1 every removing edit carries the viewer's page list (EditArgs.pages), complete:
// count, and every page 0..count-1 once, each the object core reads (checkPages).
import { PDFDict, PDFDocument, PDFName, StandardFonts } from 'pdf-lib';
import { describe, expect, it } from 'vitest';
import { runOp } from '../src/dispatch.ts';
import type { EditArgs, EditItem } from '../src/ops/edit.ts';
import type { InspectTextResult } from '../src/ops/inspect-text.ts';
import { noopCtx } from './helpers.ts';
import { pagesOf } from './run-op.ts';

const enc = new TextEncoder();
const buf = (b: Uint8Array) => b.slice().buffer as ArrayBuffer;

async function twoPages() {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  for (const s of ['SECRET one', 'Page two']) {
    const page = doc.addPage([612, 792]);
    page.node.set(
      PDFName.of('Contents'),
      doc.context.register(doc.context.stream(enc.encode(`BT /F1 14 Tf 72 700 Td (${s}) Tj ET`))),
    );
    page.node.set(PDFName.of('Resources'), doc.context.obj({ Font: { F1: font.ref } }) as PDFDict);
  }
  return doc.save();
}

async function removal(bytes: Uint8Array, pages: EditArgs['pages'] | 'omit', kind = 'removeText') {
  const file = { name: 'in.pdf', bytes: buf(bytes) };
  const info = ((await runOp('inspectText', { file }, noopCtx)).data as InspectTextResult).pages;
  const p = info[0]!;
  const edit: EditItem =
    kind === 'removeText'
      ? { kind: 'removeText', page: 0, hash: p.hash, runs: [p.runs[0]!.id] }
      : {
          kind: 'text',
          page: 0,
          x: 0.1,
          y: 0.5,
          text: 'Added',
          font: 'sans',
          bold: false,
          italic: false,
          size: 12,
          color: '#000000',
        };
  const args = { file, images: [], edits: [edit], ...(pages === 'omit' ? {} : { pages }) };
  return runOp('edit', args as never, noopCtx);
}

describe('the page list a removal needs', () => {
  it('a removal without it is refused; adding text without it is not', async () => {
    const bytes = await twoPages();
    await expect(removal(bytes, 'omit')).rejects.toThrow(/list of pages/);
    await expect(removal(bytes, 'omit', 'text')).resolves.toBeDefined();
  });

  it('the full list passes', async () => {
    const bytes = await twoPages();
    await expect(removal(bytes, await pagesOf(bytes))).resolves.toBeDefined();
  });

  it('a partial, duplicated, reordered or miscounted list is refused', async () => {
    const bytes = await twoPages();
    const full = (await pagesOf(bytes))!;
    const [a, b] = full.refs;
    for (const pages of [
      { count: 2, refs: [a!] },
      { count: 2, refs: [a!, a!] },
      {
        count: 2,
        refs: [
          [0, b![1], b![2]],
          [1, a![1], a![2]],
        ],
      },
      { count: 3, refs: [a!, b!, [2, a![1], a![2]]] },
      { count: 1, refs: [a!] },
      { count: 2, refs: [a!, [5, b![1], b![2]]] },
    ] as EditArgs['pages'][]) {
      await expect(removal(bytes, pages), JSON.stringify(pages)).rejects.toThrow(
        /pages can be read in more than one way/,
      );
    }
  });
});
