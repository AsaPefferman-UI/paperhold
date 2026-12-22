import { PDFDocument, type PDFRef } from 'pdf-lib';
import { PdfToolsError } from '../errors.ts';
import { DEFAULT_LIMITS } from '../limits.ts';
import { copyPagesInto, insertPages, placesByReference, setPages } from '../pages.ts';
import { forFile, loadPdf, savePdf } from '../pdf.ts';
import type { OpContext, OpOutput } from '../protocol.ts';

export interface MergeArgs {
  /** In output order. */
  files: { name: string; bytes: ArrayBuffer }[];
  outputName?: string;
  /**
   * The index of the file the others are added to. It keeps what isn't on its pages: form,
   * bookmarks, attachments, properties. Without one, the pages go into a new document.
   */
  base?: number;
}

export async function merge(args: MergeArgs, ctx: OpContext): Promise<OpOutput> {
  if (args.files.length < 2) {
    throw new PdfToolsError('invalid_input', 'Add at least two PDFs to merge.');
  }
  const { base } = args;
  const main = base === undefined ? undefined : args.files[base];
  if (base !== undefined && !main) throw new PdfToolsError('invalid_input');
  let total = 0;
  const out = main
    ? await forFile(main.name, () => loadPdf(main.bytes))
    : await PDFDocument.create();
  if (main) total = out.getPageCount();
  const before: PDFRef[] = [];
  const after: PDFRef[] = [];
  for (const [i, file] of args.files.entries()) {
    if (file !== main) {
      await forFile(file.name, async () => {
        const src = await loadPdf(file.bytes, { maxPages: DEFAULT_LIMITS.maxPages - total });
        total += src.getPageCount();
        placesByReference(
          src,
          src.getPages().map((p) => p.ref),
        );
        const pages = copyPagesInto(out, src, src.getPageIndices());
        (base !== undefined && i < base ? before : after).push(...pages);
      });
    }
    ctx.progress((i + 1) / (args.files.length + 1));
  }
  if (main) await forFile(main.name, async () => insertPages(out, before, after));
  else setPages(out, after);
  const bytes = await savePdf(out);
  ctx.progress(1);
  return { files: [{ name: args.outputName ?? 'merged.pdf', mime: 'application/pdf', bytes }] };
}
