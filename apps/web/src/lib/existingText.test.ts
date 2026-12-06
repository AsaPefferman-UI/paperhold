import type { TextRun } from '@pdf-tools/core';
import { describe, expect, it } from 'vitest';
import {
  isDuplicate,
  labelRuns,
  overlapShare,
  remainingCopies,
  removalSet,
  removedText,
  removedWords,
  type SeenText,
} from './existingText.ts';

const run = (
  id: number,
  x: number,
  y: number,
  over: Partial<TextRun> = {},
  width = 0.2,
  height = 0.02,
): TextRun => ({
  id,
  box: { x, y, width, height },
  quad: [],
  angle: 0,
  size: 12,
  family: 'sans',
  bold: false,
  italic: false,
  color: '#000000',
  hidden: false,
  editable: true,
  replaceable: true,
  group: null,
  ...over,
});

/** A pdf.js item at a point, keyed by its text and where it is drawn. */
const seen = (str: string, x: number, y: number, at = `${x},${y}`): SeenText => ({
  str,
  x,
  y,
  key: `${str}@${at}`,
});

describe('overlapShare and isDuplicate', () => {
  it('measures overlap against the smaller box', () => {
    expect(overlapShare(run(1, 0, 0).box, run(2, 0.1, 0).box)).toBeCloseTo(0.5);
    expect(overlapShare(run(1, 0, 0).box, run(2, 0.5, 0).box)).toBe(0);
    expect(overlapShare(run(1, 0, 0, {}, 0, 0).box, run(2, 0, 0).box)).toBe(0);
  });

  it('treats the same words drawn 0.3 pt apart as one, but not a run with itself', () => {
    const a = run(1, 0.1, 0.1);
    expect(isDuplicate(a, run(2, 0.1005, 0.1))).toBe(true);
    expect(isDuplicate(a, a)).toBe(false);
    // A much taller box in the same place is not a copy.
    expect(isDuplicate(a, run(3, 0.1, 0.1, {}, 0.2, 0.1))).toBe(false);
  });
});

describe('labelRuns', () => {
  it('labels each run from the items inside it, smallest box first', () => {
    const runs = [run(1, 0, 0.1, {}, 0.6), run(2, 0.05, 0.1)];
    const out = labelRuns(runs, [seen('inner', 0.1, 0.11), seen('outer', 0.5, 0.11)]);
    expect(out.map((l) => [l.run.id, l.label])).toEqual([
      [1, 'outer'],
      [2, 'inner'],
    ]);
  });

  it('keeps two chains on one line apart', () => {
    const out = labelRuns(
      [run(1, 0.1, 0.1, {}, 0.1), run(2, 0.3, 0.1, {}, 0.1)],
      [seen('left', 0.15, 0.11), seen('right', 0.35, 0.11)],
    );
    expect(out.map((l) => l.label)).toEqual(['left', 'right']);
  });

  it('lists a copy drawn over a labelled run with the same label (fake bold)', () => {
    // pdf.js gives both items to one run; the other copy must still be listed.
    const runs = [run(1, 0.1, 0.1), run(2, 0.1005, 0.1)];
    const out = labelRuns(runs, [seen('BOLD', 0.2, 0.11, 'a'), seen('BOLD', 0.2005, 0.11, 'b')]);
    expect(out.map((l) => [l.run.id, l.label])).toEqual([
      [1, 'BOLD'],
      [2, 'BOLD'],
    ]);
  });

  it('gives an item just below a line to its own run, not to the line', () => {
    // A hidden copy 10 pt lower: its middle is within the slack of the line above.
    const runs = [run(1, 0.1, 0.1), run(2, 0.1, 0.1215)];
    const out = labelRuns(runs, [seen('top', 0.2, 0.11), seen('copy', 0.2, 0.1225)]);
    expect(out.map((l) => [l.run.id, l.label])).toEqual([
      [1, 'top'],
      [2, 'copy'],
    ]);
  });

  it('labels a page of 20,000 runs quickly (no scan of every run per item)', () => {
    const runs = Array.from({ length: 20_000 }, (_, i) =>
      run(i, (i % 100) / 100, Math.floor(i / 100) / 200, {}, 0.009, 0.004),
    );
    // Half the runs have an item; the rest look for a copy to borrow a label from.
    const items = runs
      .filter((_, i) => i % 2 === 0)
      .map((r) => seen(`w${r.id}`, r.box.x + 0.004, r.box.y + 0.002));
    const t0 = performance.now();
    const out = labelRuns(runs, items);
    expect(performance.now() - t0).toBeLessThan(3000);
    expect(out).toHaveLength(10_000);
  });

  it('leaves out runs pdf.js reads nothing in', () => {
    expect(labelRuns([run(1, 0.1, 0.1)], [seen('far', 0.9, 0.9)])).toEqual([]);
  });
});

describe('removalSet', () => {
  it('takes the group and every copy drawn over the run', () => {
    const runs = [
      run(1, 0.1, 0.1, { group: 1 }),
      run(2, 0.5, 0.5, { group: 1 }),
      run(3, 0.5005, 0.5),
      run(4, 0.8, 0.8),
    ];
    const set = removalSet(runs, runs[0]!);
    expect(set.runs.map((r) => r.id)).toEqual([1, 2, 3]);
    expect(set.blocked).toBeUndefined();
  });

  it('reports a copy that can’t be removed', () => {
    const runs = [run(1, 0.1, 0.1), run(2, 0.1005, 0.1, { editable: 'type3-font' })];
    expect(removalSet(runs, runs[0]!).blocked?.id).toBe(2);
  });
});

describe('removedText', () => {
  const removed = [run(1, 0.1, 0.1)];
  const before = [seen('SECRET', 0.2, 0.11), seen('keep', 0.2, 0.5)];

  it('passes when the removed item is gone and the rest stays', () => {
    expect(removedText(before, [seen('keep', 0.2, 0.5)], removed)).toEqual({
      ok: true,
      expected: 1,
    });
  });

  it('fails on a doctored result that still draws the removed item', () => {
    expect(removedText(before, before, removed).ok).toBe(false);
  });

  it('fails when a copy of the item drawn the same way survives elsewhere on the list', () => {
    // A fake-bold copy pdf.js gave to the removed run: both must go.
    const twice = [seen('BOLD', 0.2, 0.11, 'a'), seen('BOLD', 0.2005, 0.11, 'b')];
    expect(removedText(twice, [twice[1]!], removed).ok).toBe(false);
    expect(removedText(twice, [], removed).ok).toBe(true);
  });

  it('leaves an item just outside the removed run to the kept run that holds it', () => {
    // A hidden copy 10 pt below the removed line: within slack of it, inside its own run.
    const copy = run(2, 0.1, 0.1215);
    const items = [seen('SECRET', 0.2, 0.11), seen('SECRET', 0.2, 0.1225, 'low')];
    expect(removedText(items, [items[1]!], removed, [removed[0]!, copy]).ok).toBe(true);
    // Judged against the removed run alone, the copy would look like removed text left behind.
    expect(removedText(items, [items[1]!], removed).ok).toBe(false);
  });

  it('allows new text, such as a replacement, in the removed box', () => {
    expect(removedText(before, [seen('NEW', 0.2, 0.11), before[1]!], removed).ok).toBe(true);
  });

  it('allows an identical item that was drawn outside the removed run before', () => {
    const same = [seen('x', 0.2, 0.11, 'p'), seen('x', 0.9, 0.9, 'p')];
    expect(removedText(same, [same[1]!], removed).ok).toBe(true);
  });
});

describe('removedWords and remainingCopies', () => {
  const removed = [run(1, 0.1, 0.1)];
  const before = [
    seen('VISIBLESECRET', 0.2, 0.11),
    seen('to', 0.25, 0.11),
    seen('the VISIBLESECRET line', 0.2, 0.5),
  ];

  it('takes the words read in the removed runs, of 3 characters or more', () => {
    expect(removedWords(before, removed)).toEqual(['visiblesecret']);
  });

  it('counts copies drawn before the edit, anywhere on the page', () => {
    // A hidden OCR copy 10 pt lower survives the removal of the visible run.
    const after = [before[2]!];
    expect(remainingCopies(before, after, removedWords(before, removed))).toBe(1);
  });

  it('ignores new text that happens to match, such as a replacement', () => {
    expect(
      remainingCopies(before, [seen('VISIBLESECRET', 0.2, 0.11, 'new')], ['visiblesecret']),
    ).toBe(0);
    expect(remainingCopies(before, before, [])).toBe(0);
  });
});
