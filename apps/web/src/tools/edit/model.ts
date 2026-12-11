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

export type Removal = Extract<EditItem, { kind: 'removeText' }>;
/** Made when saving, from the page's redaction boxes; never an item in the editor. */
type PagePicture = Extract<EditItem, { kind: 'redactPage' }>;
export type Drawn = Exclude<EditItem, Removal | PagePicture>;
/**
 * Something drawn on the page. Editor only, not sent to the op: `fit`, for text replacing
 * existing text, how wide the replaced text was, as a fraction of the page width; `picture`, on
 * a redaction box, that its page is turned into a picture when saved.
 */
export type DrawnItem = Drawn & { id: number; fit?: number; picture?: boolean };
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
 */
const shifts = new Map<string, number>();
export function baselineShift(font: FontFamily, bold: boolean, italic: boolean): number {
  const key = `${font} ${bold} ${italic}`;
  let shift = shifts.get(key);
  if (shift === undefined) {
    shift = 0;
    const g = document.createElement('canvas').getContext('2d');
    if (g) {
      g.font = `${italic ? 'italic ' : ''}${bold ? '700 ' : ''}100px ${FAMILIES[font]}`;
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
  return copy as EditItem;
}

export const short = (text: string) => (text.length > 30 ? `${text.slice(0, 30)}…` : text);

/** Short name of an item for lists, buttons and announcements. */
export function describe(item: Item): string {
  if (item.kind === 'text') return `Text “${short(item.text.split('\n')[0]!.trim())}”`;
  if (item.kind === 'removeText') return `Removed text “${short(item.label)}”`;
  return labelOf(item.kind);
}

/** Position a box given in page fractions. */
export const boxStyle = (b: { x: number; y: number; width: number; height: number }) => ({
  left: `${b.x * 100}%`,
  top: `${b.y * 100}%`,
  width: `${b.width * 100}%`,
  height: `${b.height * 100}%`,
});
