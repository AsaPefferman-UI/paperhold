import { PDFArray, PDFDict, PDFRef, PDFStream, type PDFContext, type PDFObject } from 'pdf-lib';

/**
 * How a file names its own parts, as one reader resolves it compared with another.
 *
 * pdf-lib resolves a reference `N G R` only to an object written as `N G obj`. pdf.js resolves
 * by object number: it doesn't compare the generation of an object kept in an object stream,
 * and it caches by number, so once object N is read, `N 3 R` and `N 0 R` both give it. A
 * reference with the wrong generation is therefore nothing to pdf-lib and a real object to
 * pdf.js (an annotation on the page, a page in the page tree), and redaction would never see
 * what the reader shows.
 */
export interface RefReport {
  /** References rewritten to the one object with their number. */
  rewritten: number;
  /**
   * One number names two different objects that the document reaches (or a reference with the
   * wrong generation could mean either), or the walk was too large to finish: the readers can
   * disagree and nothing here can say which object a reader will show.
   */
  clash: boolean;
}

const MAX_STEPS = 5_000_000;

/**
 * Walk everything the document reaches from its trailer and rewrite each reference whose exact
 * object doesn't exist, but whose number belongs to exactly one object, to that object, as
 * pdf.js reads it. After this pdf-lib sees what pdf.js shows, and the saved file names each
 * part one way. A reference to a number no object has is left alone: it is nothing to either
 * reader. With `write` false nothing changes, and the report says what would.
 */
export function canonicalizeRefs(ctx: PDFContext, write = true): RefReport {
  const gens = new Map<number, number[]>();
  for (const [ref] of ctx.enumerateIndirectObjects()) {
    const list = gens.get(ref.objectNumber);
    if (list) list.push(ref.generationNumber);
    else gens.set(ref.objectNumber, [ref.generationNumber]);
  }
  const reached = new Map<number, Set<number>>();
  let rewritten = 0;
  let clash = false;

  const resolve = (r: PDFRef): PDFRef => {
    const g = gens.get(r.objectNumber);
    if (!g) return r;
    if (g.includes(r.generationNumber)) {
      if (g.length > 1) {
        const set = reached.get(r.objectNumber) ?? new Set<number>();
        set.add(r.generationNumber);
        reached.set(r.objectNumber, set);
      }
      return r;
    }
    if (g.length === 1) return PDFRef.of(r.objectNumber, g[0]!);
    clash = true;
    return r;
  };

  const seen = new Set<string>();
  const stack: PDFObject[] = [];
  const follow = (v: PDFObject | undefined) => {
    if (v instanceof PDFRef) {
      const key = String(v);
      if (seen.has(key)) return;
      seen.add(key);
      const target = ctx.lookup(v);
      if (target !== undefined) stack.push(target);
    } else if (v instanceof PDFDict || v instanceof PDFArray || v instanceof PDFStream) {
      stack.push(v);
    }
  };
  const fix = (v: PDFObject | undefined, set: (c: PDFRef) => void): PDFObject | undefined => {
    if (!(v instanceof PDFRef)) return v;
    const c = resolve(v);
    if (c === v) return v;
    rewritten++;
    if (write) set(c);
    return c;
  };

  const trailer = ctx.trailerInfo;
  for (const key of ['Root', 'Info', 'Encrypt'] as const) {
    follow(fix(trailer[key], (c) => (trailer[key] = c)));
  }

  let steps = 0;
  while (stack.length > 0) {
    if (++steps > MAX_STEPS) {
      clash = true;
      break;
    }
    const o = stack.pop()!;
    const dict = o instanceof PDFStream ? o.dict : o instanceof PDFDict ? o : null;
    if (dict) {
      for (const [k, v] of dict.entries()) follow(fix(v, (c) => dict.set(k, c)));
    } else if (o instanceof PDFArray) {
      for (let i = 0; i < o.size(); i++) follow(fix(o.get(i), (c) => o.set(i, c)));
    }
  }
  for (const set of reached.values()) if (set.size > 1) clash = true;
  return { rewritten, clash };
}

/** Whether `ref` names nothing exactly while another object has its number. */
export function wrongGeneration(ctx: PDFContext, ref: PDFRef): boolean {
  if (ctx.lookup(ref) !== undefined) return false;
  for (const [r] of ctx.enumerateIndirectObjects()) {
    if (r.objectNumber === ref.objectNumber) return true;
  }
  return false;
}
