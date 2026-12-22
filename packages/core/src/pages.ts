// Changing which pages a document has, without losing what isn't on a page: form fields,
// bookmarks, attachments, tags, layers, page labels and properties. pdf-lib's `copyPages` into a
// new document keeps the pages only.
//
// Two things follow from working on the document itself:
// - A page taken out must really be gone. Bookmarks, links, form fields and tags point at pages,
//   and one such reference is enough to keep a whole page in the file. `keepOnly` cuts them all.
// - `copyPages` has the same trap the other way round: it follows a link on a copied page and
//   brings the page it points to along, unseen. `pageCopier` copies only what was asked for,
//   and links between copied pages lead to the copies.
import {
  PDFArray,
  type PDFContext,
  PDFDict,
  type PDFDocument,
  PDFHexString,
  PDFName,
  PDFNull,
  PDFNumber,
  type PDFObject,
  PDFObjectCopier,
  type PDFPage,
  PDFPageLeaf,
  PDFPageTree,
  PDFRawStream,
  PDFRef,
  PDFStream,
  PDFString,
} from 'pdf-lib';
import { decodeChecked, decodeStream, MAX_CONTENT_BYTES } from './content/page.ts';
import { sweepUnreachable } from './content/remove.ts';
import { PdfToolsError } from './errors.ts';
import { stampMetadata } from './pdf.ts';

const N = (name: string) => PDFName.of(name);
const INHERITED = ['Resources', 'MediaBox', 'CropBox', 'Rotate'];
/** Field trees nest a few levels; anything near this is damaged or hostile. */
const MAX_DEPTH = 100;
const MAX_STEPS = 5_000_000;
const tooComplex = () =>
  new PdfToolsError('too_large', 'This PDF is too complex to change its pages safely.');

const dictAt = (d: PDFDict, key: string): PDFDict | null => {
  const v = d.context.lookup(d.get(N(key)));
  return v instanceof PDFDict ? v : null;
};
const arrayAt = (d: PDFDict, key: string): PDFArray | null => {
  const v = d.context.lookup(d.get(N(key)));
  return v instanceof PDFArray ? v : null;
};

/** The annotations of a page: references, and the dictionaries they (or direct entries) are. */
function annotsOf(leaf: PDFDict): { ref: PDFRef | null; dict: PDFDict }[] {
  const out: { ref: PDFRef | null; dict: PDFDict }[] = [];
  for (const a of arrayAt(leaf, 'Annots')?.asArray() ?? []) {
    const dict = leaf.context.lookup(a);
    if (!(dict instanceof PDFDict) || dict instanceof PDFPageLeaf || dict instanceof PDFPageTree)
      continue;
    out.push({ ref: a instanceof PDFRef ? a : null, dict });
  }
  return out;
}

/** Give the page its own copy of what it inherits, so it can move to another tree node. */
function ownInherited(leaf: PDFPageLeaf): void {
  for (const key of INHERITED) {
    const v = leaf.getInheritableAttribute(N(key));
    if (!leaf.get(N(key)) && v) leaf.set(N(key), v);
  }
}

/** Make `pages` the document's pages, in order, in one flat tree. Each must be listed once. */
function setPages(doc: PDFDocument, pages: readonly PDFRef[]): void {
  const ctx = doc.context;
  const leaves = pages.map((ref) => {
    const leaf = ctx.lookup(ref);
    if (!(leaf instanceof PDFPageLeaf)) throw new PdfToolsError('damaged');
    ownInherited(leaf);
    return leaf;
  });
  const root = PDFPageTree.withContext(ctx);
  const kids = PDFArray.withContext(ctx);
  for (const ref of pages) kids.push(ref);
  root.set(N('Kids'), kids);
  root.set(N('Count'), PDFNumber.of(pages.length));
  const old = doc.catalog.get(N('Pages'));
  const ref = old instanceof PDFRef ? old : ctx.nextRef();
  ctx.assign(ref, root);
  doc.catalog.set(N('Pages'), ref);
  for (const leaf of leaves) leaf.setParent(ref);
}

// ---------------------------------------------------------------------------------------------
// What goes when a page goes

/**
 * What goes with the pages: references, and dictionaries written in place. pdf-lib keeps one
 * PDFRef per number and generation, so references can be compared as they are.
 */
type Dead = Set<PDFObject>;

/** What `deadWithout` needs to know of a document, whichever pages stay. Read once. */
interface Survey {
  /** Every page, also ones the page tree doesn't list. */
  leaves: { ref: PDFRef; leaf: PDFPageLeaf }[];
  /** Annotations by the page they say they are on (/P), listed there or not. */
  claimed: Map<PDFObject, PDFRef[]>;
  /** The boxes of each field that name it as their parent, listed there or not. */
  boxes: Map<PDFObject, PDFRef[]>;
  /** The document's tags. */
  tags: PDFRef[];
}

function survey(doc: PDFDocument): Survey {
  const ctx = doc.context;
  const out: Survey = { leaves: [], claimed: new Map(), boxes: new Map(), tags: [] };
  const add = (map: Map<PDFObject, PDFRef[]>, key: PDFObject, ref: PDFRef) => {
    const list = map.get(key);
    if (list) list.push(ref);
    else map.set(key, [ref]);
  };
  const tags = new Set<PDFRef>();
  for (const [ref, obj] of ctx.enumerateIndirectObjects()) {
    if (obj instanceof PDFPageLeaf) out.leaves.push({ ref, leaf: obj });
    else if (obj instanceof PDFDict && !(obj instanceof PDFPageTree)) {
      const type = ctx.lookup(obj.get(N('Type')));
      if (type === N('StructElem') || type === N('StructTreeRoot')) {
        tags.add(ref);
        continue;
      }
      if (!obj.has(N('Subtype'))) continue;
      const page = obj.get(N('P'));
      if (page instanceof PDFRef) add(out.claimed, page, ref);
      const field = obj.get(N('Parent'));
      if (field instanceof PDFRef && ctx.lookup(obj.get(N('Subtype'))) === N('Widget'))
        add(out.boxes, field, ref);
    }
  }
  // /Type may be left out of an element, so the tree is walked too.
  const stack: PDFObject[] = [];
  const root = doc.catalog.get(N('StructTreeRoot'));
  if (root) stack.push(root);
  const seen = new Set<PDFObject>();
  while (stack.length > 0) {
    const v = stack.pop()!;
    const o = ctx.lookup(v);
    if (o === undefined || seen.has(o)) continue;
    seen.add(o);
    if (o instanceof PDFArray) stack.push(...o.asArray());
    // An entry that names an annotation or a graphic is not an element itself, but only tags
    // use it.
    else if (o instanceof PDFDict && !(o instanceof PDFPageLeaf)) {
      if (v instanceof PDFRef) tags.add(v);
      const kids = o.get(N('K'));
      if (kids) stack.push(kids);
    }
  }
  out.tags = [...tags];
  return out;
}

/**
 * Everything that belongs only to pages not in `live`: those pages, their annotations, and the
 * form fields shown nowhere else, with their values. A field that shows on no page at all stays:
 * it isn't any page's.
 */
function deadWithout(doc: PDFDocument, s: Survey, live: ReadonlySet<PDFRef>): Dead {
  const ctx = doc.context;
  const dead: Dead = new Set();
  const kept = new Set<PDFObject>();
  const roots: PDFObject[] = [...(formOf(doc)?.fields?.asArray() ?? [])];
  const others: { ref: PDFRef; leaf: PDFPageLeaf }[] = [];
  for (const page of s.leaves) {
    const stays = live.has(page.ref);
    if (!stays) {
      dead.add(page.ref);
      others.push(page);
    }
    for (const { ref, dict } of annotsOf(page.leaf)) {
      if (stays) {
        kept.add(ref ?? dict);
        const popup = dict.get(N('Popup'));
        if (popup instanceof PDFRef) kept.add(popup);
      }
      // A field the form doesn't list is still reached through its box.
      const top = topField(dict);
      if (top) roots.push(top);
    }
  }
  for (const { ref: page, leaf } of others) {
    const mine = annotsOf(leaf).flatMap(({ ref, dict }) => [ref ?? dict, dict.get(N('Popup'))]);
    for (const a of [...mine, ...(s.claimed.get(page) ?? [])])
      if (a && (a instanceof PDFRef || a instanceof PDFDict) && !kept.has(a)) dead.add(a);
  }
  const seen = new Set<PDFObject>();
  /** Whether a field, or one of its boxes, goes. Adds what goes to `dead`. */
  const goes = (v: PDFObject, depth: number): boolean => {
    if (depth > MAX_DEPTH) throw tooComplex();
    if (seen.has(v)) return dead.has(v);
    seen.add(v);
    const d = ctx.lookup(v);
    if (!(d instanceof PDFDict)) return false;
    const kids = new Set([
      ...(arrayAt(d, 'Kids')?.asArray() ?? []),
      ...(v instanceof PDFRef ? (s.boxes.get(v) ?? []) : []),
    ]);
    const real = [...kids].filter((k) => ctx.lookup(k) instanceof PDFDict);
    const page = d.get(N('P'));
    const gone =
      real.length > 0
        ? // No short circuit: every child is looked at, so each one that goes is recorded.
          real.map((k) => goes(k, depth + 1)).every(Boolean)
        : dead.has(v) || (page instanceof PDFRef && dead.has(page) && !kept.has(v));
    if (gone) dead.add(v);
    else dead.delete(v);
    return gone;
  };
  for (const r of roots) goes(r, 0);
  return dead;
}

function formOf(doc: PDFDocument): { dict: PDFDict; fields: PDFArray | null } | null {
  const dict = dictAt(doc.catalog, 'AcroForm');
  return dict && { dict, fields: arrayAt(dict, 'Fields') };
}

/** The reference of the topmost field above a widget, or null when it has no parent. */
function topField(widget: PDFDict): PDFRef | null {
  let top: PDFRef | null = null;
  let at: PDFDict = widget;
  for (let i = 0; i <= MAX_DEPTH; i++) {
    const up = at.get(N('Parent'));
    const next = widget.context.lookup(up);
    if (!(up instanceof PDFRef) || !(next instanceof PDFDict)) return top;
    if (next instanceof PDFPageLeaf || next instanceof PDFPageTree) return top;
    top = up;
    at = next;
  }
  throw tooComplex();
}

/** Take `gone` entries (and nulls) out of a list, in place. */
function filterList(list: PDFArray | null, gone: ReadonlySet<PDFObject>): void {
  if (!list) return;
  for (let i = list.size() - 1; i >= 0; i--) {
    const v = list.get(i);
    if (v === PDFNull || gone.has(v)) list.remove(i);
  }
}

/** A destination's name as a map key, the same for a name and either kind of string. */
function nameKey(v: PDFObject | undefined): string | null {
  if (v instanceof PDFName) return v.decodeText();
  if (v instanceof PDFString || v instanceof PDFHexString)
    return String.fromCharCode(...v.asBytes().subarray(0, 4096));
  return null;
}

/** Entries the document may keep when a page is taken out. Others can hold copies of pages. */
const CATALOG_KEPT = new Set(
  [
    'Type Version Extensions Pages PageLabels Names Dests ViewerPreferences PageLayout PageMode',
    'Outlines OpenAction AA URI AcroForm Metadata Lang OutputIntents OCProperties AF Collection',
  ]
    .join(' ')
    .split(' '),
);
const NAMES_KEPT = new Set(['Dests', 'EmbeddedFiles', 'JavaScript']);

/**
 * Cut everything outside the pages in `live` that points at, or belongs to, any other page.
 * Called once the new page tree is set. The document's tags go as a whole: an element can repeat
 * the words of a page (alternative text) without saying which page they are from.
 */
function keepOnly(doc: PDFDocument, live: ReadonlySet<PDFRef>, dead: Dead): void {
  const ctx = doc.context;
  const catalog = doc.catalog;
  for (const key of catalog.keys()) if (!CATALOG_KEPT.has(key.decodeText())) catalog.delete(key);
  const names = dictAt(catalog, 'Names');
  for (const key of names?.keys() ?? []) if (!NAMES_KEPT.has(key.decodeText())) names!.delete(key);
  if (hasPicture(catalog)) catalog.delete(N('Metadata'));

  // Destinations by name. One that led to a page taken out goes, and so does its name, which is
  // often a heading.
  const deadNames = new Set<string>();
  const deadPlace = (v: PDFObject | undefined): boolean => {
    let d = ctx.lookup(v);
    if (d instanceof PDFDict) d = ctx.lookup(d.get(N('D')));
    if (d instanceof PDFArray) {
      const page = d.size() > 0 ? d.get(0) : undefined;
      return page instanceof PDFRef ? !live.has(page) : true;
    }
    const key = nameKey(d);
    return key !== null && deadNames.has(key);
  };
  const oldDests = dictAt(catalog, 'Dests');
  for (const [key, v] of oldDests?.entries() ?? []) {
    if (!deadPlace(v)) continue;
    deadNames.add(key.decodeText());
    oldDests!.delete(key);
  }
  if (names) pruneNameTree(names, 'Dests', deadPlace, deadNames);

  /** Whether an action, with those after it, goes to pages taken out and to no other. */
  const leadsOnly = (first: PDFObject | undefined): boolean => {
    const stack = [first];
    const seen = new Set<PDFObject>();
    let gone = false;
    while (stack.length > 0) {
      const a = ctx.lookup(stack.pop());
      if (!a || seen.has(a)) continue;
      seen.add(a);
      if (a instanceof PDFArray) stack.push(...a.asArray());
      if (!(a instanceof PDFDict)) continue;
      if (ctx.lookup(a.get(N('S'))) === N('GoTo')) {
        if (!deadPlace(a.get(N('D')))) return false;
        gone = true;
      }
      stack.push(a.get(N('Next')));
    }
    return gone;
  };
  /** Drop a destination or go-to action that leads to a page taken out. True if it did. */
  const cutPlace = (d: PDFDict, action: string): boolean => {
    let cut = false;
    if (d.has(N('Dest')) && deadPlace(d.get(N('Dest')))) {
      d.delete(N('Dest'));
      cut = true;
    }
    const a = ctx.lookup(d.get(N(action)));
    if (a instanceof PDFArray ? deadPlace(a) : leadsOnly(a)) {
      d.delete(N(action));
      cut = true;
    }
    return cut;
  };
  cutPlace(catalog, 'OpenAction');
  const outline = dictAt(catalog, 'Outlines');
  if (outline) {
    if (pruneOutline(outline, (d) => cutPlace(d, 'A')) === 0) {
      catalog.delete(N('Outlines'));
      if (ctx.lookup(catalog.get(N('PageMode'))) === N('UseOutlines'))
        catalog.delete(N('PageMode'));
    }
  }

  const form = formOf(doc);
  if (form) {
    // XFA is a second copy of the whole form, values included. Readers use one or the other.
    form.dict.delete(N('XFA'));
    filterList(arrayAt(form.dict, 'CO'), dead);
    filterList(form.fields, dead);
  }
  for (const [ref, obj] of ctx.enumerateIndirectObjects()) {
    if (!(obj instanceof PDFDict) || dead.has(ref)) continue;
    if (obj instanceof PDFPageLeaf) {
      if (live.has(ref)) for (const { dict } of annotsOf(obj)) cutPlace(dict, 'A');
    } else if (!(obj instanceof PDFPageTree)) filterList(arrayAt(obj, 'Kids'), dead);
  }
  cutRemaining(doc, live, dead, deadPlace);
}

/** Whether the document's XMP holds a picture (a thumbnail of a page), or can't be read. */
function hasPicture(catalog: PDFDict): boolean {
  const m = catalog.context.lookup(catalog.get(N('Metadata')));
  if (!(m instanceof PDFStream)) return false;
  const bytes = decodeStream(catalog.context, m, MAX_CONTENT_BYTES);
  if (typeof bytes === 'string') return true;
  // UTF-16 packets are read by dropping their NULs.
  const text = new TextDecoder('latin1').decode(bytes).replaceAll('\0', '');
  return /thumbnail|xmpGImg|<\w+:image\b/i.test(text);
}

/** Drop entries from a name tree, keeping it well formed (no empty nodes, true /Limits). */
function pruneNameTree(
  owner: PDFDict,
  key: string,
  drop: (v: PDFObject | undefined) => boolean,
  dropped: Set<string>,
): void {
  const ctx = owner.context;
  const seen = new Set<PDFDict>();
  /** The first and last name left under a node, or null when nothing is. */
  const visit = (v: PDFObject | undefined, depth: number): [PDFObject, PDFObject] | null => {
    if (depth > MAX_DEPTH) throw tooComplex();
    const node = ctx.lookup(v);
    if (!(node instanceof PDFDict) || seen.has(node)) return null;
    seen.add(node);
    let first: PDFObject | null = null;
    let last: PDFObject | null = null;
    const kids = arrayAt(node, 'Kids');
    if (kids) {
      const left: PDFObject[] = [];
      for (const kid of kids.asArray()) {
        const range = visit(kid, depth + 1);
        if (!range) continue;
        left.push(kid);
        first ??= range[0];
        last = range[1];
      }
      node.set(N('Kids'), listOf(ctx, left));
    }
    const pairs = arrayAt(node, 'Names');
    if (pairs) {
      const left: PDFObject[] = [];
      for (let i = 0; i + 1 < pairs.size(); i += 2) {
        const name = ctx.lookup(pairs.get(i));
        if (drop(pairs.get(i + 1))) {
          const k = nameKey(name);
          if (k !== null) dropped.add(k);
          continue;
        }
        left.push(pairs.get(i), pairs.get(i + 1));
        first ??= pairs.get(i);
        last = pairs.get(i);
      }
      node.set(N('Names'), listOf(ctx, left));
    }
    if (!first || !last) return null;
    if (node.has(N('Limits'))) node.set(N('Limits'), listOf(ctx, [first, last]));
    return [first, last];
  };
  if (owner.has(N(key)) && !visit(owner.get(N(key)), 0)) owner.delete(N(key));
}

function listOf(ctx: PDFContext, values: PDFObject[]): PDFArray {
  const a = PDFArray.withContext(ctx);
  for (const v of values) a.push(v);
  return a;
}

/**
 * Take out the bookmarks `cut` says led to a page that is gone. One with other bookmarks left
 * under it stays, as their heading, leading nowhere; a heading goes with the last one under it.
 * Returns how many are left at the top.
 */
function pruneOutline(root: PDFDict, cut: (item: PDFDict) => boolean): number {
  const ctx = root.context;
  const seen = new Set<string>();
  /** Returns [items left, items showing when `parent` is open]. */
  const visit = (parent: PDFDict, depth: number): [number, number] => {
    if (depth > MAX_DEPTH) throw tooComplex();
    const left: { ref: PDFRef; dict: PDFDict }[] = [];
    let showing = 0;
    let at = parent.get(N('First'));
    while (at instanceof PDFRef && !seen.has(String(at))) {
      seen.add(String(at));
      const item = ctx.lookup(at);
      if (!(item instanceof PDFDict)) break;
      const next = item.get(N('Next'));
      item.delete(N('SE')); // its tag
      const heading = item.has(N('First')) && !item.has(N('Dest')) && !item.has(N('A'));
      const [under, underShowing] = visit(item, depth + 1);
      const gone = cut(item) || heading;
      if (!gone || under > 0) {
        left.push({ ref: at, dict: item });
        const count = ctx.lookup(item.get(N('Count')));
        const open = count instanceof PDFNumber && count.asNumber() > 0;
        if (under > 0) item.set(N('Count'), PDFNumber.of(open ? underShowing : -underShowing));
        else item.delete(N('Count'));
        showing += 1 + (open ? underShowing : 0);
      }
      at = next;
    }
    const link = (d: PDFDict, key: string, to: { ref: PDFRef } | undefined) =>
      to ? d.set(N(key), to.ref) : d.delete(N(key));
    link(parent, 'First', left[0]);
    link(parent, 'Last', left.at(-1));
    left.forEach((item, i) => {
      link(item.dict, 'Prev', left[i - 1]);
      link(item.dict, 'Next', left[i + 1]);
    });
    return [left.length, showing];
  };
  const [left, showing] = visit(root, 0);
  if (root.has(N('Count'))) root.set(N('Count'), PDFNumber.of(showing));
  return left;
}

/**
 * The last word: walk all the document still reaches and cut any reference left to something
 * that goes, whatever it is in (an action that hides a field, a script's list, a structure
 * element). In a list a null takes its place, so the entries after it don't move.
 */
function cutRemaining(
  doc: PDFDocument,
  live: ReadonlySet<PDFRef>,
  dead: Dead,
  deadPlace: (v: PDFObject | undefined) => boolean,
): void {
  const ctx = doc.context;
  const root = ctx.lookup(doc.catalog.get(N('Pages')));
  const cut = (v: PDFObject): boolean => {
    if (dead.has(v)) return true;
    const o = ctx.lookup(v);
    if (o instanceof PDFPageLeaf) return !(v instanceof PDFRef && live.has(v));
    return o instanceof PDFPageTree && o !== root;
  };
  const seen = new Set<PDFObject>();
  const stack: PDFObject[] = [];
  const go = (v: PDFObject) => {
    const o = ctx.lookup(v);
    if (!(o instanceof PDFDict || o instanceof PDFArray || o instanceof PDFStream)) return;
    if (seen.has(o)) return;
    seen.add(o);
    stack.push(o);
  };
  const { Root, Info } = ctx.trailerInfo;
  for (const v of [Root, Info]) if (v) go(v);
  while (stack.length > 0) {
    if (seen.size > MAX_STEPS) throw tooComplex();
    const o = stack.pop()!;
    if (o instanceof PDFArray) {
      for (let i = 0; i < o.size(); i++) {
        if (cut(o.get(i))) o.set(i, PDFNull);
        else go(o.get(i));
      }
      continue;
    }
    const d = o instanceof PDFStream ? o.dict : (o as PDFDict);
    // A place by name keeps the name, which is often a heading.
    if (ctx.lookup(d.get(N('S'))) === N('GoTo') && deadPlace(d.get(N('D')))) d.delete(N('D'));
    for (const [key, v] of d.entries()) {
      if (cut(v)) d.delete(key);
      else go(v);
    }
  }
}

// ---------------------------------------------------------------------------------------------
// What a kept page lists but doesn't use

/** Lists whose entries can hold what another page shows. Fonts and colours are left whole. */
const LISTS = ['XObject', 'Pattern', 'Shading', 'ExtGState', 'Properties'];

/**
 * Called once, before pages go. Everything that draws (a page, a graphic, a pattern, an
 * annotation's look, a font of drawings) has a list of the pictures and graphics it may use, and
 * many programs write one list for the whole file. One kept page, or one graphic on it, would
 * then keep the pictures of every page. Each gets a list of its own with only what its content
 * names. That is right whoever draws it, so the document itself can be changed.
 *
 * It also drops, from what stays, the entries that lead across pages: tags, article threads,
 * programs' private data (which can hold a copy of the whole file) and print-job parts.
 */
function separate(doc: PDFDocument): void {
  const ctx = doc.context;
  const names = new Map<PDFStream, Set<PDFName> | null>();
  /** Every name in a stream's content, wherever it stands: more than is drawn, never less. */
  const namesIn = (s: PDFStream): Set<PDFName> | null => {
    const known = names.get(s);
    if (known !== undefined) return known;
    let bytes: Uint8Array | null | string = decodeStream(ctx, s, MAX_CONTENT_BYTES);
    if (typeof bytes === 'string')
      bytes =
        s instanceof PDFRawStream && bytes === 'content-filter' ? decodeChecked(ctx, s) : null;
    let found: Set<PDFName> | null = null;
    if (bytes) {
      found = new Set();
      for (const m of latin1(bytes).matchAll(/\/([^\s\0/[\]()<>{}%]+)/g))
        found.add(PDFName.of(m[1]!));
    }
    names.set(s, found);
    return found;
  };
  const streamsOf = (v: PDFObject | undefined): PDFObject[] => {
    const o = ctx.lookup(v);
    return o instanceof PDFArray ? o.asArray() : o ? [o] : [];
  };
  const glyphs = (font: PDFDict) => [...(dictAt(font, 'CharProcs')?.values() ?? [])];

  /** `res` with only what `contents` use, or null to leave it: nothing to drop, or in doubt. */
  const narrowed = (res: PDFDict, contents: PDFObject[]): PDFDict | null => {
    const lists = LISTS.flatMap((key) => {
      const dict = dictAt(res, key);
      return dict && dict.keys().length > 0 ? [{ key, dict }] : [];
    });
    if (lists.length === 0) return null;
    const used = new Set<PDFName>();
    const read = new Set<PDFObject>();
    const todo = [...contents];
    // Glyphs without a list of their own use this one.
    for (const [, f] of dictAt(res, 'Font')?.entries() ?? []) {
      const font = ctx.lookup(f);
      if (font instanceof PDFDict && !dictAt(font, 'Resources')) todo.push(...glyphs(font));
    }
    while (todo.length > 0) {
      const s = ctx.lookup(todo.pop());
      if (!(s instanceof PDFStream)) return null;
      if (read.has(s)) continue;
      read.add(s);
      const found = namesIn(s);
      if (!found) return null;
      for (const name of found) {
        if (used.has(name)) continue;
        used.add(name);
        for (const { key, dict } of lists) {
          let x = ctx.lookup(dict.get(name));
          if (key === 'ExtGState')
            x = x instanceof PDFDict ? ctx.lookup(dictAt(x, 'SMask')?.get(N('G'))) : undefined;
          // A graphic, pattern or mask without a list of its own uses this one too.
          if (x instanceof PDFStream && !dictAt(x.dict, 'Resources') && !isImage(x)) todo.push(x);
        }
      }
    }
    const out = PDFDict.withContext(ctx);
    for (const [k, v] of res.entries()) out.set(k, v);
    let less = false;
    for (const { key, dict } of lists) {
      const own = PDFDict.withContext(ctx);
      for (const [k, v] of dict.entries()) if (used.has(k)) own.set(k, v);
      if (own.keys().length === dict.keys().length) continue;
      less = true;
      out.set(N(key), own);
    }
    return less ? out : null;
  };
  const isImage = (s: PDFStream) => ctx.lookup(s.dict.get(N('Subtype'))) === N('Image');

  // Worked out for all before any is changed: a graphic can hold the list others use.
  const changes: [PDFDict, PDFDict][] = [];
  const objects = ctx.enumerateIndirectObjects();
  for (const [, obj] of objects) {
    const d = obj instanceof PDFStream ? obj.dict : obj;
    if (!(d instanceof PDFDict)) continue;
    const res =
      d instanceof PDFPageLeaf
        ? ctx.lookup(d.getInheritableAttribute(N('Resources')))
        : dictAt(d, 'Resources');
    if (!(res instanceof PDFDict)) continue;
    const contents =
      obj instanceof PDFStream
        ? [obj]
        : d instanceof PDFPageLeaf
          ? streamsOf(d.get(N('Contents')))
          : glyphs(d);
    if (!(obj instanceof PDFStream || d instanceof PDFPageLeaf) && contents.length === 0) continue;
    const own = narrowed(res, contents);
    if (own) changes.push([d, own]);
  }
  for (const [d, own] of changes) d.set(N('Resources'), own);

  for (const [, top] of objects) {
    eachInside(top, (d) => {
      d.delete(N('PieceInfo'));
      // The tag a place leads to, beside the place itself.
      if (d.has(N('SD')) && d.has(N('D'))) d.delete(N('SD'));
      if (d instanceof PDFPageLeaf)
        for (const key of ['B', 'StructParents', 'DPart']) d.delete(N(key));
      else if (d.has(N('Rect'))) d.delete(N('StructParent'));
    });
  }
}

/** Visit every dictionary written inside an object (not through references). */
function eachInside(top: PDFObject, visit: (d: PDFDict) => void): void {
  const stack: PDFObject[] = [top];
  let steps = 0;
  while (stack.length > 0) {
    if (++steps > MAX_STEPS) throw tooComplex();
    const o = stack.pop()!;
    if (o instanceof PDFStream) stack.push(o.dict);
    else if (o instanceof PDFDict) {
      visit(o);
      for (const v of o.values()) if (isContainer(v)) stack.push(v);
    } else if (o instanceof PDFArray)
      for (const v of o.asArray()) if (isContainer(v)) stack.push(v);
  }
}
const isContainer = (v: PDFObject) =>
  v instanceof PDFDict || v instanceof PDFArray || v instanceof PDFStream;

/** Bytes as characters one for one, as pdf-lib reads names (TextDecoder's latin1 is not). */
function latin1(bytes: Uint8Array): string {
  const parts: string[] = [];
  for (let i = 0; i < bytes.length; i += 8192)
    parts.push(String.fromCharCode(...bytes.subarray(i, i + 8192)));
  return parts.join('');
}

// ---------------------------------------------------------------------------------------------
// A page used more than once

/** What of a field that is also its own box belongs to the field, not to the box. */
const FIELD_KEYS = 'FT Parent T TU TM Ff V DV Opt MaxLen TI I RV DS Lock SV'.split(' ');

/**
 * A second copy of a page: the same content, with annotations of its own. A form field's box is
 * copied as one more box of the same field, so both always show the same value.
 */
function duplicatePage(doc: PDFDocument, leaf: PDFPageLeaf): PDFRef {
  const ctx = doc.context;
  ownInherited(leaf);
  const copy = leaf.clone();
  const ref = ctx.register(copy);
  for (const key of ['B', 'StructParents']) copy.delete(N(key));
  // A list of content streams of its own: something drawn on one later must not show on both.
  const contents = arrayAt(leaf, 'Contents');
  if (contents) copy.set(N('Contents'), listOf(ctx, contents.asArray()));
  const annots = arrayAt(leaf, 'Annots');
  if (!annots) return ref;
  const made = new Map<string, PDFRef>();
  const list: { from: PDFDict; to: PDFDict; ref: PDFRef }[] = [];
  for (const { ref: old, dict } of annotsOf(leaf)) {
    const to = dict.clone();
    const r = ctx.register(to);
    if (old) made.set(String(old), r);
    list.push({ from: dict, to, ref: r });
  }
  for (const item of list) {
    const { from, to } = item;
    to.delete(N('StructParent'));
    if (to.has(N('P'))) to.set(N('P'), ref);
    for (const key of ['Popup', 'Parent', 'IRT']) {
      const v = to.get(N(key));
      const mapped = v instanceof PDFRef ? made.get(String(v)) : undefined;
      if (mapped) to.set(N(key), mapped);
    }
    if (ctx.lookup(from.get(N('Subtype'))) === N('Widget')) addBox(doc, leaf, from, to, item.ref);
  }
  copy.set(
    N('Annots'),
    listOf(
      ctx,
      list.map((a) => a.ref),
    ),
  );
  return ref;
}

/** Make `to`, a copy of the box `from`, another box of the same field. */
function addBox(
  doc: PDFDocument,
  leaf: PDFPageLeaf,
  from: PDFDict,
  to: PDFDict,
  toRef: PDFRef,
): void {
  const ctx = doc.context;
  if (fieldType(from) === N('Sig')) {
    // A signature has one box. The copy keeps its look, as a stamp.
    for (const key of [...FIELD_KEYS, 'AA', 'A', 'MK', 'DA', 'Q']) to.delete(N(key));
    to.set(N('Subtype'), N('Stamp'));
    return;
  }
  let field = from.get(N('Parent'));
  if (from.has(N('T')) || !(field instanceof PDFRef)) {
    const fromRef = arrayAt(leaf, 'Annots')
      ?.asArray()
      .find((a): a is PDFRef => a instanceof PDFRef && ctx.lookup(a) === from);
    if (!fromRef) return; // not in the form: nothing to share
    // The field and its one box are one object: part them.
    const own = PDFDict.withContext(ctx);
    for (const key of FIELD_KEYS) {
      const v = from.get(N(key));
      if (v) own.set(N(key), v);
      from.delete(N(key));
    }
    for (const key of ['DA', 'Q', 'AA']) {
      const v = from.get(N(key));
      if (v) own.set(N(key), v);
    }
    own.set(N('Kids'), listOf(ctx, [fromRef]));
    field = ctx.register(own);
    from.set(N('Parent'), field);
    const parent = ctx.lookup(own.get(N('Parent')));
    const form = formOf(doc);
    const lists = [
      parent instanceof PDFDict ? arrayAt(parent, 'Kids') : (form?.fields ?? null),
      form && arrayAt(form.dict, 'CO'),
    ];
    for (const l of lists)
      for (let i = 0; i < (l?.size() ?? 0); i++) if (l!.get(i) === fromRef) l!.set(i, field);
  }
  for (const key of FIELD_KEYS) to.delete(N(key));
  to.set(N('Parent'), field);
  const owner = ctx.lookup(field);
  if (owner instanceof PDFDict) arrayAt(owner, 'Kids')?.push(toRef);
}

function fieldType(d: PDFDict): PDFObject | undefined {
  let at: PDFObject | undefined = d;
  for (let i = 0; i <= MAX_DEPTH && at instanceof PDFDict; i++) {
    const t = d.context.lookup(at.get(N('FT')));
    if (t) return t;
    at = d.context.lookup(at.get(N('Parent')));
  }
  return undefined;
}

// ---------------------------------------------------------------------------------------------
// Page labels (i, ii, iii, 1, 2...), which the file gives by position

interface Label {
  style: PDFObject | undefined;
  prefix: PDFObject | undefined;
  value: number;
}

/**
 * Each page's label, or null when the document gives none, or only 1, 2, 3... by position (what
 * readers show anyway: those go, so the pages keep counting up after a change).
 */
function readLabels(doc: PDFDocument, count: number): Label[] | null {
  const ctx = doc.context;
  const starts = new Map<number, PDFDict>();
  const seen = new Set<PDFDict>();
  const visit = (v: PDFObject | undefined, depth: number) => {
    if (depth > MAX_DEPTH) throw tooComplex();
    const node = ctx.lookup(v);
    if (!(node instanceof PDFDict) || seen.has(node)) return;
    seen.add(node);
    for (const kid of arrayAt(node, 'Kids')?.asArray() ?? []) visit(kid, depth + 1);
    const nums = arrayAt(node, 'Nums')?.asArray() ?? [];
    for (let i = 0; i + 1 < nums.length; i += 2) {
      const at = ctx.lookup(nums[i]);
      const d = ctx.lookup(nums[i + 1]);
      if (at instanceof PDFNumber && d instanceof PDFDict) starts.set(at.asNumber(), d);
    }
  };
  visit(doc.catalog.get(N('PageLabels')), 0);
  if (starts.size === 0) return null;
  const out: Label[] = [];
  let range: PDFDict | undefined;
  let value = 1;
  for (let i = 0; i < count; i++) {
    const start = starts.get(i);
    if (start) {
      range = start;
      const st = ctx.lookup(start.get(N('St')));
      value = st instanceof PDFNumber ? st.asNumber() : 1;
    } else if (i > 0) value++;
    out.push(
      range
        ? { style: ctx.lookup(range.get(N('S'))), prefix: ctx.lookup(range.get(N('P'))), value }
        : { style: N('D'), prefix: undefined, value: i + 1 },
    );
  }
  if (plain(out)) {
    doc.catalog.delete(N('PageLabels'));
    return null;
  }
  return out;
}

const plain = (labels: Label[]) =>
  labels.every((l, i) => l.style === N('D') && !l.prefix && l.value === i + 1);

/** Write one label per page. A page without one (added) continues from the page before it. */
function writeLabels(doc: PDFDocument, labels: (Label | null)[]): void {
  const ctx = doc.context;
  const full: Label[] = [];
  for (const l of labels) {
    const before = full.at(-1);
    full.push(
      l ??
        (before
          ? { ...before, value: before.value + 1 }
          : { style: N('D'), prefix: undefined, value: 1 }),
    );
  }
  doc.catalog.delete(N('PageLabels'));
  if (plain(full)) return;
  const nums = PDFArray.withContext(ctx);
  full.forEach((l, i) => {
    const before = full[i - 1];
    const goesOn =
      before &&
      before.style === l.style &&
      String(before.prefix) === String(l.prefix) &&
      before.value + 1 === l.value;
    if (goesOn) return;
    const d = PDFDict.withContext(ctx);
    if (l.style) d.set(N('S'), l.style);
    if (l.prefix) d.set(N('P'), l.prefix);
    if (l.value !== 1) d.set(N('St'), PDFNumber.of(l.value));
    nums.push(PDFNumber.of(i));
    nums.push(d);
  });
  const tree = PDFDict.withContext(ctx);
  tree.set(N('Nums'), nums);
  doc.catalog.set(N('PageLabels'), ctx.register(tree));
}

// ---------------------------------------------------------------------------------------------
// The two ways in

/**
 * Destinations should name their page by reference, but some programs write its number, which
 * readers follow. Numbers go stale when pages move, so they become references first.
 */
function placesByReference(doc: PDFDocument, pages: readonly PDFRef[]): void {
  const ctx = doc.context;
  let steps = 0;
  for (const [, top] of ctx.enumerateIndirectObjects()) {
    const stack: PDFObject[] = [top];
    while (stack.length > 0) {
      if (++steps > MAX_STEPS) throw tooComplex();
      const o = stack.pop()!;
      if (o instanceof PDFArray) {
        const page = o.size() > 1 ? o.get(0) : undefined;
        const fit = o.size() > 1 ? o.get(1) : undefined;
        if (page instanceof PDFNumber && fit instanceof PDFName && /^\/(XYZ|Fit)/.test(String(fit)))
          o.set(0, pages[page.asNumber()] ?? PDFNull);
        stack.push(...o.asArray());
      } else if (o instanceof PDFStream) stack.push(o.dict);
      else if (o instanceof PDFDict) {
        const s = o.get(N('S'));
        // These name pages of another file.
        const elsewhere = s === N('GoToR') || s === N('GoToE');
        for (const [k, v] of o.entries()) if (!(elsewhere && k === N('D'))) stack.push(v);
      }
    }
  }
}

/** The pages to print, if the file says, are by position. */
function forgetPrintRange(doc: PDFDocument): void {
  dictAt(doc.catalog, 'ViewerPreferences')?.delete(N('PrintPageRange'));
}

/**
 * Reorder, repeat and take out the document's own pages. `order` lists 0-based page indexes.
 * Returns the pages in their new order. The document is then only good for saving: pdf-lib's own
 * page list (`getPages`) is not updated, and references taken before are no longer right.
 */
export function rearrangePages(doc: PDFDocument, order: readonly number[]): PDFPageLeaf[] {
  const ctx = doc.context;
  const pages = doc.getPages();
  const refs = pages.map((p) => p.ref);
  const labels = readLabels(doc, pages.length);
  placesByReference(doc, refs);
  const live = new Set(order.map((i) => refs[i]!));
  let dead: Dead | null = null;
  if (refs.some((r) => !live.has(r))) {
    separate(doc);
    const about = survey(doc);
    dead = deadWithout(doc, about, live);
    for (const t of about.tags) dead.add(t);
  }
  const used = new Set<PDFRef>();
  const next = order.map((i) => {
    const { ref, node } = pages[i]!;
    if (!used.has(ref)) {
      used.add(ref);
      return ref;
    }
    const copy = duplicatePage(doc, node);
    live.add(copy);
    return copy;
  });
  setPages(doc, next);
  if (dead) keepOnly(doc, live, dead);
  if (labels)
    writeLabels(
      doc,
      order.map((i) => labels[i]!),
    );
  forgetPrintRange(doc);
  const leaves = next.map((r) => ctx.lookup(r) as PDFPageLeaf);
  finish(doc);
  return leaves;
}

/** Put pages (made by `pageCopier`) before and after the document's own, ready to save. */
export function insertPages(
  doc: PDFDocument,
  before: readonly PDFRef[],
  after: readonly PDFRef[],
): void {
  const own = doc.getPages().map((p) => p.ref);
  const labels = readLabels(doc, own.length);
  placesByReference(doc, own);
  // A tree may list one page twice; each place needs its own.
  const used = new Set<PDFRef>();
  const mine = own.map((ref) => {
    if (used.has(ref)) return duplicatePage(doc, doc.context.lookup(ref) as PDFPageLeaf);
    used.add(ref);
    return ref;
  });
  setPages(doc, [...before, ...mine, ...after]);
  if (labels) writeLabels(doc, [...before.map(() => null), ...labels, ...after.map(() => null)]);
  forgetPrintRange(doc);
  finish(doc);
}

/** Nothing unused is saved: old page tree nodes, what only a removed page used, old versions. */
function finish(doc: PDFDocument): void {
  stampMetadata(doc);
  sweepUnreachable(doc.context, 'This PDF is too complex to change its pages safely.');
  renumber(doc.context);
}

/**
 * Number the objects 1, 2, 3... again. With most pages gone the numbers left can be far above how
 * many objects there are, and qpdf (Protect, Unlock, Compress) takes such a file for damaged. A
 * reference to an object that isn't there becomes null, so it can't come to mean another one.
 */
function renumber(ctx: PDFContext): void {
  const objects = ctx.enumerateIndirectObjects();
  const next = new Map<string, PDFRef>();
  objects.forEach(([ref], i) => next.set(String(ref), PDFRef.of(i + 1)));
  const moved = (v: PDFObject) => (v instanceof PDFRef ? (next.get(String(v)) ?? PDFNull) : v);
  const seen = new Set<PDFObject>();
  const stack: PDFObject[] = objects.map(([, o]) => o);
  while (stack.length > 0) {
    const o = stack.pop()!;
    if (seen.has(o)) continue;
    if (o instanceof PDFStream) {
      seen.add(o);
      stack.push(o.dict);
    } else if (o instanceof PDFArray) {
      seen.add(o);
      for (let i = 0; i < o.size(); i++) {
        const v = o.get(i);
        if (v instanceof PDFRef) o.set(i, moved(v));
        else stack.push(v);
      }
    } else if (o instanceof PDFDict) {
      seen.add(o);
      for (const [k, v] of o.entries()) {
        if (v instanceof PDFRef) o.set(k, moved(v));
        else stack.push(v);
      }
    }
  }
  const t = ctx.trailerInfo;
  for (const key of ['Root', 'Info', 'ID'] as const) {
    const v = t[key];
    if (v instanceof PDFRef) t[key] = next.get(String(v));
  }
  for (const [ref] of objects) ctx.delete(ref);
  ctx.largestObjectNumber = 0;
  objects.forEach(([, o], i) => ctx.assign(PDFRef.of(i + 1), o));
}

/**
 * Copies pages of `src` into other documents. Only the pages asked for come along: whatever
 * pointed at another page, or at the document's tags, is left pointing at nothing. `src` is
 * changed on the way, and is only good for copying from afterwards. `parts` says that some pages
 * will be left out, so what belongs to one page must be told apart from the rest first.
 */
export function pageCopier(
  src: PDFDocument,
  { parts }: { parts: boolean },
): (out: PDFDocument, indices: readonly number[]) => PDFRef[] {
  const pages: PDFPage[] = src.getPages();
  placesByReference(
    src,
    pages.map((p) => p.ref),
  );
  if (parts) separate(src);
  const about = survey(src);
  return (out, indices) => {
    const live = new Set(indices.map((i) => pages[i]!.ref));
    const dead = deadWithout(src, about, live);
    for (const t of about.tags) dead.add(t);
    const copier = PDFObjectCopier.for(src.context, out.context);
    // pdf-lib's own record of what has been copied: filled in before it starts.
    const copied = (copier as unknown as { traversedObjects: Map<PDFObject, PDFObject> })
      .traversedObjects;
    for (const d of dead) copied.set(d, PDFNull);
    const made = new Map<PDFRef, PDFRef>();
    for (const ref of live) {
      const to = out.context.nextRef();
      made.set(ref, to);
      copied.set(ref, to);
    }
    const done = new Set<PDFRef>();
    const result = indices.map((i) => {
      const { ref, node } = pages[i]!;
      const to = made.get(ref)!;
      if (done.has(ref)) return duplicatePage(out, out.context.lookup(to) as PDFPageLeaf);
      done.add(ref);
      const own = node.clone();
      for (const key of ['B', 'StructParents']) own.delete(N(key));
      out.context.assign(to, copier.copy(own));
      return to;
    });
    if (dead.size > 0) {
      for (const [, o] of out.context.enumerateIndirectObjects()) {
        if (!(o instanceof PDFDict)) continue;
        for (const key of ['Kids', 'Annots']) filterList(arrayAt(o, key), new Set());
      }
    }
    return result;
  };
}

/** Make copied pages the whole of a new document, ready to save. */
export function onlyPages(out: PDFDocument, pages: readonly PDFRef[]): void {
  setPages(out, pages);
  finish(out);
}
