import { PDFArray, PDFDict, PDFRef, PDFStream, type PDFContext, type PDFObject } from 'pdf-lib';

/**
 * References whose exact object pdf-lib doesn't have, among everything the document reaches.
 *
 * pdf-lib resolves a reference `N G R` only to an object written as `N G obj`. pdf.js follows
 * the cross-reference table: for an object in an object stream it doesn't compare the
 * generation, and it caches objects by number, so once object N has been read, `N 3 R` gives
 * it too. For a plain object read first through a wrong generation it throws ("Inconsistent
 * generation"). So a reference with the wrong generation can be nothing to pdf-lib and a real
 * object to pdf.js (an annotation on the page, a page in the page tree), and redaction would
 * not see what the viewer shows. A reference to a number no object has is nothing to both, but
 * a new object made while saving could take that number and give it a meaning.
 *
 * Nothing is rewritten: the edit op refuses to remove anything from such a file. Which object
 * a number is (pdf-lib keeps the last definition in the file, pdf.js reads the one the table
 * points to) is compared separately by `readersDisagree` in versions.ts.
 */
export interface RefReport {
  /** Reached references whose exact object is missing while another generation exists. */
  wrongGeneration: number;
  /** Reached references to a number no object has. */
  missing: number;
  /** The walk was too large to finish. */
  tooLarge: boolean;
}

const MAX_STEPS = 5_000_000;

/** Walk everything the document reaches from its trailer and count references pdf-lib can't resolve. */
export function checkRefs(ctx: PDFContext): RefReport {
  const numbers = new Set<number>();
  for (const [ref] of ctx.enumerateIndirectObjects()) numbers.add(ref.objectNumber);
  const report: RefReport = { wrongGeneration: 0, missing: 0, tooLarge: false };
  const seen = new Set<string>();
  const stack: PDFObject[] = [];
  const follow = (v: PDFObject | undefined) => {
    if (v instanceof PDFRef) {
      const key = String(v);
      if (seen.has(key)) return;
      seen.add(key);
      const target = ctx.lookup(v);
      if (target !== undefined) stack.push(target);
      else if (numbers.has(v.objectNumber)) report.wrongGeneration++;
      else report.missing++;
    } else if (v instanceof PDFDict || v instanceof PDFArray || v instanceof PDFStream) {
      stack.push(v);
    }
  };
  const trailer = ctx.trailerInfo;
  for (const key of ['Root', 'Info', 'Encrypt'] as const) follow(trailer[key]);
  let steps = 0;
  while (stack.length > 0) {
    if (++steps > MAX_STEPS) {
      report.tooLarge = true;
      break;
    }
    const o = stack.pop()!;
    const dict = o instanceof PDFStream ? o.dict : o instanceof PDFDict ? o : null;
    if (dict) for (const [, v] of dict.entries()) follow(v);
    else if (o instanceof PDFArray) for (let i = 0; i < o.size(); i++) follow(o.get(i));
  }
  return report;
}

/** Whether any reference could be read differently, or is unresolved. */
export const refsUnsafe = (r: RefReport): boolean =>
  r.wrongGeneration > 0 || r.missing > 0 || r.tooLarge;

/** Whether `ref` names nothing exactly while another object has its number. */
export function wrongGeneration(ctx: PDFContext, ref: PDFRef): boolean {
  if (ctx.lookup(ref) !== undefined) return false;
  for (const [r] of ctx.enumerateIndirectObjects()) {
    if (r.objectNumber === ref.objectNumber) return true;
  }
  return false;
}
