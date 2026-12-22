// What the editor works on: the items placed on pages, and small helpers shared by its parts.
import {
  LINE_HEIGHT,
  TEXT_ASCENT,
  type EditItem,
  type FontFamily,
  type TextRun,
  type TextRunReason,
} from '@pdf-tools/core';
import type { PageBox } from '../../lib/thumbnails.ts';
import { type LocalFont, localFontFor, type LocalLookup } from './localFonts.ts';

export type Removal = Extract<EditItem, { kind: 'removeText' }>;
/** Made when saving, from the page's redaction boxes; never an item in the editor. */
type PagePicture = Extract<EditItem, { kind: 'redactPage' }>;
/** Made when saving, from an Edit text box (see `ownFontSaves`); never an item in the editor. */
type Rewrite = Extract<EditItem, { kind: 'rewriteText' }>;
export type Drawn = Exclude<EditItem, Removal | PagePicture | Rewrite>;
/**
 * Something drawn on the page. Editor only, not sent to the op: `fit`, for text replacing
 * existing text, how wide the replaced text was, as a fraction of the page width; `picture`, on
 * a redaction box, that its page is turned into a picture when saved.
 */
export type DrawnItem = Drawn & {
  id: number;
  fit?: number;
  picture?: boolean;
  /** Edit text (ADR 0010): the line this text box was made from, and its font in the file. */
  inPlace?: InPlace;
  /** Horizontal scaling in percent, when the user chose Squeeze to fit (routes 1 and 2). */
  squeeze?: number;
};

/**
 * A text box made by Edit text from one line. While it keeps the line's place and style and
 * the line's own font can show every character, it is saved by rewriting that line in its font
 * (route 1); otherwise by removing the line and drawing the box in an installed font (route 2,
 * when allowed and one matches) or a standard font (route 3).
 */
export interface InPlace {
  run: number;
  hash: string;
  /** Id of the removal item made with it. */
  removal: number;
  /** The words the line had, as pdf.js read them. */
  label: string;
  /** The font's name in the file, and what it can show (each character's width in 1/1000 em). */
  fontName: string;
  chars: string;
  widths: number[];
  /** The line's size as drawn (pt) and horizontal scaling. */
  ptSize: number;
  scale: number;
  /** Character spacing, and word spacing where it applies to the space, in em. */
  charSpacing: number;
  wordSpacing: number;
  /** The text box as made: route 1 needs it unchanged. */
  made: {
    x: number;
    y: number;
    size: number;
    font: FontFamily;
    bold: boolean;
    italic: boolean;
    color: string;
  };
}

type TextItem = Extract<DrawnItem, { kind: 'text' }>;

/** Characters of `text` the line's own font can't show. */
export function missingInFont(inPlace: InPlace, text: string): string[] {
  const have = new Set(inPlace.chars);
  return [...new Set([...text].filter((c) => !have.has(c)))];
}

/** Whether the box still has the font and style it was made with. */
const sameStyle = (item: TextItem, m: InPlace['made']) =>
  item.font === m.font && item.bold === m.bold && item.italic === m.italic;
/** Whether the box still has the place and style it was made with. */
const untouched = (item: TextItem, m: InPlace['made']) =>
  sameStyle(item, m) &&
  item.x === m.x &&
  item.y === m.y &&
  item.size === m.size &&
  item.color === m.color;

export type Route =
  | { route: 'original' }
  | {
      /** Route 2: an installed font, the same as the line's (`same`) or a stand-in for it. */
      route: 'installed';
      font: LocalFont;
      same: boolean;
      /** Why not the line's own font: what it lacks (or nothing, when the box was moved). */
      missing: string[];
    }
  | {
      route: 'standard';
      why: 'moved' | 'lines' | 'missing';
      missing: string[];
      /** Where installed fonts stand, to say why none is used. */
      local: LocalLookup;
    };

/**
 * How an Edit text box will be saved: in the line's own font ('original'), in an installed font
 * ('installed') or a standard font ('standard') with the line removed, and why. Null for other
 * text boxes. Asking may start getting an installed font ready (see `localFontFor`).
 */
export function routeOf(item: Item): Route | null {
  if (item.kind !== 'text' || !item.inPlace) return null;
  const { made } = item.inPlace;
  const lines = item.text.includes('\n');
  const missing = missingInFont(item.inPlace, item.text);
  const kept = untouched(item, made);
  if (kept && !lines && missing.length === 0) return { route: 'original' };
  const local: LocalLookup =
    sameStyle(item, made) && !lines
      ? localFontFor(item.inPlace.fontName, made.bold, made.italic)
      : { state: 'none' };
  // Tabs are drawn as four spaces, as the op does.
  const drawn = item.text.replace(/\t/g, '    ');
  if (local.state === 'ready' && [...drawn].every((c) => local.font.widths.has(c))) {
    return { route: 'installed', font: local.font, same: local.same, missing };
  }
  const why = !kept ? 'moved' : lines ? 'lines' : 'missing';
  return { route: 'standard', why, missing: why === 'missing' ? missing : [], local };
}

/**
 * The Edit text boxes that will be saved in their line's own font, by the id of the removal
 * made with each: those become one rewriteText item, sent in place of the box and the removal.
 * `unchanged` boxes still have the line's words, so neither is sent and the line stays as it is.
 */
export function ownFontSaves(items: Item[], picturePages: Set<number>) {
  const boxes = new Map<number, TextItem & { inPlace: InPlace }>();
  const unchanged = new Set<number>();
  for (const it of items) {
    if (it.kind !== 'text' || !it.inPlace || picturePages.has(it.page)) continue;
    if (routeOf(it)?.route !== 'original') continue;
    boxes.set(it.inPlace.removal, it as TextItem & { inPlace: InPlace });
    if (it.text === it.inPlace.label && !it.squeeze) unchanged.add(it.inPlace.removal);
  }
  const ids = new Set([...boxes.values()].map((b) => b.id));
  /** Whether an item is replaced by a rewrite (or by nothing, when unchanged). */
  const replaced = (it: Item) =>
    (it.kind === 'removeText' && boxes.has(it.id)) || (it.kind === 'text' && ids.has(it.id));
  const rewrites: EditItem[] = [...boxes]
    .filter(([removal]) => !unchanged.has(removal))
    .map(([, b]) => ({
      kind: 'rewriteText',
      page: b.page,
      hash: b.inPlace.hash,
      run: b.inPlace.run,
      text: b.text,
      ...(b.squeeze ? { squeeze: b.squeeze } : {}),
    }));
  return { replaced, rewrites, unchanged };
}

/** A copy of a drawn item without its tie to a line in the file (pasted or duplicated). */
export function withoutRoute<T extends DrawnItem>(item: T): T {
  if (item.kind !== 'text' || (!item.inPlace && item.squeeze === undefined)) return item;
  const copy = { ...item };
  delete copy.inPlace;
  delete copy.squeeze;
  return copy;
}

/**
 * Edit text boxes keep their tie to a line only while that line's removal is still there, on the
 * same page, and no earlier box claims it: Keep, delete or paste otherwise turn the box into a
 * plain standard-font box. Returns `items` itself when nothing changes.
 */
export function keepRoutes(items: Item[]): Item[] {
  const removals = new Map(
    items.flatMap((it) => (it.kind === 'removeText' ? [[it.id, it] as const] : [])),
  );
  const claimed = new Set<number>();
  let changed = false;
  const out = items.map((it) => {
    if (it.kind !== 'text' || (!it.inPlace && it.squeeze === undefined)) return it;
    const r = it.inPlace ? removals.get(it.inPlace.removal) : undefined;
    if (
      it.inPlace &&
      r &&
      r.page === it.page &&
      r.runs.length === 1 &&
      r.runs[0] === it.inPlace.run &&
      !claimed.has(r.id)
    ) {
      claimed.add(r.id);
      return it;
    }
    changed = true;
    return withoutRoute(it);
  });
  return changed ? out : items;
}

/** Width of `text` in an installed font at `size` points (before any squeeze). */
export function widthInLocal(font: LocalFont, text: string, size: number): number {
  let w = 0;
  for (const c of text.replace(/\t/g, '    ')) w += font.widths.get(c) ?? 0;
  return (w / 1000) * size;
}

/** Width of `text` in the line's own font, in points (before any squeeze). */
export function widthInFont(inPlace: InPlace, text: string): number {
  let w = 0;
  const list = [...inPlace.chars];
  for (const c of text) {
    w += (inPlace.widths[list.indexOf(c)] ?? 0) / 1000 + inPlace.charSpacing;
    if (c === ' ') w += inPlace.wordSpacing;
  }
  return w * inPlace.ptSize * inPlace.scale;
}
/** Text already on the page, marked for removal (one run, or a group removed together). */
export type RemovalItem = Removal & { id: number; label: string; removed: TextRun[] };
export type Item = DrawnItem | RemovalItem;
export type Kind = Drawn['kind'];
export const isDrawn = (it: Item): it is DrawnItem => it.kind !== 'removeText';
export type Patch = Partial<Record<string, unknown>>;

export const KINDS: { kind: Kind; label: string }[] = [
  { kind: 'text', label: 'Text' },
  { kind: 'image', label: 'Image' },
  { kind: 'rectangle', label: 'Rectangle' },
  { kind: 'ellipse', label: 'Ellipse' },
  { kind: 'line', label: 'Line' },
  { kind: 'highlight', label: 'Highlight' },
  { kind: 'cover', label: 'Cover' },
  { kind: 'tick', label: 'Tick' },
  { kind: 'cross', label: 'Cross' },
  { kind: 'redact', label: 'Redact area' },
];
/** Close screen stand-ins for the standard PDF fonts, for the preview only. */
export const FAMILIES = {
  sans: 'Helvetica, Arial, sans-serif',
  serif: '"Times New Roman", Times, serif',
  mono: '"Courier New", Courier, monospace',
} as const;
export const labelOf = (k: Kind) => KINDS.find((x) => x.kind === k)!.label;

/** Why a run can't be removed, after “This text can’t be removed: ”. */
export const REASONS: Record<TextRunReason, string> = {
  'type3-font': 'it is drawn with a picture font (Type 3).',
  'vertical-text': 'it is vertical text.',
  'font-encoding': 'its font is encoded in a way Paperhold can’t read yet.',
  'missing-font': 'its font is missing from the file.',
  'clipping-text': 'it is used as a clipping shape for other content.',
  'actual-text':
    'it carries replacement text for screen readers and search that would be left behind.',
  'tagged-alt-text':
    'the document’s accessibility tags describe it, and that description would stay.',
  'bad-matrix': 'it is placed in a way Paperhold can’t read.',
  'outside-text-object': 'it is written in a way Paperhold can’t read.',
  malformed: 'this page’s content is damaged.',
  'inline-image': 'this page has an embedded picture Paperhold can’t read past.',
  'too-complex': 'this page is too complex.',
  'content-filter': 'this page’s content is compressed in a way Paperhold can’t read.',
  'no-content': 'this page has no content.',
  'conflicting-versions':
    'this file has two versions of some of its parts, and PDF readers may not agree on which one is shown.',
};

/**
 * How far to move preview text so its first baseline lands where the op puts it (TEXT_ASCENT
 * below the top), in ems. CSS puts it half the leading plus the screen font's ascent below.
 * `css` is the CSS font family drawn with, when not the standard font's stand-in.
 */
const shifts = new Map<string, number>();
export function baselineShift(
  font: FontFamily,
  bold: boolean,
  italic: boolean,
  css: string = FAMILIES[font],
): number {
  const key = `${font} ${bold} ${italic} ${css}`;
  let shift = shifts.get(key);
  if (shift === undefined) {
    shift = 0;
    const g = document.createElement('canvas').getContext('2d');
    if (g) {
      g.font = `${italic ? 'italic ' : ''}${bold ? '700 ' : ''}100px ${css}`;
      const m = g.measureText('Hg');
      const ascent = m.fontBoundingBoxAscent / 100;
      const descent = m.fontBoundingBoxDescent / 100;
      if (ascent > 0 && descent >= 0) {
        shift = TEXT_ASCENT[font] - ((LINE_HEIGHT - ascent - descent) / 2 + ascent);
      }
    }
    shifts.set(key, shift);
  }
  return shift;
}

export const overlaps = (a: PageBox, b: PageBox) =>
  a.x < b.x + b.width && b.x < a.x + a.width && a.y < b.y + b.height && b.y < a.y + a.height;

export const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));
export const round = (v: number) => Math.round(v * 1000) / 1000;
/** Smallest width or height of a box, as a fraction of the page. */
export const MIN = 0.01;

export function withoutId(item: Item): EditItem {
  if (item.kind === 'removeText') {
    return { kind: 'removeText', page: item.page, hash: item.hash, runs: item.runs };
  }
  const copy: Partial<DrawnItem> = { ...item };
  delete copy.id;
  delete copy.fit;
  delete copy.picture;
  delete copy.inPlace;
  delete copy.squeeze;
  return copy as EditItem;
}

export const short = (text: string) => (text.length > 30 ? `${text.slice(0, 30)}…` : text);

/** Short name of an item for lists, buttons and announcements. */
export function describe(item: Item): string {
  if (item.kind === 'text') return `Text “${short(item.text.split('\n')[0]!.trim())}”`;
  if (item.kind === 'removeText') return `Removed text “${short(item.label)}”`;
  return labelOf(item.kind);
}

const pagesOf = (items: Item[]) => {
  const pages = [...new Set(items.map((it) => it.page + 1))].sort((a, b) => a - b);
  return `${pages.length === 1 ? 'page' : 'pages'} ${pages.join(', ')}`;
};

/** What a set of items did, for the workspace's list of changes. */
export function summarize(items: Item[]): string {
  // An edited line is a text box plus the removal of the line it replaces: one change.
  const rewrites = items.filter((it) => it.kind === 'text' && it.inPlace);
  const replaced = new Set(
    rewrites.flatMap((it) => (it.kind === 'text' && it.inPlace ? [it.inPlace.removal] : [])),
  );
  const removals = items.filter((it) => it.kind === 'removeText' && !replaced.has(it.id));
  const redactions = items.filter((it) => it.kind === 'redact');
  const pictured = redactions.filter((it) => it.kind === 'redact' && it.picture);
  const covers = items.filter((it) => it.kind === 'cover');
  const added = items.filter(
    (it) =>
      it.kind !== 'cover' &&
      it.kind !== 'redact' &&
      it.kind !== 'removeText' &&
      !(it.kind === 'text' && it.inPlace),
  );
  return [
    added.length === 1 && `Added ${describe(added[0]!)}, ${pagesOf(added)}`,
    added.length > 1 && `Added ${added.length} items, ${pagesOf(added)}`,
    rewrites.length > 0 && `Edited text, ${pagesOf(rewrites)}`,
    removals.length > 0 && `Removed text, ${pagesOf(removals)}`,
    redactions.length > 0 &&
      `Redacted area, ${pagesOf(redactions)}${
        pictured.length > 0 ? ` (${pagesOf(pictured)} turned into a picture)` : ''
      }`,
    // Never worded as a removal (ADR 0008).
    covers.length > 0 && `Covered area, ${pagesOf(covers)} (covers, does not remove)`,
  ]
    .filter(Boolean)
    .join('; ');
}

/** Whether the items take anything out of the page: removed or edited text, or a redaction. */
export const removes = (items: Item[]) =>
  items.some((it) => it.kind === 'removeText' || it.kind === 'redact');

/** Position a box given in page fractions. */
export const boxStyle = (b: { x: number; y: number; width: number; height: number }) => ({
  left: `${b.x * 100}%`,
  top: `${b.y * 100}%`,
  width: `${b.width * 100}%`,
  height: `${b.height * 100}%`,
});
