import type { TextRun } from '@pdf-tools/core';
import { describe, expect, it } from 'vitest';
import {
  copiesOf,
  isDuplicate,
  labelRuns,
  matchedRuns,
  matchItems,
  phraseRuns,
  readAhead,
  lineOf,
  readingOrder,
  overlapShare,
  textUnder,
  remainingCopies,
  removalSet,
  removedText,
  removedWords,
  significantWords,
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
  inPlace: 'mixed-line',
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

  it('finds a copy of a run too wide for the grid', () => {
    const runs = [run(1, 0, 0.5, {}, 1), run(2, 0.001, 0.5, {}, 0.999), run(3, 0, 0.7, {}, 1)];
    expect(removalSet(runs, runs[0]!).runs.map((r) => r.id)).toEqual([1, 2]);
  });

  it('keeps the answer for a run, so asking on every render costs nothing', () => {
    const runs = [run(1, 0.1, 0.1, { group: 1 }), run(2, 0.5, 0.5, { group: 1 })];
    expect(removalSet(runs, runs[1]!)).toBe(removalSet(runs, runs[1]!));
  });

  it('takes a group of 20,000 runs in linear time', () => {
    // Pre-merge check regression: one 19,991-run /ActualText group took 2.7 s per call, on
    // the main thread, on every render while one of its runs was selected.
    const n = 20_000;
    const row = (i: number) => run(i, i / n, 0.5, { group: 1 }, 0.004, 0.01);
    const grid = (i: number) =>
      run(i, (i % 200) / 200, Math.floor(i / 200) / 100, { group: 1 }, 0.004, 0.01);
    for (const make of [row, grid]) {
      const runs = Array.from({ length: n }, (_, i) => make(i));
      // A copy outside the group, drawn over one of its runs, goes too; one apart does not.
      runs.push(run(n, runs[777]!.box.x + 0.0001, runs[777]!.box.y, {}, 0.004, 0.01));
      runs.push(run(n + 1, 0.5, 2, {}, 0.004, 0.01));
      const t0 = performance.now();
      const set = removalSet(runs, runs[n - 1]!);
      expect(performance.now() - t0).toBeLessThan(500);
      expect(set.runs).toHaveLength(n + 1);
      expect(set.runs.at(-1)!.id).toBe(n);
    }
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
    seen('Account 4711 VISIBLESECRET', 0.2, 0.11),
    seen('to', 0.25, 0.11),
    seen('the VISIBLESECRET line, Account 4711', 0.2, 0.5),
  ];

  it('takes the significant words of each removed item: 4+ letters or 2+ digits', () => {
    expect(removedWords(before, removed)).toEqual([['account', '4711', 'visiblesecret']]);
    expect(significantWords('The cat with 7 lives, from 1999 onward')).toEqual([
      'lives',
      '1999',
      'onward',
    ]);
  });

  it('counts a phrase whose words are all still on the page, drawn before the edit', () => {
    const after = [before[2]!];
    expect(remainingCopies(before, after, removedWords(before, removed))).toBe(1);
  });

  it('finds a hidden OCR copy split into one item per word (review regression)', () => {
    const ocr = ['Account', '4711', 'VISIBLESECRET'].map((w, i) => seen(w, 0.2 + i * 0.05, 0.3));
    const all = [before[0]!, ...ocr];
    expect(remainingCopies(all, ocr, removedWords(all, removed, [removed[0]!]))).toBe(1);
  });

  it('does not count a phrase only part of which is left', () => {
    const after = [seen('Account', 0.2, 0.5)];
    expect(remainingCopies([...before, after[0]!], after, removedWords(before, removed))).toBe(0);
  });

  it('ignores new text the user added that happens to match, such as a replacement', () => {
    const phrases = removedWords(before, removed);
    const added = ['Account 4711 VISIBLESECRET'];
    expect(
      remainingCopies(
        before,
        [seen('Account 4711 VISIBLESECRET', 0.2, 0.11, 'new')],
        phrases,
        added,
      ),
    ).toBe(0);
    expect(remainingCopies(before, before, [])).toBe(0);
  });

  it('counts new text the user did not add (review 3b: shown only in the saved file)', () => {
    const phrases = removedWords(before, removed);
    const hidden = [seen('Account 4711 VISIBLESECRET', 0.2, 0.6, 'new')];
    expect(remainingCopies(before, hidden, phrases)).toBe(1);
    expect(remainingCopies(before, hidden, phrases, ['Something else'])).toBe(1);
  });
});

describe('lineOf', () => {
  const pt = { width: 612, height: 792 };
  // Boxes 0.02 of the page tall (about 16 pt), 0.1 wide (61 pt); 12 pt text.
  const at = (id: number, x: number, y: number, over: Partial<TextRun> = {}) =>
    run(id, x, y, over, 0.1, 0.02);
  const ids = (rs: TextRun[]) => rs.map((r) => r.id);

  it('joins runs on one baseline with small gaps, in reading order', () => {
    const runs = [at(3, 0.32, 0.5), at(1, 0.1, 0.5), at(2, 0.21, 0.5), at(9, 0.1, 0.6)];
    expect(ids(lineOf(runs, runs[2]!, pt))).toEqual([1, 2, 3]);
    expect(ids(lineOf(runs, runs[3]!, pt))).toEqual([9]);
  });

  it('stops at a gap wider than two ems: a second column', () => {
    const runs = [at(1, 0.1, 0.5), at(2, 0.21, 0.5), at(3, 0.6, 0.5)];
    expect(ids(lineOf(runs, runs[0]!, pt))).toEqual([1, 2]);
    expect(ids(lineOf(runs, runs[2]!, pt))).toEqual([3]);
  });

  it('leaves out a superscript and text at another angle', () => {
    const runs = [
      at(1, 0.1, 0.5),
      at(2, 0.205, 0.49, { size: 7 }),
      at(3, 0.21, 0.5, { angle: 90 }),
      at(4, 0.21, 0.5),
    ];
    expect(ids(lineOf(runs, runs[0]!, pt))).toEqual([1, 4]);
  });

  it('follows a rotated baseline', () => {
    // Text going up the page (90°): each run starts above the last, at the same x.
    const up = (id: number, y: number) => ({
      ...at(id, 0.5, y, { angle: 90 }),
      quad: [
        [0.5, y],
        [0.5, y - 0.07],
        [0.48, y - 0.07],
        [0.48, y],
      ] as [number, number][],
    });
    const runs = [up(1, 0.8), up(2, 0.72), up(3, 0.4), up(4, 0.64)];
    expect(ids(lineOf(runs, runs[1]!, pt))).toEqual([1, 2, 4]);
  });
});

describe('readingOrder', () => {
  it('sorts by line, then left to right', () => {
    const r = [run(1, 0.5, 0.2), run(2, 0.1, 0.205), run(3, 0.1, 0.4)];
    expect(readingOrder(r).map((x) => x.id)).toEqual([2, 1, 3]);
  });
});

describe('matchItems', () => {
  const items = ['Account number: 1234567890', 'Name', 'Jane', 'Q.', 'Public', 'other'].map(
    (str, i) => seen(str, 0.1, 0.1 * (i + 1)),
  );

  it('finds words inside an item, ignoring case and spacing', () => {
    expect(matchItems(items, 'number:   1234567890')).toEqual([0]);
    expect(matchItems(items, 'ACCOUNT')).toEqual([0]);
  });

  it('finds words split over consecutive items (one per word, as OCR layers are)', () => {
    expect(matchItems(items, 'jane q. public')).toEqual([2, 3, 4]);
  });

  it('finds nothing for an empty or absent query', () => {
    expect(matchItems(items, '  ')).toEqual([]);
    expect(matchItems(items, 'nowhere')).toEqual([]);
  });
});

describe('matchedRuns', () => {
  it('returns each run holding a match once, in reading order', () => {
    const runs = [run(1, 0.1, 0.3), run(2, 0.1, 0.1)];
    const s = [seen('Jane', 0.15, 0.31), seen('Public', 0.2, 0.31), seen('Head', 0.15, 0.11)];
    expect(matchedRuns(runs, { page: 0, seen: s, hits: [0, 1, 2] }).map((r) => r.id)).toEqual([
      2, 1,
    ]);
    // An item outside every run matches no run.
    expect(matchedRuns(runs, { page: 0, seen: [seen('x', 0.9, 0.9)], hits: [0] })).toEqual([]);
  });
});

describe('phrases with no word long enough to search for alone', () => {
  const all = [run(1, 0.1, 0.1)];
  const inside = (...strs: string[]) => strs.map((s, i) => seen(s, 0.2, 0.11, `k${i}`));
  const page = (...strs: string[]) => strs.map((s, i) => seen(s, 0.5, 0.5, `p${i}`));

  it('are looked for whole, however pdf.js splits them', () => {
    expect(removedWords(inside('Ann Lee'), all)).toEqual([['ann lee']]);
    expect(removedWords(inside('Ann', 'Lee'), all)).toEqual([['ann lee']]);
    // Also next to text that has longer words.
    expect(removedWords(inside('Ann Lee', 'Secret plan'), all)).toEqual([
      ['ann lee'],
      ['secret', 'plan'],
    ]);
    const phrases = [['ann lee']];
    expect(copiesOf([], page('Signed: Ann', 'Lee, 3 May'), phrases)).toEqual(phrases);
    expect(copiesOf([], page('Lee and Ann', 'Joann Leeds'), phrases)).toEqual([]);
  });

  it('leave out a lone short word beside others, and what is on every page', () => {
    expect(removedWords(inside('Bob'), all)).toEqual([['bob']]);
    expect(removedWords(inside('Secret', 'new', 'plan'), all)).toEqual([['secret'], ['plan']]);
    expect(removedWords(inside('of the', '7', 'a'), all)).toEqual([]);
  });

  it('are found among the runs of a page', () => {
    const labeled = [
      { run: run(1, 0.1, 0.1), label: 'By Ann Lee' },
      { run: run(2, 0.1, 0.2), label: 'Ann' },
    ];
    expect(phraseRuns(labeled, [['ann lee']]).map((l) => l.run.id)).toEqual([1]);
  });
});

describe('copiesOf', () => {
  it('names the phrases still readable in text that was there before', () => {
    const before = [seen('Secret plan', 0.1, 0.1), seen('Other words', 0.1, 0.2)];
    expect(copiesOf(before, before, [['secret', 'plan'], ['missing']])).toEqual([
      ['secret', 'plan'],
    ]);
    // New text with the same words counts, unless the user added it (a replacement).
    const fresh = [seen('Secret plan', 0.5, 0.5, 'new')];
    expect(copiesOf(before, fresh, [['secret', 'plan']])).toEqual([['secret', 'plan']]);
    expect(copiesOf(before, fresh, [['secret', 'plan']], ['Secret plan'])).toEqual([]);
  });
});

describe('phraseRuns', () => {
  it('picks the runs holding every word of a phrase', () => {
    const l = (id: number, label: string) => ({ run: run(id, 0, 0), label });
    const labeled = [l(1, 'Secret plan here'), l(2, 'plan'), l(3, 'The SECRET, PLAN!')];
    expect(phraseRuns(labeled, [['secret', 'plan']]).map((x) => x.run.id)).toEqual([1, 3]);
    expect(phraseRuns(labeled, [[]])).toEqual([]);
  });
});

describe('textUnder', () => {
  /** A fake pdf.js document: one 612 x 792 page with these text items (user space). */
  const doc = (items: { str: string; transform: number[]; width: number; height: number }[]) =>
    ({
      getPage: async () => ({
        getViewport: () => ({
          width: 612,
          height: 792,
          convertToViewportPoint: (x: number, y: number) => [x, 792 - y],
        }),
        getTextContent: async () => ({ items }),
        cleanup: () => {},
      }),
    }) as unknown as Parameters<typeof textUnder>[0];
  const item = (str: string, x: number, y: number, width = 60) => ({
    str,
    transform: [14, 0, 0, 14, x, y],
    width,
    height: 14,
  });
  // A box over x 300..400, y 690..720 (user space), as a top-down fraction.
  const box = { x: 300 / 612, y: (792 - 720) / 792, width: 100 / 612, height: 30 / 792 };

  it('finds text that reaches into a box, by pdf.js’s geometry', async () => {
    expect(await textUnder(doc([item('SECRET', 280, 700)]), 1, [box])).toEqual(['SECRET']);
  });

  it('ignores text beside or above the box', async () => {
    const d = doc([item('left', 200, 700, 90), item('above', 300, 740), item('below', 300, 650)]);
    expect(await textUnder(d, 1, [box])).toEqual([]);
  });

  it('counts text it can’t place', async () => {
    const d = doc([{ str: 'x', transform: [NaN, 0, 0, 14, 0, 0], width: 5, height: 14 }]);
    expect(await textUnder(d, 1, [box])).toEqual(['x']);
  });
});

describe('readAhead', () => {
  /** Reads that finish when told to, recording how many were in flight at most. */
  function reads() {
    const started: number[] = [];
    const finish = new Map<number, (v: string) => void>();
    let inFlight = 0;
    let most = 0;
    const read = (n: number) => {
      started.push(n);
      most = Math.max(most, ++inFlight);
      return new Promise<string>((resolve) =>
        finish.set(n, (v) => {
          inFlight--;
          resolve(v);
        }),
      );
    };
    return { started, finish, read, most: () => most };
  }
  const tick = () => new Promise((r) => setTimeout(r, 0));

  it('yields in order, keeping up to `ahead` reads in flight', async () => {
    const r = reads();
    const out: [number, string][] = [];
    const done = (async () => {
      for await (const pair of readAhead([0, 1, 2, 3, 4, 5], r.read, 3)) out.push(pair);
    })();
    await tick();
    expect(r.started).toEqual([0, 1, 2]);
    // Later pages finishing first change nothing about the order.
    r.finish.get(2)!('c');
    r.finish.get(1)!('b');
    await tick();
    expect(out).toEqual([]);
    r.finish.get(0)!('a');
    await tick();
    expect(out).toEqual([
      [0, 'a'],
      [1, 'b'],
      [2, 'c'],
    ]);
    for (const n of [3, 4, 5]) r.finish.get(n)!(String(n));
    await done;
    expect(out.map(([n]) => n)).toEqual([0, 1, 2, 3, 4, 5]);
    expect(r.most()).toBe(3);
  });

  it('stops starting reads when the caller stops, and ignores later failures', async () => {
    const started: number[] = [];
    const read = async (n: number) => {
      started.push(n);
      await tick();
      if (n > 0) throw new Error(`page ${n}`);
      return n;
    };
    for await (const [n] of readAhead(range(100), read, 4)) {
      expect(n).toBe(0);
      break;
    }
    await tick();
    await tick();
    expect(started).toEqual([0, 1, 2, 3]);
  });

  it('passes a failure on in its turn', async () => {
    const read = async (n: number) => {
      if (n === 2) throw new Error('page 2');
      return n;
    };
    const seen: number[] = [];
    await expect(
      (async () => {
        for await (const [n] of readAhead(range(6), read, 4)) seen.push(n);
      })(),
    ).rejects.toThrow('page 2');
    expect(seen).toEqual([0, 1]);
  });
});

const range = (n: number) => Array.from({ length: n }, (_, i) => i);
