import { PDFArray, PDFDict, PDFRef, PDFStream, type PDFContext, type PDFObject } from 'pdf-lib';

/**
 * How a file names its own parts, as one reader resolves it compared with another.
 *
 * pdf-lib resolves a reference `N G R` only to an object written as `N G obj`. pdf.js follows
 * the cross-reference table: for an object in an object stream it doesn't compare the
 * generation, and it caches objects by number, so once object N has been read, `N 3 R` gives
 * it too. For a plain object read first through a wrong generation it throws ("Inconsistent
 * generation"). So a reference with the wrong generation can be nothing to pdf-lib and a real
 * object to pdf.js (an annotation on the page, a page in the page tree), and redaction would
 * not see what the viewer shows. Rewriting every such reference makes core see at least what
 * pdf.js may show.
 *
 * This only covers references. Which object a number is (pdf-lib keeps the last definition in
 * the file, pdf.js reads the one the table points to) is compared by `readersDisagree` in
 * versions.ts, which the edit op runs first.
 */
export interface RefReport {
  /** References rewritten to the one object with their number. */
  rewritten: number;
  /**
   * Two generations of one number are both reached, or a reference with the wrong generation
   * could mean either, or the walk was too large to finish. (A number defined twice at all is
   * refused by `readersDisagree`, reached or not.)
   */
  clash: boolean;
}

const MAX_STEPS = 5_000_000;

/**
 * Walk everything the document reaches from its trailer and rewrite each reference whose exact
 * object doesn't exist, but whose number belongs to exactly one object, to that object. After
 * this core follows every reference pdf.js might resolve by number, and the saved file names
 * each part one way. It does not make the two readers agree on which object a number is; see
 * `readersDisagree`. A reference to a number no object has is left alone: it is nothing to
 * either reader. With `write` false nothing changes, and the report says what would.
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

  let highest = 0;
  const resolve = (r: PDFRef): PDFRef => {
    highest = Math.max(highest, r.objectNumber);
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
  // A reference to a number no object has is nothing; an object made later (an object stream
  // when saving, a new content stream) must not take that number and give it a meaning.
  // (A number far above the rest can't be reached by the few objects an edit makes.)
  if (write && highest > ctx.largestObjectNumber && highest - ctx.largestObjectNumber < 1_000_000) {
    ctx.largestObjectNumber = highest;
  }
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
