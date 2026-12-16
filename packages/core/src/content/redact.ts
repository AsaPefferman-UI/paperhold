// Redacting an area of a page (ADR 0009). Two ways, both checked after saving:
//  - Text only: when everything under the box is text Edit PDF can remove, those runs are
//    removed whole (the release 2 path) and the box is painted black.
//  - Picture: the page is replaced by a picture of itself, made by the editor with the boxes
//    already black. Core decodes the picture, refuses it unless every box is black in the pixels
//    it will embed, and rewrites the page so nothing of the old page stays reachable from it.
// Neither is certified redaction: other pages, bookmarks, attachments and metadata are not
// touched, and the editor says so.
import { unzlibSync } from 'fflate';
import {
  PDFArray,
  PDFDict,
  type PDFDocument,
  PDFName,
  PDFNumber,
  type PDFObject,
  type PDFPage,
  PDFRef,
  PDFStream,
} from 'pdf-lib';
import { PdfToolsError } from '../errors.ts';
import { sniffImage } from '../images.ts';
import { visualPage } from '../stamp.ts';
import { CONTENT_LIMITS, type Run } from './interpreter.ts';
import { type PageText, readContent, sha256 } from './page.ts';
import type { Removal } from './remove.ts';
import { Tokenizer } from './tokenizer.ts';

/** User space, [x1, y1, x2, y2]. */
export type Rect = [number, number, number, number];

export const REDACT_LIMITS = {
  /** Pages turned into pictures in one save. */
  pictures: 20,
  /** Pixels in one page picture (200 dpi on an A3 page is about 15.5 million). */
  pixels: 36_000_000,
  /** Lowest and highest picture density, dots per inch of the page as displayed. */
  minDpi: 72,
  maxDpi: 400,
  /** Form field tree nodes walked when dropping a page's fields. */
  fieldNodes: 100_000,
} as const;

/** Points added around a box before looking for what is under it. */
export const REDACT_PAD = 1;

export type Blocker =
  /** A picture, a drawing (a path) or a shading. */
  | 'drawing'
  /** A form XObject: embedded graphics whose text Edit PDF does not reach. */
  | 'graphics'
  /** Text that can't be removed. */
  | 'locked-text'
  /** A form field, comment or link (any annotation, shown or not). */
  | 'annotation'
  /** The page's content can't be read or is too complex. */
  | 'unreadable';

export const overlaps = (a: Rect, b: Rect) =>
  a[0] < b[2] && b[0] < a[2] && a[1] < b[3] && b[1] < a[3];

const pad = (r: Rect, by: number): Rect => [r[0] - by, r[1] - by, r[2] + by, r[3] + by];

const quadRect = (q: [number, number][]): Rect => {
  const xs = q.map((p) => p[0]);
  const ys = q.map((p) => p[1]);
  return [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)];
};

/**
 * Every annotation's rect, user space, hidden ones and pop-ups included (they still hold their
 * text). 'unreadable' when /Annots or an entry in it can't be read: redaction then can't know
 * what is under a box.
 */
export function allAnnotationRects(page: PDFPage): Rect[] | 'unreadable' {
  const ctx = page.doc.context;
  const num = (v: unknown) => (v instanceof PDFNumber ? v.asNumber() : NaN);
  try {
    const raw = page.node.get(PDFName.of('Annots'));
    if (raw === undefined) return [];
    const annots = ctx.lookup(raw);
    if (!(annots instanceof PDFArray)) return 'unreadable';
    const rects: Rect[] = [];
    for (let i = 0; i < annots.size(); i++) {
      const annot = ctx.lookup(annots.get(i));
      if (annot === undefined) continue; // a dangling reference is nothing
      if (!(annot instanceof PDFDict)) return 'unreadable';
      const rect = ctx.lookup(annot.get(PDFName.of('Rect')));
      if (!(rect instanceof PDFArray) || rect.size() !== 4) return 'unreadable';
      const n = [0, 1, 2, 3].map((k) => num(ctx.lookup(rect.get(k))));
      if (!n.every(Number.isFinite)) return 'unreadable';
      const [x1, y1, x2, y2] = n as Rect;
      rects.push([Math.min(x1, x2), Math.min(y1, y2), Math.max(x1, x2), Math.max(y1, y2)]);
    }
    return rects;
  } catch {
    return 'unreadable';
  }
}

/**
 * What is under a box (user space) on a page: the runs to remove, whole and with the runs they
 * share replacement text with, and anything that stops the text-only way.
 */
export function underBox(
  page: PDFPage,
  text: PageText,
  box: Rect,
): { runs: Run[]; blockers: Blocker[] } {
  const area = pad(box, REDACT_PAD);
  const blockers = new Set<Blocker>();
  const interp = text.interpretation;
  if (!text.content || text.refuse || interp.refuse) blockers.add('unreadable');
  if (interp.paints.some((p) => overlaps(p, area))) blockers.add('drawing');
  if (interp.forms.some((f) => overlaps(f, area))) blockers.add('graphics');
  const annots = allAnnotationRects(page);
  if (annots === 'unreadable' || annots.some((a) => overlaps(a, area))) blockers.add('annotation');
  const hit = interp.runs.filter((r) => overlaps(quadRect(r.quad), area));
  const groups = new Set(hit.flatMap((r) => (r.group === null ? [] : [r.group])));
  const hits = new Set(hit);
  const runs = interp.runs.filter((r) => hits.has(r) || (r.group !== null && groups.has(r.group)));
  if (runs.some((r) => r.refuse !== null)) blockers.add('locked-text');
  // Text with guessed widths may reach further than its box says (other readers use the font's
  // own widths), so nothing on its page can be cleared by the text-only way.
  if (interp.runs.some((r) => r.guessed)) blockers.add('locked-text');
  return { runs, blockers: [...blockers] };
}

// ---------- Pictures ----------

export interface Picture {
  width: number;
  height: number;
  /** 8-bit RGB, row by row from the top. */
  rgb: Uint8Array;
}

const ascii = (b: Uint8Array, at: number, n: number) =>
  String.fromCharCode(...b.subarray(at, at + n));

/**
 * Decode a PNG the editor made from a canvas: 8-bit RGB or RGBA, not interlaced, fully opaque.
 * Anything else is refused, so the pixels checked are exactly the pixels embedded.
 */
export function decodePicture(b: Uint8Array): Picture {
  const bad = (why: string) =>
    new PdfToolsError('invalid_input', `The picture of a redacted page is not valid (${why}).`);
  if (sniffImage(b) !== 'png') throw bad('not a PNG');
  const view = new DataView(b.buffer, b.byteOffset, b.byteLength);
  let o = 8;
  let width = 0;
  let height = 0;
  let depth = 0;
  let type = -1;
  let interlace = -1;
  const idat: Uint8Array[] = [];
  let ended = false;
  while (o + 12 <= b.length) {
    const len = view.getUint32(o);
    const name = ascii(b, o + 4, 4);
    if (o + 12 + len > b.length) throw bad('truncated');
    if (name === 'IHDR' && len >= 13) {
      width = view.getUint32(o + 8);
      height = view.getUint32(o + 12);
      depth = b[o + 16]!;
      type = b[o + 17]!;
      interlace = b[o + 20]!;
    } else if (name === 'IDAT') idat.push(b.subarray(o + 8, o + 8 + len));
    else if (name === 'IEND') {
      ended = true;
      break;
    }
    o += 12 + len;
  }
  if (!ended || idat.length === 0 || !width || !height) throw bad('incomplete');
  if (depth !== 8 || (type !== 2 && type !== 6) || interlace !== 0) throw bad('unexpected format');
  if (width * height > REDACT_LIMITS.pixels) {
    throw new PdfToolsError('too_large', 'The picture of a redacted page is too large.');
  }
  const channels = type === 6 ? 4 : 3;
  const stride = width * channels;
  const expected = (stride + 1) * height;
  const all = new Uint8Array(idat.reduce((n, d) => n + d.length, 0));
  let p = 0;
  for (const d of idat) {
    all.set(d, p);
    p += d.length;
  }
  let raw: Uint8Array;
  try {
    raw = unzlibSync(all, { out: new Uint8Array(expected) });
  } catch {
    throw bad('corrupt image data');
  }
  if (raw.length !== expected) throw bad('image data does not match its size');
  const rgb = new Uint8Array(width * height * 3);
  let prev = new Uint8Array(stride);
  let row = new Uint8Array(stride);
  for (let y = 0; y < height; y++) {
    const filter = raw[y * (stride + 1)]!;
    const line = raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1));
    for (let i = 0; i < stride; i++) {
      const a = i >= channels ? row[i - channels]! : 0;
      const up = prev[i]!;
      const c = i >= channels ? prev[i - channels]! : 0;
      let v = line[i]!;
      switch (filter) {
        case 0:
          break;
        case 1:
          v += a;
          break;
        case 2:
          v += up;
          break;
        case 3:
          v += (a + up) >> 1;
          break;
        case 4: {
          const pa = Math.abs(up - c);
          const pb = Math.abs(a - c);
          const pc = Math.abs(a + up - 2 * c);
          v += pa <= pb && pa <= pc ? a : pb <= pc ? up : c;
          break;
        }
        default:
          throw bad('unknown filter');
      }
      row[i] = v & 0xff;
    }
    for (let x = 0; x < width; x++) {
      const s = x * channels;
      if (channels === 4 && row[s + 3] !== 255) throw bad('it has transparent pixels');
      const d = (y * width + x) * 3;
      rgb[d] = row[s]!;
      rgb[d + 1] = row[s + 1]!;
      rgb[d + 2] = row[s + 2]!;
    }
    [prev, row] = [row, prev];
  }
  return { width, height, rgb };
}

/** A box as fractions of the page as displayed, from the top-left. */
export interface FractionBox {
  x: number;
  y: number;
  width: number;
  height: number;
}

/**
 * Throws unless every pixel inside every box is pure black. Box edges are rounded inwards (the
 * editor paints them rounded outwards), so at most a one-pixel edge is not checked.
 */
export function checkBlackBoxes(pic: Picture, boxes: FractionBox[]): void {
  for (const b of boxes) {
    const x1 = Math.ceil(b.x * pic.width);
    const y1 = Math.ceil(b.y * pic.height);
    const x2 = Math.min(pic.width, Math.floor((b.x + b.width) * pic.width));
    const y2 = Math.min(pic.height, Math.floor((b.y + b.height) * pic.height));
    if (x2 <= x1 || y2 <= y1) {
      throw new PdfToolsError('invalid_input', 'A redaction box is too small.');
    }
    for (let y = y1; y < y2; y++) {
      for (let x = x1; x < x2; x++) {
        const i = (y * pic.width + x) * 3;
        if (pic.rgb[i] !== 0 || pic.rgb[i + 1] !== 0 || pic.rgb[i + 2] !== 0) {
          throw new PdfToolsError(
            'invalid_input',
            'The picture of a redacted page is not black under every box, so no file was made.',
          );
        }
      }
    }
  }
}

/** Page keys kept when a page becomes a picture; everything else goes. */
const KEEP = new Set(['Type', 'Parent', 'UserUnit']);

/** The refs in a page's /Annots, as strings. */
function annotRefs(page: PDFPage): string[] {
  const raw = page.node.get(PDFName.of('Annots'));
  const list = raw instanceof PDFRef ? page.doc.context.lookup(raw) : raw;
  const out = raw instanceof PDFRef ? [String(raw)] : [];
  if (list instanceof PDFArray) {
    for (const e of list.asArray()) if (e instanceof PDFRef) out.push(String(e));
  }
  return out;
}

/**
 * Take the page's form fields out of the form: widgets that were on the page, and fields left
 * with no widgets. Throws when the form can't be walked, rather than leave a field's value.
 */
function dropFields(doc: PDFDocument, gone: Set<string>): void {
  const ctx = doc.context;
  const acro = ctx.lookup(doc.catalog.get(PDFName.of('AcroForm')));
  if (acro === undefined) return;
  const fail = () => {
    throw new PdfToolsError(
      'invalid_input',
      'This file’s form can’t be read, so its page can’t be turned into a picture safely.',
    );
  };
  if (!(acro instanceof PDFDict)) fail();
  const form = acro as PDFDict;
  // XFA holds every field's data apart from the page; viewers fall back to the form without it.
  form.delete(PDFName.of('XFA'));
  form.delete(PDFName.of('NeedsRendering'));
  let steps = 0;
  const removed = new Set<string>();
  /** Prune an array of field refs; true when the array ends up empty. */
  const prune = (arr: PDFArray, depth: number): boolean => {
    if (depth > 64) fail();
    for (let i = arr.size() - 1; i >= 0; i--) {
      if (++steps > REDACT_LIMITS.fieldNodes) fail();
      const e = arr.get(i);
      const key = e instanceof PDFRef ? String(e) : null;
      if (key && gone.has(key)) {
        arr.remove(i);
        removed.add(key);
        continue;
      }
      const node = ctx.lookup(e);
      if (!(node instanceof PDFDict)) continue;
      const kids = ctx.lookup(node.get(PDFName.of('Kids')));
      if (kids instanceof PDFArray && kids.size() > 0 && prune(kids, depth + 1)) {
        // Every widget of this field was on the page: the field (and its value) goes too.
        arr.remove(i);
        if (key) removed.add(key);
      }
    }
    return arr.size() === 0;
  };
  const fields = ctx.lookup(form.get(PDFName.of('Fields')));
  if (fields !== undefined && !(fields instanceof PDFArray)) fail();
  if (fields instanceof PDFArray) prune(fields, 0);
  const order = ctx.lookup(form.get(PDFName.of('CO')));
  if (order instanceof PDFArray) {
    for (let i = order.size() - 1; i >= 0; i--) {
      const e = order.get(i);
      if (e instanceof PDFRef && removed.has(String(e))) order.remove(i);
    }
  }
}

/** What turning a page into a picture leaves to check after saving. */
export interface PictureRemoval extends Removal {
  /** The page's old annotations: none may stay in the file. */
  oldAnnots: string[];
  /** The new content stream and image, as refs. */
  contents: string;
  image: string;
  /**
   * Every object in the file once the page was replaced (the picture's two excepted): the page
   * may reach none of them. Items drawn on it afterwards make new objects.
   */
  existing: Set<string>;
  /**
   * What the old page's resources held that no other page draws: none may stay in the file
   * (a shared or inherited resource dictionary would otherwise keep the old page's images).
   */
  leftovers: string[];
}

/**
 * The names content uses as operands (comments and strings are not uses), decoded as the
 * resources dictionary spells them. Null when the content can't be read for sure.
 */
function contentNames(content: Uint8Array): Set<string> | null {
  const tok = new Tokenizer(content);
  const out = new Set<string>();
  try {
    for (let t = tok.next(), steps = 0; t; t = tok.next()) {
      if (++steps > CONTENT_LIMITS.tokens) return null;
      if (t.type === 'name') {
        if (t.cut) return null;
        out.add(t.value);
      }
    }
  } catch {
    return null;
  }
  return out;
}

/** Whether a dictionary is a page or a page-tree node (walks stop there). */
const pageNode = (d: PDFDict) => {
  const t = d.get(PDFName.of('Type'));
  return t instanceof PDFName && (t.decodeText() === 'Page' || t.decodeText() === 'Pages');
};

/**
 * Every object reachable from `from`, not going into pages (a link to a page is not a use of
 * what the page draws). `onStream` sees each stream reached. Past the bound, everything counts
 * as reached.
 */
function reach(
  doc: PDFDocument,
  from: PDFObject[],
  seen: Set<string>,
  onStream?: (s: PDFStream) => void,
): void {
  const ctx = doc.context;
  const stack = [...from];
  let steps = 0;
  while (stack.length > 0) {
    if (++steps > 2_000_000) {
      for (const [ref] of ctx.enumerateIndirectObjects()) seen.add(String(ref));
      return;
    }
    let o = stack.pop()!;
    if (o instanceof PDFRef) {
      const key = String(o);
      if (seen.has(key)) continue;
      const next = ctx.lookup(o);
      if (next instanceof PDFDict && pageNode(next)) continue;
      seen.add(key);
      if (next === undefined) continue;
      o = next;
    }
    if (o instanceof PDFStream) {
      onStream?.(o);
      stack.push(o.dict);
    } else if (o instanceof PDFDict) {
      if (!pageNode(o)) stack.push(...o.values());
    } else if (o instanceof PDFArray) stack.push(...o.asArray());
  }
}

const unsafeShare = () =>
  new PdfToolsError(
    'invalid_input',
    'This page shares images, fonts or other parts with a page that can’t be read, so it can’t be turned into a picture safely.',
  );

/** A form XObject with no resources of its own: it uses those of the page drawing it. */
const borrows = (s: PDFStream) => {
  const sub = s.dict.get(PDFName.of('Subtype'));
  return (
    sub instanceof PDFName && sub.decodeText() === 'Form' && !s.dict.has(PDFName.of('Resources'))
  );
};

/**
 * Take out of the old page's resources (its own, a shared one, or one inherited from the page
 * tree) every entry no other page uses, so it goes from the file, and return the refs of what
 * those entries reached that must not stay. What another page names in its content, all that
 * reaches, and whatever the rest of the file links to outside the pages, stays. When it can't
 * be told whether another page uses something the old page used (its content can't be read, a
 * name can't be searched for, a form it draws borrows the page's resources), it refuses.
 */
function pruneResources(doc: PDFDocument, page: PDFPage): string[] {
  const ctx = doc.context;
  const res = page.node.Resources();
  if (!res) return [];
  const kinds = (r: PDFDict) =>
    r.entries().flatMap(([, v]) => {
      const d = ctx.lookup(v);
      return d instanceof PDFDict ? [d] : [];
    });
  // What the old page's entries reach (the dictionaries holding them excepted).
  const old = new Set<string>();
  for (const d of kinds(res)) reach(doc, d.values(), old);

  const used = new Set<string>();
  const unsure = new Set<string>();
  /** Per resource sub-dictionary: the names other pages use from it (or might). */
  const named = new Map<PDFDict, { sure: Set<string>; maybe: Set<string> }>();
  // The rest of the file: the catalog's entries other than the page tree (bookmarks, names,
  // optional content groups...).
  reach(
    doc,
    doc.catalog.entries().flatMap(([k, v]) => (k.decodeText() === 'Pages' ? [] : [v])),
    used,
  );
  for (const other of doc.getPages()) {
    if (other.node === page.node) continue;
    // Everything on the page outside its resources (annotations and their appearances...).
    reach(
      doc,
      other.node.entries().flatMap(([k, v]) => {
        const key = k.decodeText();
        return key === 'Resources' || key === 'Parent' ? [] : [v];
      }),
      used,
    );
    const r = other.node.Resources();
    if (!r) continue;
    const c = readContent(other);
    const named2 = c.content ? contentNames(c.content) : null;
    let borrowed = false;
    const sure = new Set<string>();
    const maybe = new Set<string>();
    const entries = kinds(r).flatMap((d) =>
      d.entries().map(([k, v]) => [d, k.decodeText(), v] as const),
    );
    for (const [d, name, v] of entries) {
      const use = named2 === null ? 'maybe' : named2.has(name) ? 'yes' : 'no';
      if (use === 'no') continue;
      const slot = named.get(d) ?? { sure: new Set<string>(), maybe: new Set<string>() };
      named.set(d, slot);
      (use === 'yes' ? slot.sure : slot.maybe).add(name);
      reach(doc, [v], use === 'yes' ? sure : maybe, (st) => {
        if (borrows(st)) borrowed = true;
      });
    }
    // A form that borrows the page's resources may use any of them.
    if (borrowed) {
      for (const [d, name, v] of entries) {
        const slot = named.get(d) ?? { sure: new Set<string>(), maybe: new Set<string>() };
        named.set(d, slot);
        slot.maybe.add(name);
        reach(doc, [v], maybe);
      }
    }
    for (const k of sure) used.add(k);
    for (const k of maybe) unsure.add(k);
  }

  // Refuse when something of the old page would stay only because another page might use it.
  for (const k of old) if (unsure.has(k) && !used.has(k)) throw unsafeShare();
  for (const d of kinds(res)) {
    const slot = named.get(d);
    for (const [k, v] of d.entries()) {
      const name = k.decodeText();
      if (slot?.sure.has(name)) continue;
      if (v instanceof PDFRef && used.has(String(v))) continue;
      if (slot?.maybe.has(name)) throw unsafeShare();
      d.delete(k);
    }
  }
  // The holders themselves are not leftovers: the resources dictionary (the page's own, or the
  // one it inherits from a page tree node) and its sub-dictionaries were emptied above of every
  // name no other page surely uses, and a page tree node or a form (LibreOffice gives its
  // transparency groups the page's /Resources) may still point at them. Only dictionaries the
  // loop above pruned count: any other object the page's resources reach (a stream or array
  // under some other key) is still a leftover.
  const holders = new Set<string>();
  for (let node: PDFDict | undefined = page.node; node;) {
    const raw = node.get(PDFName.of('Resources'));
    if (raw !== undefined) {
      if (raw instanceof PDFRef) holders.add(String(raw));
      break;
    }
    const parent: PDFObject | undefined = ctx.lookup(node.get(PDFName.of('Parent')));
    node = parent instanceof PDFDict ? parent : undefined;
  }
  for (const [, v] of res.entries()) {
    if (v instanceof PDFRef && ctx.lookup(v) instanceof PDFDict) holders.add(String(v));
  }
  return [...old].filter((k) => !used.has(k) && !holders.has(k));
}

/** A structure element or tree root (its /Type is optional, so its shape counts too). */
const structural = (d: PDFDict) => {
  const type = d.get(PDFName.of('Type'));
  const t = type instanceof PDFName ? type.decodeText() : '';
  return (
    t === 'StructElem' ||
    t === 'StructTreeRoot' ||
    (d.get(PDFName.of('S')) instanceof PDFName &&
      d.has(PDFName.of('P')) &&
      (d.has(PDFName.of('K')) || d.has(PDFName.of('Pg'))))
  );
};

/**
 * Replace a page with a picture of it. `hash` is the page's content hash from inspectText (the
 * page must be the one the picture was made from). The page dictionary is kept (bookmarks and
 * links to it stay valid), emptied of everything but its place in the page tree, and given the
 * picture as its only content. The structure tree goes (it describes the old content and may
 * quote its text), and so do the page's form fields.
 */
export async function replaceWithPicture(
  doc: PDFDocument,
  page: PDFPage,
  hash: string,
  png: Uint8Array,
  boxes: FractionBox[],
): Promise<PictureRemoval> {
  const content = readContent(page);
  if ((await sha256(content.content ?? new Uint8Array(0))) !== hash) {
    throw new PdfToolsError(
      'invalid_input',
      'The page changed since it was read. Open the file again.',
    );
  }
  const { width: W, height: H } = visualPage(page);
  const pic = decodePicture(png);
  const dpi = (pic.width / W) * 72;
  if (
    Math.abs(pic.width / pic.height - W / H) > 0.02 * (W / H) ||
    dpi < REDACT_LIMITS.minDpi ||
    dpi > REDACT_LIMITS.maxDpi
  ) {
    throw new PdfToolsError(
      'invalid_input',
      'The picture of a redacted page does not fit the page.',
    );
  }
  checkBlackBoxes(pic, boxes);

  const ctx = doc.context;
  const oldStreams = await Promise.all(content.streams.map((s) => sha256(s)));
  const top = page.node.get(PDFName.of('Contents'));
  const oldRefs = [...content.refs, ...(top instanceof PDFRef ? [top] : [])].map(String);
  const oldAnnots = annotRefs(page);
  dropFields(doc, new Set(oldAnnots));
  doc.catalog.delete(PDFName.of('StructTreeRoot'));
  doc.catalog.delete(PDFName.of('MarkInfo'));
  // Outline items can point into the structure tree (/SE) and so keep it, and the text it
  // quotes, in the file.
  for (const [, obj] of ctx.enumerateIndirectObjects()) {
    if (obj instanceof PDFDict && obj.has(PDFName.of('SE'))) obj.delete(PDFName.of('SE'));
  }
  const leftovers = pruneResources(doc, page);

  const image = ctx.register(
    ctx.flateStream(pic.rgb, {
      Type: 'XObject',
      Subtype: 'Image',
      Width: pic.width,
      Height: pic.height,
      ColorSpace: 'DeviceRGB',
      BitsPerComponent: 8,
    }),
  );
  const draw = new TextEncoder().encode(`q ${W} 0 0 ${H} 0 0 cm /Pic Do Q`);
  const contents = ctx.register(ctx.flateStream(draw));
  for (const key of page.node.keys()) {
    if (!KEEP.has(key.decodeText())) page.node.delete(key);
  }
  const box = ctx.obj([0, 0, W, H]);
  page.node.set(PDFName.of('MediaBox'), box);
  page.node.set(PDFName.of('CropBox'), ctx.obj([0, 0, W, H]));
  page.node.set(PDFName.of('Rotate'), PDFNumber.of(0));
  page.node.set(PDFName.of('Resources'), ctx.obj({ XObject: { Pic: image } }));
  page.node.set(PDFName.of('Contents'), contents);
  const existing = new Set<string>();
  for (const [ref] of ctx.enumerateIndirectObjects()) existing.add(String(ref));
  existing.delete(String(contents));
  existing.delete(String(image));
  return {
    removed: [],
    kept: [],
    original: content.content ?? new Uint8Array(0),
    oldStreams,
    oldRefs,
    oldAnnots,
    contents: String(contents),
    image: String(image),
    existing,
    leftovers,
  };
}

/** After saving: the page draws only its picture, and nothing of the old page is in the file. */
export function verifyPicture(out: PDFDocument, page: PDFPage, r: PictureRemoval): void {
  const fail = (why: string) => {
    throw new PdfToolsError(
      'internal',
      `Turning a page into a picture could not be verified (${why}), so no file was made.`,
    );
  };
  const ctx = out.context;
  const keys = page.node.keys().map((k) => k.decodeText());
  const allowed = new Set([...KEEP, 'MediaBox', 'CropBox', 'Rotate', 'Resources', 'Contents']);
  // pdf-lib gives a page it draws on an empty /Annots array.
  const annots = ctx.lookup(page.node.get(PDFName.of('Annots')));
  if (annots instanceof PDFArray && annots.size() === 0) allowed.add('Annots');
  if (keys.some((k) => !allowed.has(k))) fail('the page kept some of its old entries');
  // The page draws its picture (opaque, the whole page); pdf-lib may wrap it in q/Q streams,
  // and items added on top come after it. None of those streams may be old (checked below).
  const top = page.node.get(PDFName.of('Contents'));
  const list = top instanceof PDFRef ? ctx.lookup(top) : top;
  const parts = list instanceof PDFArray ? list.asArray().map(String) : [String(top)];
  if (!parts.includes(r.contents)) fail('the page does not draw its picture');
  const res = ctx.lookup(page.node.get(PDFName.of('Resources')));
  const xobjects = res instanceof PDFDict ? ctx.lookup(res.get(PDFName.of('XObject'))) : undefined;
  if (!(xobjects instanceof PDFDict) || String(xobjects.get(PDFName.of('Pic'))) !== r.image) {
    fail('the page lost its picture');
  }
  // Nothing the page draws with may be an object from before (old fonts, images, forms).
  const stack: PDFObject[] = [top!, res!];
  const seen = new Set<string>();
  while (stack.length > 0) {
    const o = stack.pop()!;
    if (o instanceof PDFRef) {
      const key = String(o);
      if (seen.has(key)) continue;
      seen.add(key);
      if (r.existing.has(key)) fail('the page still uses some of its old parts');
      const target = ctx.lookup(o);
      if (target) stack.push(target);
    } else if (o instanceof PDFDict) stack.push(...o.values());
    else if (o instanceof PDFArray) stack.push(...o.asArray());
    else if (o instanceof PDFStream) stack.push(...o.dict.values());
  }
  if (out.catalog.has(PDFName.of('StructTreeRoot'))) fail('the structure tree is still there');
  for (const [, obj] of ctx.enumerateIndirectObjects()) {
    if (obj instanceof PDFDict && structural(obj))
      fail('part of the structure tree is still there');
  }
  const refOf = (key: string) => {
    const [num, gen] = key.split(' ').map(Number);
    return PDFRef.of(num!, gen!);
  };
  if (r.leftovers.some((key) => ctx.lookup(refOf(key)) !== undefined)) {
    fail('something only the old page drew is still in the file');
  }
  for (const ref of r.oldAnnots) {
    const [num, gen] = ref.split(' ').map(Number);
    if (ctx.lookup(PDFRef.of(num!, gen!)) !== undefined) {
      fail('a form field or comment of the page is still in the file');
    }
  }
}

/** Whether an object is a PDF dictionary that names this page as its /P (for tests). */
export const onPage = (obj: PDFObject | undefined, page: PDFPage) =>
  obj instanceof PDFDict && obj.get(PDFName.of('P')) === page.ref;
