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
  PDFRef,
  PDFStream,
  PDFString,
} from 'pdf-lib';
import { decodePieces, decodeStream, MAX_CONTENT_BYTES } from './content/page.ts';
import { sweepUnreachable } from './content/remove.ts';
import { PdfToolsError } from './errors.ts';
import { stampMetadata } from './pdf.ts';

const N = (name: string) => PDFName.of(name);
const INHERITED = ['Resources', 'MediaBox', 'CropBox', 'Rotate'];
/** Field trees nest a few levels; anything near this is damaged or hostile. */
const MAX_DEPTH = 100;
/** For walks as long as the file is large: a real one of hundreds of MB stays well below. */
const MAX_STEPS = 50_000_000;
/** For telling what is drawn, where graphics that all lead to each other multiply. */
const MAX_LOOKUPS = 20_000_000;
/**
 * Drawing instructions read past `MAX_CONTENT_BYTES` a stream, over the whole document. Far more
 * than real files have; past it the file is refused, as pictures of a page taken out could stay.
 */
const MAX_LARGE_BYTES = 2 * 1024 * 1024 * 1024;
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

/** Which page each thing belongs to, whichever pages stay. Read once per document. */
interface Survey {
  /** Every page, also ones the page tree doesn't list. */
  leaves: ReadonlySet<PDFObject>;
  /**
   * The pages an annotation or a form field shows on: it goes when they all go. One that isn't
   * here shows on no page, so it isn't any page's, and stays.
   */
  owners: ReadonlyMap<PDFObject, Owners>;
  /** The document's tags. */
  tags: ReadonlySet<PDFObject>;
}
/** One page, as most have, or several. */
type Owners = PDFRef | Set<PDFRef>;

function survey(doc: PDFDocument): Survey {
  const ctx = doc.context;
  const leaves = new Map<PDFRef, PDFPageLeaf>();
  const owners = new Map<PDFObject, Owners>();
  const own = (thing: PDFObject, page: PDFRef) => {
    const known = owners.get(thing);
    if (known === undefined) owners.set(thing, page);
    else if (known instanceof Set) known.add(page);
    else if (known !== page) owners.set(thing, new Set([known, page]));
  };
  /** Annotations that say which page they are on (/P), listed there or not. */
  const claims: [PDFRef, PDFRef][] = [];
  /** The boxes of each field that name it as their parent, listed there or not. */
  const boxes = new Map<PDFObject, PDFObject[]>();
  const addBoxTo = (field: PDFObject, box: PDFObject) => {
    const list = boxes.get(field);
    if (list) list.push(box);
    else boxes.set(field, [box]);
  };
  const tags = new Set<PDFObject>();
  for (const [ref, obj] of ctx.enumerateIndirectObjects()) {
    if (obj instanceof PDFPageLeaf) leaves.set(ref, obj);
    else if (obj instanceof PDFDict && !(obj instanceof PDFPageTree)) {
      const type = ctx.lookup(obj.get(N('Type')));
      if (type === N('StructElem') || type === N('StructTreeRoot')) {
        tags.add(ref);
        continue;
      }
      if (!obj.has(N('Subtype'))) continue;
      const page = obj.get(N('P'));
      if (page instanceof PDFRef) claims.push([ref, page]);
      const field = obj.get(N('Parent'));
      if (field instanceof PDFRef && ctx.lookup(obj.get(N('Subtype'))) === N('Widget'))
        addBoxTo(field, ref);
    }
  }
  // /Type may be left out of an element, so the tree is walked too.
  const stack: PDFObject[] = [];
  const root = doc.catalog.get(N('StructTreeRoot'));
  if (root) stack.push(root);
  const walked = new Set<PDFObject>();
  while (stack.length > 0) {
    const v = stack.pop()!;
    const o = ctx.lookup(v);
    if (o === undefined || walked.has(o)) continue;
    walked.add(o);
    if (o instanceof PDFArray) for (const kid of o.asArray()) stack.push(kid);
    // An entry that names an annotation or a graphic is not an element itself, but only tags
    // use it.
    else if (o instanceof PDFDict && !(o instanceof PDFPageLeaf)) {
      if (v instanceof PDFRef) tags.add(v);
      const kids = o.get(N('K'));
      if (kids) stack.push(kids);
    }
  }

  const roots: PDFObject[] = [...(formOf(doc)?.fields?.asArray() ?? [])];
  for (const [page, leaf] of leaves) {
    for (const { ref, dict } of annotsOf(leaf)) {
      own(ref ?? dict, page);
      const field = dict.get(N('Parent'));
      if (!ref && field instanceof PDFRef) addBoxTo(field, dict);
      const popup = dict.get(N('Popup'));
      if (popup instanceof PDFRef) own(popup, page);
      // A field the form doesn't list is still reached through its box.
      const top = topField(dict);
      if (top) roots.push(top);
    }
  }
  // A page that lists an annotation counts for more than what the annotation says.
  for (const [annot, page] of claims)
    if (leaves.has(page) && !owners.has(annot)) owners.set(annot, page);

  // A field shows where its boxes do.
  const seen = new Set<PDFObject>();
  let steps = 0;
  const visit = (v: PDFObject, depth: number): void => {
    if (depth > MAX_DEPTH) throw tooComplex();
    if (seen.has(v)) return;
    seen.add(v);
    const d = ctx.lookup(v);
    if (!(d instanceof PDFDict)) return;
    const kids = [
      ...new Set([
        ...(arrayAt(d, 'Kids')?.asArray() ?? []),
        ...(v instanceof PDFRef ? (boxes.get(v) ?? []) : []),
      ]),
    ].filter((k) => ctx.lookup(k) instanceof PDFDict);
    if (kids.length === 0) {
      const page = d.get(N('P'));
      if (page instanceof PDFRef && leaves.has(page) && !owners.has(v)) owners.set(v, page);
      return;
    }
    for (const k of kids) visit(k, depth + 1);
    owners.delete(v);
    if (!kids.every((k) => owners.has(k))) return;
    for (const k of kids) {
      const pages = owners.get(k)!;
      for (const page of pages instanceof Set ? pages : [pages]) {
        if (++steps > MAX_STEPS) throw tooComplex();
        own(v, page);
      }
    }
  };
  for (const r of roots) visit(r, 0);
  return { leaves: new Set(leaves.keys()), owners, tags };
}

function shows(pages: Owners, live: ReadonlySet<PDFRef>): boolean {
  if (!(pages instanceof Set)) return live.has(pages);
  const [few, many] = pages.size < live.size ? [pages, live] : [live, pages];
  for (const page of few) if (many.has(page)) return true;
  return false;
}

/**
 * Whether something goes when only the pages in `live` stay: the other pages, their annotations,
 * the form fields shown nowhere else, with their values, and the tags.
 */
function isDead(s: Survey, live: ReadonlySet<PDFRef>, v: PDFObject): boolean {
  if (s.leaves.has(v)) return !live.has(v as PDFRef);
  if (s.tags.has(v)) return true;
  const pages = s.owners.get(v);
  return pages !== undefined && !shows(pages, live);
}

/** Everything that goes, as a set. */
function deadWithout(s: Survey, live: ReadonlySet<PDFRef>): Dead {
  const dead: Dead = new Set(s.tags);
  for (const list of [s.leaves, s.owners.keys()])
    for (const v of list) if (isDead(s, live, v)) dead.add(v);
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
  const kept = list.asArray().filter((v) => v !== PDFNull && !gone.has(v));
  if (kept.length === list.size()) return;
  kept.forEach((v, i) => list.set(i, v));
  while (list.size() > kept.length) list.remove(list.size() - 1);
}

/** The state a button's box shows when it is on. */
function onState(box: PDFDict): PDFName | undefined {
  const looks = dictAt(box, 'AP');
  const states = looks ? dictAt(looks, 'N') : null;
  return states?.keys().find((k) => k !== N('Off'));
}

/** A button group's options, one for each box: a box without one goes by its state's name. */
function optionsOf(d: PDFDict, boxes: PDFObject[]): PDFObject[] | null {
  const opt = d.context.lookup(d.get(N('Opt')));
  if (!opt || opt === PDFNull) return null;
  const list = opt instanceof PDFArray ? opt.asArray() : [opt];
  return boxes.map((b, i) => {
    if (list[i]) return list[i];
    const box = d.context.lookup(b);
    const state = box instanceof PDFDict ? onState(box) : undefined;
    return PDFHexString.fromText(state?.decodeText() ?? '');
  });
}

/** Take `gone` boxes (and nulls) out of a field, with what the field keeps about each. */
function cutKids(d: PDFDict, gone: ReadonlySet<PDFObject>): void {
  const list = arrayAt(d, 'Kids');
  if (!list) return;
  const all = list.asArray();
  const left = all.flatMap((v, i) => (v === PDFNull || gone.has(v) ? [] : [i]));
  if (left.length === all.length) return;
  filterList(list, gone);
  if (fieldType(d) !== N('Btn')) return;
  const boxes = left.map((i) => d.context.lookup(all[i]));
  if (!boxes.every((b): b is PDFDict => b instanceof PDFDict && !b.has(N('T')))) return;
  // A button group's options (/Opt) go with its boxes by position. Many programs also name a
  // box's "on" state by that position, so those names move too.
  const states = boxes.map(onState);
  const renamed = new Map<PDFName | undefined, PDFName>();
  const opt = optionsOf(d, all);
  if (opt) {
    d.set(
      N('Opt'),
      listOf(
        d.context,
        left.map((i) => opt[i]!),
      ),
    );
    if (states.every((s) => s && /^\/\d+$/.test(String(s)) && +s.decodeText() < all.length)) {
      states.forEach((s, i) => {
        if (!renamed.has(s)) renamed.set(s, N(String(i)));
      });
      boxes.forEach((b, i) => renameState(b, states[i]!, renamed.get(states[i])!));
    }
  }
  // An answer that was one of the boxes taken out is no answer to what is left.
  for (const key of ['V', 'DV']) {
    const v = d.context.lookup(d.get(N(key)));
    if (!(v instanceof PDFName) || v === N('Off')) continue;
    const now = renamed.get(v);
    if (now) d.set(N(key), now);
    else if (states.every((s) => s && s !== v)) d.delete(N(key));
  }
}

function renameState(box: PDFDict, from: PDFName, to: PDFName): void {
  if (from === to) return;
  // Copies: boxes can share these.
  const looks = dictAt(box, 'AP')!.clone();
  for (const key of ['N', 'D', 'R']) {
    const old = dictAt(looks, key);
    if (!old) continue;
    const own = PDFDict.withContext(box.context);
    for (const [k, v] of old.entries()) own.set(k === from ? to : k, v);
    looks.set(N(key), own);
  }
  box.set(N('AP'), looks);
  if (box.context.lookup(box.get(N('AS'))) === from) box.set(N('AS'), to);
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
      if (a instanceof PDFArray) for (const v of a.asArray()) stack.push(v);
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
    // Fields need its fonts. It can be the list every page uses, pictures and all.
    const shared = dictAt(form.dict, 'DR')?.clone();
    if (shared) {
      for (const key of LISTS) shared.delete(N(key));
      form.dict.set(N('DR'), shared);
    }
    filterList(arrayAt(form.dict, 'CO'), dead);
    filterList(form.fields, dead);
  }
  for (const [ref, obj] of ctx.enumerateIndirectObjects()) {
    if (!(obj instanceof PDFDict) || dead.has(ref)) continue;
    if (obj instanceof PDFPageLeaf) {
      if (live.has(ref)) for (const { dict } of annotsOf(obj)) cutPlace(dict, 'A');
    } else if (!(obj instanceof PDFPageTree)) cutKids(obj, dead);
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

/** Names in content, and one that runs to the end of the text. */
const NAMES = /\/([^\0\t\n\f\r /[\]()<>{}%]*)/g;
const OPEN_NAME = /^\/[^\0\t\n\f\r /[\]()<>{}%]*$/;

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
  const names = new Map<PDFStream, Set<string> | null>();
  /** Names looked up to tell what is drawn, over the whole document. */
  let looked = 0;
  const count = (n: number) => {
    looked += n;
    if (looked > MAX_LOOKUPS) throw tooComplex();
  };
  /** Every name some list has. Content is full of others, bitmap fonts above all. */
  const listed = new Set<string>();
  let longest = 0;
  const listsRead = new Set<PDFDict>();
  for (const [, top] of ctx.enumerateIndirectObjects())
    eachInside(top, (d) => {
      for (const key of LISTS) {
        const list = dictAt(d, key);
        if (!list || listsRead.has(list)) continue;
        listsRead.add(list);
        for (const k of list.keys()) {
          const name = unescaped(String(k).slice(1));
          listed.add(name);
          longest = Math.max(longest, name.length);
        }
      }
    });
  let large = 0;
  /** Every name in a stream's content, wherever it stands: more than is drawn, never less. */
  const namesIn = (s: PDFStream): Set<string> | null => {
    const known = names.get(s);
    if (known !== undefined) return known;
    const seen = new Set<string>();
    let size = 0;
    /** A name the last piece ended in, which may go on in the next. */
    let open = '';
    const read = (text: string) => {
      for (const m of text.matchAll(NAMES)) {
        const name = unescaped(m[1]!);
        if (listed.has(name)) seen.add(name);
      }
    };
    const readable = decodePieces(ctx, s, (piece) => {
      const before = Math.max(size, MAX_CONTENT_BYTES);
      size += piece.length;
      if (size > before && (large += size - before) > MAX_LARGE_BYTES) throw tooComplex();
      const text = open + latin1(piece);
      open = OPEN_NAME.exec(text.slice(text.lastIndexOf('/')))?.[0] ?? '';
      read(open ? text.slice(0, -open.length) : text);
      // An escaped letter takes at most 9 characters: this is longer than any name listed.
      if (open.length > longest * 9 + 1) open = '';
    });
    read(open);
    const found = readable ? seen : null;
    names.set(s, found);
    return found;
  };
  const streamsOf = (v: PDFObject | undefined): PDFObject[] => {
    const o = ctx.lookup(v);
    return o instanceof PDFArray ? o.asArray() : o ? [o] : [];
  };
  const byName = new Map<PDFDict, Map<string, PDFObject[]>>();
  /** What a list holds under each name, however the name is spelled. */
  const entriesOf = (list: PDFDict): Map<string, PDFObject[]> => {
    let map = byName.get(list);
    if (map) return map;
    byName.set(list, (map = new Map()));
    for (const [k, v] of list.entries()) {
      const name = unescaped(String(k).slice(1));
      map.set(name, [...(map.get(name) ?? []), v]);
    }
    return map;
  };
  const drawn = new Map<PDFDict | null, PDFObject[]>();
  /** The letters of a font of drawings that may use a list, worked out once: pages share fonts. */
  const glyphs = (font: PDFDict): PDFObject[] => {
    const all = dictAt(font, 'CharProcs');
    let some = drawn.get(all);
    if (!some) {
      some = (all?.values() ?? []).filter((v) => {
        const glyph = ctx.lookup(v);
        return !(glyph instanceof PDFStream) || namesIn(glyph)?.size !== 0;
      });
      drawn.set(all, some);
    }
    return some;
  };

  /** `res` with only what `contents` use, or null to leave it: nothing to drop, or in doubt. */
  const narrowed = (res: PDFDict, contents: PDFObject[]): PDFDict | null => {
    const lists = LISTS.flatMap((key) => {
      const dict = dictAt(res, key);
      return dict && dict.keys().length > 0 ? [{ key, dict }] : [];
    });
    if (lists.length === 0) return null;
    const used = new Set<string>();
    /** Read already, by the list it looked in: one drawing can be reached with several. */
    const read = new Map<PDFObject, Set<PDFDict | null>>();
    /** What is drawn, each with the list of its own it looks in first. */
    const todo: { v: PDFObject; own: PDFDict | null }[] = contents.map((v) => ({ v, own: null }));
    const fonts = new Set<PDFDict>();
    const addGlyphs = (f: PDFObject | undefined) => {
      const font = ctx.lookup(f);
      if (!(font instanceof PDFDict) || fonts.has(font)) return;
      fonts.add(font);
      const own = dictAt(font, 'Resources');
      const letters = glyphs(font);
      count(letters.length);
      for (const v of letters) todo.push({ v, own });
    };
    for (const f of dictAt(res, 'Font')?.values() ?? []) addGlyphs(f);
    while (todo.length > 0) {
      const { v, own: list } = todo.pop()!;
      const own = list === res ? null : list;
      const s = ctx.lookup(v);
      if (s === undefined || s === PDFNull) continue; // missing: draws nothing
      if (!(s instanceof PDFStream)) return null;
      const lists = read.get(s) ?? new Set();
      if (lists.has(own)) continue;
      read.set(s, lists.add(own));
      const found = namesIn(s);
      if (!found) {
        if (own) continue; // it has a list
        return null;
      }
      // The empty ones count too.
      count(found.size + 1);
      for (const name of found) {
        for (const key of LISTS) {
          const mine = own && dictAt(own, key);
          let entries = mine ? entriesOf(mine).get(name) : undefined;
          if (!entries) {
            // Not in a list of its own: some viewers then look in the page's.
            const dict = dictAt(res, key);
            entries = dict ? entriesOf(dict).get(name) : undefined;
            if (!entries) continue;
            used.add(name);
          }
          for (const entry of entries) {
            let x = ctx.lookup(entry);
            if (key === 'ExtGState' && x instanceof PDFDict) {
              addGlyphs(arrayAt(x, 'Font')?.asArray()[0]);
              x = ctx.lookup(dictAt(x, 'SMask')?.get(N('G')));
            }
            if (x instanceof PDFStream && !isImage(x)) {
              count(4); // reading it again costs more than a name
              todo.push({ v: x, own: dictAt(x.dict, 'Resources') ?? own });
            }
          }
        }
      }
    }
    const out = PDFDict.withContext(ctx);
    for (const [k, v] of res.entries()) out.set(k, v);
    let less = false;
    for (const { key, dict } of lists) {
      const own = PDFDict.withContext(ctx);
      for (const [k, v] of dict.entries())
        if (used.has(unescaped(String(k).slice(1)))) own.set(k, v);
      if (own.keys().length === dict.keys().length) continue;
      less = true;
      out.set(N(key), own);
    }
    return less ? out : null;
  };
  const isImage = (s: PDFStream) => ctx.lookup(s.dict.get(N('Subtype'))) === N('Image');

  /** What annotations look like, when that has no list: it may use the page's. */
  const looksWithoutList = (leaf: PDFPageLeaf): PDFObject[] =>
    annotsOf(leaf).flatMap(({ dict }) =>
      (dictAt(dict, 'AP')?.values() ?? []).flatMap((v) => {
        const look = ctx.lookup(v);
        const states = look instanceof PDFDict ? look.values() : [look];
        return states
          .map((o) => ctx.lookup(o))
          .filter((o): o is PDFStream => o instanceof PDFStream && !dictAt(o.dict, 'Resources'));
      }),
    );

  // Worked out for all before any is changed: a graphic can hold the list others use.
  const changes: [PDFDict, PDFDict][] = [];
  const objects = ctx.enumerateIndirectObjects();
  const trim = (d: PDFDict, res: PDFObject | undefined, contents: PDFObject[]) => {
    const own = res instanceof PDFDict ? narrowed(res, contents) : null;
    if (own) changes.push([d, own]);
  };
  for (const [, obj] of objects) {
    if (obj instanceof PDFStream) trim(obj.dict, ctx.lookup(obj.dict.get(N('Resources'))), [obj]);
    else if (obj instanceof PDFPageLeaf)
      trim(obj, ctx.lookup(obj.getInheritableAttribute(N('Resources'))), [
        ...streamsOf(obj.get(N('Contents'))),
        ...looksWithoutList(obj),
      ]);
    // A font of drawings can be written inside a list of fonts.
    eachInside(obj, (d) => {
      if (d.has(N('CharProcs'))) trim(d, ctx.lookup(d.get(N('Resources'))), glyphs(d));
    });
  }
  for (const [d, own] of changes) d.set(N('Resources'), ctx.register(own)); // by reference: a font in it can use it

  for (const [, top] of objects) {
    eachInside(top, (d) => {
      d.delete(N('PieceInfo'));
      // The tag a place leads to, beside the place itself.
      // Told by its shape: a picture can be called SD, and a colour is a list that starts with
      // a name.
      const tag = arrayAt(d, 'SD');
      if (tag && !(ctx.lookup(tag.asArray()[0]) instanceof PDFName)) d.delete(N('SD'));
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

/**
 * A name without escapes, to compare. Twice, because pdf-lib takes `#6d` (lower case) for text
 * and escapes its `#`.
 */
function unescaped(name: string): string {
  const once = (s: string) =>
    s.includes('#')
      ? s.replace(/#([0-9a-fA-F]{2})/g, (_, h: string) => String.fromCharCode(parseInt(h, 16)))
      : s;
  return once(once(name));
}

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
  if (!(owner instanceof PDFDict)) return;
  const kids = arrayAt(owner, 'Kids');
  if (!kids) return;
  if (fieldType(owner) === N('Btn')) {
    // The options go with the boxes by position.
    const opt = optionsOf(owner, kids.asArray());
    const at = kids.asArray().findIndex((k) => ctx.lookup(k) === from);
    if (opt && at >= 0) owner.set(N('Opt'), listOf(ctx, [...opt, opt[at]!]));
  }
  kids.push(toRef);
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

/** How a destination says what to show of its page: its second entry. */
const FITS = new Set('XYZ Fit FitH FitV FitR FitB FitBH FitBV'.split(' ').map(N));
/** Its first entry: a page, by number or not. A name there is something else (a spot colour). */
const isPlace = (v: PDFObject | undefined) =>
  v instanceof PDFNumber || v instanceof PDFRef || v instanceof PDFDict;

/**
 * Destinations should name their page by reference, but some programs write its number, which
 * readers follow. Numbers go stale when pages move, so they become references first.
 */
function placesByReference(doc: PDFDocument, pages: readonly PDFRef[]): void {
  const ctx = doc.context;
  let steps = 0;
  const places: PDFArray[] = [];
  const elsewhere = new Set<PDFObject | undefined>();
  for (const [, top] of ctx.enumerateIndirectObjects()) {
    const stack: PDFObject[] = [top];
    while (stack.length > 0) {
      if (++steps > MAX_STEPS) throw tooComplex();
      const o = stack.pop()!;
      if (o instanceof PDFArray) {
        const page = o.size() > 1 ? o.get(0) : undefined;
        const fit = o.size() > 1 ? o.get(1) : undefined;
        if (
          isPlace(page) &&
          !(ctx.lookup(page) instanceof PDFName) &&
          fit instanceof PDFName &&
          FITS.has(fit)
        )
          places.push(o);
        for (const v of o.asArray()) stack.push(v);
      } else if (o instanceof PDFStream) stack.push(o.dict);
      else if (o instanceof PDFDict) {
        const s = ctx.lookup(o.get(N('S')));
        // Letters of a font by number, and a tag to go to: not pages.
        for (const key of ['Differences', 'SD']) elsewhere.add(ctx.lookup(o.get(N(key))));
        // These name pages of another file.
        if (s === N('GoToR') || s === N('GoToE')) elsewhere.add(ctx.lookup(o.get(N('D'))));
        for (const v of o.values()) stack.push(v);
      }
    }
  }
  for (const place of places) {
    if (elsewhere.has(place)) continue;
    const page = place.get(0);
    if (page instanceof PDFNumber) place.set(0, pages[page.asNumber()] ?? PDFNull);
    // Something that says it is no page: it would be copied like any other object.
    else if (!(page instanceof PDFRef && ctx.lookup(page) instanceof PDFPageLeaf))
      place.set(0, PDFNull);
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
    dead = deadWithout(survey(doc), live);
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

class Copied extends Map<PDFObject, PDFObject> {
  /** Whether anything was left out. */
  cut = false;
  private readonly dead: (v: PDFObject) => boolean;
  constructor(dead: (v: PDFObject) => boolean) {
    super();
    this.dead = dead;
  }
  override has(v: PDFObject): boolean {
    if (super.has(v)) return true;
    if (!this.dead(v)) return false;
    this.cut = true;
    this.set(v, PDFNull);
    return true;
  }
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
  // Numbers into the tags of `src`, which don't come along.
  for (const [, o] of src.context.enumerateIndirectObjects())
    eachInside(o, (d) => {
      for (const key of ['StructParent', 'StructParents']) d.delete(N(key));
    });
  const about = survey(src);
  return (out, indices) => {
    const live = new Set(indices.map((i) => pages[i]!.ref));
    const copier = PDFObjectCopier.for(src.context, out.context);
    // pdf-lib's own record of what has been copied, which also answers for what mustn't be.
    // Asked only about what a page leads to: Split does this once for every page.
    const copied = new Copied((v) => isDead(about, live, v));
    (copier as unknown as { traversedObjects: Map<PDFObject, PDFObject> }).traversedObjects =
      copied;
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
      own.delete(N('B'));
      out.context.assign(to, copier.copy(own));
      return to;
    });
    if (copied.cut) {
      for (const [, o] of out.context.enumerateIndirectObjects()) {
        if (!(o instanceof PDFDict)) continue;
        cutKids(o, new Set());
        filterList(arrayAt(o, 'Annots'), new Set());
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
