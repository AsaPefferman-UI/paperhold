import { describe, expect, it } from 'vitest';
import {
  type DrawnItem,
  type InPlace,
  type Item,
  keepRoutes,
  ownFontSaves,
  routeOf,
  widthInFont,
  withoutRoute,
} from './model.ts';

const made = {
  x: 0.1,
  y: 0.2,
  size: 12,
  font: 'sans',
  bold: false,
  italic: false,
  color: '#000000',
} as const;
const inPlace: InPlace = {
  run: 7,
  hash: 'a'.repeat(64),
  removal: 1,
  label: 'Total 10',
  fontName: 'Georgia',
  chars: 'Tota l10😀',
  widths: [600, 500, 300, 500, 250, 250, 500, 500, 1000],
  ptSize: 10,
  scale: 1,
  charSpacing: 0,
  wordSpacing: 0,
  made,
};
const box = (over: Partial<Extract<DrawnItem, { kind: 'text' }>> = {}): Item => ({
  id: 2,
  page: 0,
  kind: 'text',
  text: 'Total 01',
  ...made,
  inPlace,
  ...over,
});
const removal: Item = {
  id: 1,
  page: 0,
  kind: 'removeText',
  hash: inPlace.hash,
  runs: [7],
  label: 'Total 10',
  removed: [],
};

describe('routeOf', () => {
  it('keeps the line’s font while the box is untouched and every character is there', () => {
    expect(routeOf(box())).toEqual({ route: 'original' });
  });
  it('falls back to a standard font, saying why', () => {
    expect(routeOf(box({ text: 'Total 2' }))).toEqual({
      route: 'standard',
      why: 'missing',
      missing: ['2'],
    });
    expect(routeOf(box({ text: 'To\ntal' }))).toMatchObject({ route: 'standard', why: 'lines' });
    expect(routeOf(box({ x: 0.2 }))).toMatchObject({ route: 'standard', why: 'moved' });
    expect(routeOf(box({ bold: true }))).toMatchObject({ route: 'standard', why: 'moved' });
  });
  it('is null for other items', () => {
    expect(routeOf(box({ inPlace: undefined }))).toBeNull();
    expect(routeOf(removal)).toBeNull();
  });
});

describe('widthInFont', () => {
  it('adds the font’s widths, counting a character outside the BMP once', () => {
    expect(widthInFont(inPlace, 'To')).toBeCloseTo(((600 + 500) / 1000) * 10);
    expect(widthInFont(inPlace, '😀')).toBeCloseTo(10);
  });
  it('adds character spacing to every character and word spacing to spaces', () => {
    const spaced = { ...inPlace, charSpacing: 0.1, wordSpacing: 0.2 };
    // T, space and l: 0.6 + 0.25 + 0.25 em, plus 0.1 em each and 0.2 em for the space.
    expect(widthInFont(spaced, 'T l')).toBeCloseTo(16);
  });
});

describe('ownFontSaves', () => {
  it('sends one rewrite in place of the box and its removal', () => {
    const own = ownFontSaves([removal, box({ squeeze: 95 })], new Set());
    expect(own.replaced(removal)).toBe(true);
    expect(own.rewrites).toEqual([
      { kind: 'rewriteText', page: 0, hash: inPlace.hash, run: 7, text: 'Total 01', squeeze: 95 },
    ]);
  });
  it('sends nothing when the words did not change', () => {
    const own = ownFontSaves([removal, box({ text: 'Total 10' })], new Set());
    expect(own.rewrites).toEqual([]);
    expect(own.unchanged.has(1)).toBe(true);
    expect(own.replaced(removal)).toBe(true);
  });
  it('leaves standard-font boxes and pages turned into pictures alone', () => {
    expect(ownFontSaves([removal, box({ text: 'Total 2' })], new Set()).rewrites).toEqual([]);
    const pictured = ownFontSaves([removal, box()], new Set([0]));
    expect(pictured.rewrites).toEqual([]);
    expect(pictured.replaced(removal)).toBe(false);
  });
});

describe('keepRoutes', () => {
  it('keeps the tie while the removal is there', () => {
    const items = [removal, box()];
    expect(keepRoutes(items)).toBe(items);
  });
  it('drops it, and any squeeze, when the line is kept', () => {
    const [b] = keepRoutes([box({ squeeze: 95 })]);
    expect(b).not.toHaveProperty('inPlace');
    expect(b).not.toHaveProperty('squeeze');
  });
  it('drops it from a copy on another page, and from a second box for the same line', () => {
    const out = keepRoutes([removal, box(), box({ id: 3, page: 1 }), box({ id: 4 })]);
    expect(out.map((it) => 'inPlace' in it)).toEqual([false, true, false, false]);
  });
  it('withoutRoute strips the tie from a pasted copy', () => {
    expect(withoutRoute(box({ squeeze: 95 }) as DrawnItem)).not.toHaveProperty('inPlace');
  });
});
