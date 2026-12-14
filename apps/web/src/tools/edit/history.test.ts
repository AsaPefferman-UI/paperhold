import { describe, expect, it } from 'vitest';
import { EMPTY_HISTORY, reducer, type History } from './history.ts';
import type { Item } from './model.ts';

const rect = (id: number, x = 0.1): Item => ({
  id,
  page: 0,
  kind: 'cover',
  x,
  y: 0.1,
  width: 0.2,
  height: 0.1,
  color: '#ffffff',
});

const run = (h: History, ...actions: Parameters<typeof reducer>[1][]) => actions.reduce(reducer, h);

describe('edit history', () => {
  it('loads restored items with nothing to undo', () => {
    const h = run(
      EMPTY_HISTORY,
      { type: 'add', items: [rect(1)] },
      { type: 'load', items: [rect(2)] },
    );
    expect(h.present.map((i) => i.id)).toEqual([2]);
    expect(run(h, { type: 'undo' }).present.map((i) => i.id)).toEqual([2]);
  });

  it('undoes and redoes additions', () => {
    const h = run(
      EMPTY_HISTORY,
      { type: 'add', items: [rect(1)] },
      { type: 'add', items: [rect(2)] },
    );
    expect(h.present.map((i) => i.id)).toEqual([1, 2]);
    const u = run(h, { type: 'undo' });
    expect(u.present.map((i) => i.id)).toEqual([1]);
    expect(run(u, { type: 'redo' }).present.map((i) => i.id)).toEqual([1, 2]);
  });

  it('adds several items as one step', () => {
    const h = run(EMPTY_HISTORY, { type: 'add', items: [rect(1), rect(2)] }, { type: 'undo' });
    expect(h.present).toEqual([]);
  });

  it('skips a checkpoint with no change after it', () => {
    const h = run(
      EMPTY_HISTORY,
      { type: 'add', items: [rect(1)] },
      { type: 'checkpoint' },
      { type: 'checkpoint' },
      { type: 'undo' },
    );
    expect(h.present).toEqual([]);
  });

  it('live updates after a checkpoint undo as one step', () => {
    const h = run(
      EMPTY_HISTORY,
      { type: 'add', items: [rect(1)] },
      { type: 'checkpoint' },
      { type: 'update', id: 1, patch: { x: 0.2 }, record: false },
      { type: 'update', id: 1, patch: { x: 0.3 }, record: false },
    );
    expect((h.present[0] as { x: number }).x).toBe(0.3);
    expect((run(h, { type: 'undo' }).present[0] as { x: number }).x).toBe(0.1);
  });

  it('a new change clears redo', () => {
    const h = run(
      EMPTY_HISTORY,
      { type: 'add', items: [rect(1)] },
      { type: 'undo' },
      { type: 'add', items: [rect(2)] },
    );
    expect(h.future).toEqual([]);
  });

  it('keeps at most 200 steps', () => {
    let h = EMPTY_HISTORY;
    for (let i = 1; i <= 250; i++) h = reducer(h, { type: 'add', items: [rect(i)] });
    expect(h.past.length).toBe(200);
  });

  it('orders items to front and back', () => {
    const h = run(EMPTY_HISTORY, { type: 'add', items: [rect(1), rect(2), rect(3)] });
    expect(run(h, { type: 'order', id: 1, to: 'front' }).present.map((i) => i.id)).toEqual([
      2, 3, 1,
    ]);
    expect(run(h, { type: 'order', id: 3, to: 'back' }).present.map((i) => i.id)).toEqual([
      3, 1, 2,
    ]);
  });

  it('changes or removes several items as one undo step', () => {
    let h = run(EMPTY_HISTORY, { type: 'add', items: [rect(1), rect(2), rect(3)] });
    h = run(h, {
      type: 'patchMany',
      patches: [
        { id: 1, patch: { x: 0.5 } },
        { id: 3, patch: { x: 0.6 } },
      ],
      record: true,
    });
    expect(h.present.map((i) => (i.kind === 'cover' ? i.x : 0))).toEqual([0.5, 0.1, 0.6]);
    h = run(h, { type: 'removeMany', ids: [1, 2] });
    expect(h.present.map((i) => i.id)).toEqual([3]);
    h = run(h, { type: 'undo' });
    expect(h.present.map((i) => i.id)).toEqual([1, 2, 3]);
    h = run(h, { type: 'undo' });
    expect(h.present.map((i) => (i.kind === 'cover' ? i.x : 0))).toEqual([0.1, 0.1, 0.1]);
  });
});
