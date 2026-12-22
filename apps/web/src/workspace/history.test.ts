import { describe, expect, it } from 'vitest';
import {
  canRedo,
  canUndo,
  current,
  downloadName,
  goTo,
  push,
  redo,
  start,
  undo,
  type History,
  type Version,
} from './history.ts';

const v = (n: number, summary = `step ${n}`) => ({ bytes: new Uint8Array(n), summary });

/** Add a version made from the current one. */
const add = (h: History, next: Version) => push(h, current(h), next);

describe('workspace history', () => {
  it('starts at the opened file', () => {
    const h = start(new Uint8Array(3), 'a.pdf');
    expect(current(h).summary).toBe('Opened a.pdf');
    expect(canUndo(h)).toBe(false);
    expect(canRedo(h)).toBe(false);
  });

  it('undoes and redoes along the list', () => {
    let h = add(add(start(new Uint8Array(1), 'a.pdf'), v(2)), v(3));
    expect(current(h).summary).toBe('step 3');
    h = undo(h);
    expect(current(h).summary).toBe('step 2');
    expect(canRedo(h)).toBe(true);
    h = redo(h);
    expect(current(h).summary).toBe('step 3');
    expect(goTo(h, 0).at).toBe(0);
    expect(goTo(h, 9)).toBe(h);
  });

  it('drops what was undone when a new change is applied', () => {
    let h = add(add(start(new Uint8Array(1), 'a.pdf'), v(2)), v(3));
    h = add(undo(undo(h)), v(4, 'other'));
    expect(h.versions.map((x) => x.summary)).toEqual(['Opened a.pdf', 'other']);
    expect(canRedo(h)).toBe(false);
  });

  it('refuses a version made from one that is no longer current', () => {
    const h = add(add(start(new Uint8Array(1), 'a.pdf'), v(2)), v(3));
    const base = current(undo(h));
    // Redone while the change was being made: its bytes don't follow from what is shown now.
    expect(push(h, base, v(4))).toBe(h);
    expect(push(undo(h), base, v(4)).versions).toHaveLength(3);
  });

  it('lets the oldest versions in between go over the budget, never the original or current', () => {
    let h = start(new Uint8Array(1), 'a.pdf');
    for (let i = 0; i < 5; i++) h = push(h, current(h), v(10, `s${i}`), 25);
    expect(h.versions.map((x) => x.summary)).toEqual(['Opened a.pdf', 's2', 's3', 's4']);
    expect(h.dropped).toBe(2);
    expect(h.at).toBe(3);
  });

  it('names the download after the opened file', () => {
    const h = start(new Uint8Array(1), 'Report.PDF');
    expect(downloadName('Report.PDF', h)).toBe('Report.PDF');
    expect(downloadName('Report.PDF', add(h, v(1)))).toBe('Report-edited.pdf');
  });
});
