// runOp for tests: an edit gets the page list the editor sends (EditArgs.pages, required for
// removals since 1.6.1), read with pdf.js as the editor does. When pdf.js can't open the file,
// pdf-lib's own list is sent, so the op reaches the check the test is about. Tests of reader
// disagreement pass pdf.js's list themselves; tests of a missing list use dispatch's runOp.
import { PDFDocument } from 'pdf-lib';
import { runOp as dispatch } from '../src/dispatch.ts';
import type { EditArgs } from '../src/ops/edit.ts';
import type { OpArgs, OpContext, OpName, OpOutput } from '../src/protocol.ts';
import { openWithPdfjs } from './helpers.ts';

/** pdf.js's page list of `bytes`, or pdf-lib's when pdf.js can't read it, or none. */
export async function pagesOf(bytes: Uint8Array): Promise<EditArgs['pages']> {
  const task = openWithPdfjs(bytes);
  try {
    const doc = await task.promise;
    const refs: [number, number, number][] = [];
    for (let i = 0; i < doc.numPages; i++) {
      const r = (await doc.getPage(i + 1)).ref;
      if (!r) throw new Error('no ref');
      refs.push([i, r.num, r.gen]);
    }
    return { count: refs.length, refs };
  } catch {
    try {
      const doc = await PDFDocument.load(bytes, { updateMetadata: false, ignoreEncryption: true });
      const refs = doc
        .getPages()
        .map((p, i) => [i, p.ref.objectNumber, p.ref.generationNumber] as [number, number, number]);
      return { count: refs.length, refs };
    } catch {
      return undefined;
    }
  } finally {
    await task.destroy();
  }
}

export async function runOp<K extends OpName>(
  op: K,
  args: OpArgs[K],
  ctx: OpContext,
): Promise<OpOutput> {
  const a = args as Partial<EditArgs>;
  if (op === 'edit' && a.pages === undefined && a.file?.bytes) {
    const pages = await pagesOf(new Uint8Array(a.file.bytes));
    if (pages) return dispatch(op, { ...a, pages } as OpArgs[K], ctx);
  }
  return dispatch(op, args, ctx);
}
