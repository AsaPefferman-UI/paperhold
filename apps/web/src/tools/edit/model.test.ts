import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  type FontData,
  type LocalFont,
  resetLocalFonts,
  MAX_TRIES,
  RETRY_FAILED_MS,
  setPrepared,
} from './localFonts.ts';
import {
  type DrawnItem,
  type InPlace,
  type Item,
  keepRoutes,
  ownFontSaves,
  routeOf,
  widthInFont,
  widthInLocal,
  withoutRoute,
  removes,
  summarize,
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
      local: { state: 'unsupported' },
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

describe('routeOf with installed fonts', () => {
  const face = (postscriptName: string, family: string, style: string): FontData => ({
    postscriptName,
    family,
    fullName: `${family} ${style}`,
    style,
    blob: () => Promise.reject(new Error('not read in this test')),
  });
  const local = (postscriptName: string, family: string, chars: string): LocalFont => ({
    postscriptName,
    family,
    css: 'Paperhold local 1',
    widths: new Map([...chars].map((c) => [c, 500])),
    bytes: new ArrayBuffer(8),
  });
  beforeEach(() => {
    vi.stubGlobal('window', { queryLocalFonts: () => Promise.resolve([]) });
  });
  afterEach(() => {
    resetLocalFonts();
    vi.unstubAllGlobals();
  });

  it('asks for nothing until the user allows installed fonts', () => {
    resetLocalFonts();
    expect(routeOf(box({ text: 'Total 2' }))).toMatchObject({
      route: 'standard',
      local: { state: 'idle' },
    });
  });

  it('uses the same installed font when the original lacks a character', () => {
    resetLocalFonts({ status: 'ready', listed: [face('Georgia', 'Georgia', 'Regular')] });
    setPrepared('Georgia', local('Georgia', 'Georgia', 'Total 012'));
    expect(routeOf(box({ text: 'Total 2' }))).toMatchObject({
      route: 'installed',
      same: true,
      missing: ['2'],
      font: { family: 'Georgia' },
    });
    // Moved: still the installed font, not a standard one.
    expect(routeOf(box({ x: 0.3 }))).toMatchObject({ route: 'installed', missing: [] });
    // Restyled, or more than one line: a standard font, as the user chose another look.
    expect(routeOf(box({ bold: true }))).toMatchObject({ route: 'standard', why: 'moved' });
    expect(routeOf(box({ text: 'To\ntal 2' }))).toMatchObject({ route: 'standard', why: 'lines' });
    // A character the installed font lacks too: a standard font, saying so.
    expect(routeOf(box({ text: 'Total 3' }))).toMatchObject({
      route: 'standard',
      local: { state: 'ready' },
    });
  });

  it('draws tabs as spaces, so text with a tab can use the installed font', () => {
    resetLocalFonts({ status: 'ready', listed: [face('Georgia', 'Georgia', 'Regular')] });
    const font = local('Georgia', 'Georgia', 'Total 012');
    setPrepared('Georgia', font);
    expect(routeOf(box({ text: 'Total\t2' }))).toMatchObject({ route: 'installed' });
    expect(widthInLocal(font, '\t', 10)).toBe(widthInLocal(font, '    ', 10));
  });

  it('tries a font again after a passing failure, but not after a refusal', () => {
    vi.useFakeTimers();
    try {
      resetLocalFonts({ status: 'ready', listed: [face('Georgia', 'Georgia', 'Regular')] });
      setPrepared('Georgia', { state: 'refused', reason: 'failed', at: Date.now() });
      expect(routeOf(box({ text: 'Total 2' }))).toMatchObject({
        local: { state: 'refused', reason: 'failed' },
      });
      vi.advanceTimersByTime(RETRY_FAILED_MS);
      expect(routeOf(box({ text: 'Total 2' }))).toMatchObject({ local: { state: 'loading' } });
      setPrepared('Georgia', { state: 'refused', reason: 'restricted' });
      vi.advanceTimersByTime(RETRY_FAILED_MS * 10);
      expect(routeOf(box({ text: 'Total 2' }))).toMatchObject({
        local: { state: 'refused', reason: 'restricted' },
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it('stops trying a font again after it fails MAX_TRIES times', async () => {
    vi.useFakeTimers();
    try {
      // The font can't be read (its blob rejects), so every try fails.
      resetLocalFonts({ status: 'ready', listed: [face('Georgia', 'Georgia', 'Regular')] });
      for (let i = 1; i <= MAX_TRIES; i++) {
        expect(routeOf(box({ text: 'Total 2' }))).toMatchObject({ local: { state: 'loading' } });
        await vi.advanceTimersByTimeAsync(0);
        const reason = i < MAX_TRIES ? 'failed' : 'gave-up';
        expect(routeOf(box({ text: 'Total 2' }))).toMatchObject({
          local: { state: 'refused', reason },
        });
        await vi.advanceTimersByTimeAsync(RETRY_FAILED_MS);
      }
      await vi.advanceTimersByTimeAsync(RETRY_FAILED_MS * 10);
      expect(routeOf(box({ text: 'Total 2' }))).toMatchObject({
        local: { state: 'refused', reason: 'gave-up' },
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it('matches a subset font by its name, then a metric-compatible stand-in in the same style', () => {
    const fonts = [
      face('Arial-BoldMT', 'Arial', 'Bold'),
      face('ArialMT', 'Arial', 'Regular'),
      face('Arial-BlackMT', 'Arial Black', 'Regular'),
    ];
    resetLocalFonts({ status: 'ready', listed: fonts });
    setPrepared('Arial-BoldMT', local('Arial-BoldMT', 'Arial', 'Total 2'));
    const bold = { ...made, bold: true };
    const helvetica = { ...inPlace, fontName: 'ABCDEF+Helvetica-Bold', made: bold };
    expect(routeOf(box({ text: 'Total 2', bold: true, inPlace: helvetica }))).toMatchObject({
      route: 'installed',
      same: false,
      font: { postscriptName: 'Arial-BoldMT' },
    });
    const arial = { ...inPlace, fontName: 'QWERTY+Arial-BoldMT', made: bold };
    expect(routeOf(box({ text: 'Total 2', bold: true, inPlace: arial }))).toMatchObject({
      route: 'installed',
      same: true,
    });
    const unknown = { ...inPlace, fontName: 'ABCDEF+Gotham-Book' };
    expect(routeOf(box({ text: 'Total 2', inPlace: unknown }))).toMatchObject({
      route: 'standard',
      local: { state: 'none' },
    });
  });

  it('measures text in the installed font', () => {
    expect(widthInLocal(local('X', 'X', 'ab'), 'abz', 10)).toBeCloseTo(10);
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

describe('summarize', () => {
  const box = { x: 0.1, y: 0.1, width: 0.2, height: 0.1, color: '#ffffff' };
  it('names one item, counts several, and never calls a cover a removal', () => {
    const mark = { id: 1, page: 0, kind: 'highlight' as const, ...box };
    const cover = { id: 2, page: 3, kind: 'cover' as const, ...box };
    expect(summarize([mark])).toBe('Added Highlight, page 1');
    expect(summarize([{ ...mark, page: 2 }, mark, cover])).toBe(
      'Added 2 items, pages 1, 3; Covered area, page 4 (covers, does not remove)',
    );
  });

  it('says what was taken out, and counts an edited line once', () => {
    const run = { id: 1, page: 1, kind: 'removeText' as const, hash: 'h', runs: [3] };
    const removed = { ...run, label: 'Secret', removed: [] };
    const redact = { id: 2, page: 2, kind: 'redact' as const, hash: 'h', ...box };
    const pictured = { ...redact, id: 3, page: 4, picture: true };
    expect(summarize([removed])).toBe('Removed text, page 2');
    expect(summarize([redact, pictured])).toBe(
      'Redacted area, pages 3, 5 (page 5 turned into a picture)',
    );
    const line = {
      id: 4,
      page: 1,
      kind: 'text' as const,
      text: 'New words',
      inPlace: { removal: 1 },
    } as unknown as Parameters<typeof summarize>[0][number];
    expect(summarize([removed, line])).toBe('Edited text, page 2');
    expect(removes([redact])).toBe(true);
    expect(removes([{ id: 5, page: 0, kind: 'cover' as const, ...box }])).toBe(false);
  });
});
