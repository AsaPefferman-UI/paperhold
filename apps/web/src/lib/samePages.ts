import type { PDFDocumentProxy } from 'pdfjs-dist';
import { readAhead } from './existingText.ts';

/**
 * Names pdf.js gives what it loads (fonts, images, masks, patterns, inline images) and object
 * references: they depend on what was loaded before, so the same page drawn in two files names
 * them differently. Each is replaced by its order of first use on the page.
 */
const ID =
  /^(?:g_d\d+_)?(?:type3_)?(?:img|mask|pattern)_p\d+_\d+$|^g_d\d+_[fs]\d+$|^inline_img_\d+$|^\d+R\d*$/;

/** A page as pdf.js draws it (its operator list, annotations' appearances included), as text. */
export async function drawing(doc: PDFDocumentProxy, pageNumber: number): Promise<string> {
  const page = await doc.getPage(pageNumber);
  try {
    const { fnArray, argsArray } = await page.getOperatorList();
    const ids = new Map<string, string>();
    const replacer = (_key: string, v: unknown): unknown => {
      if (typeof v === 'string' && ID.test(v)) {
        let id = ids.get(v);
        if (id === undefined) ids.set(v, (id = `#${ids.size}`));
        return id;
      }
      if (ArrayBuffer.isView(v) && !(v instanceof DataView)) {
        return Array.from(v as unknown as ArrayLike<number>);
      }
      return v;
    };
    const ops: string[] = [];
    for (let i = 0; i < fnArray.length; i++) {
      ops.push(`${fnArray[i]}${JSON.stringify(argsArray[i] ?? null, replacer)}`);
    }
    return ops.join('\n');
  } finally {
    page.cleanup();
  }
}

/**
 * The pages (0-based, of `pages`) that pdf.js draws differently in `b` than in `a`. Each page is
 * read once in each file, several at a time (each read is many round trips to pdf.js's worker).
 */
export async function changedPages(
  a: PDFDocumentProxy,
  b: PDFDocumentProxy,
  pages: number[],
  options: { signal?: AbortSignal; onProgress?: (f: number) => void } = {},
): Promise<number[]> {
  const changed: number[] = [];
  const both = async (p: number) => {
    options.signal?.throwIfAborted();
    if (p >= a.numPages || p >= b.numPages) return false;
    const [x, y] = await Promise.all([drawing(a, p + 1), drawing(b, p + 1)]);
    return x === y;
  };
  let done = 0;
  for await (const [p, same] of readAhead(pages, both)) {
    if (!same) changed.push(p);
    options.onProgress?.(++done / pages.length);
  }
  return changed;
}
