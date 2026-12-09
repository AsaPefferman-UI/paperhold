import { describe, expect, it } from 'vitest';
import { boxFrom, dragPatch, placement } from './geometry.ts';
import type { DrawnItem } from './model.ts';

const rect: DrawnItem = {
  id: 1,
  page: 0,
  kind: 'cover',
  x: 0.2,
  y: 0.2,
  width: 0.4,
  height: 0.2,
  color: '#ffffff',
};

describe('placement', () => {
  it('centres a clicked box on the point, inside the page', () => {
    expect(placement('rectangle', { x: 0.5, y: 0.5 }, { x: 0.5, y: 0.5 }, false, 792)).toEqual({
      x: 0.35,
      y: 0.42,
    });
    // Near the edge it is pushed back in.
    expect(placement('cover', { x: 0.99, y: 0.01 }, { x: 0.99, y: 0.01 }, false, 792)).toEqual({
      x: 0.6,
      y: 0,
    });
  });

  it('draws a box from corner to corner in either direction', () => {
    expect(placement('cover', { x: 0.6, y: 0.5 }, { x: 0.2, y: 0.3 }, true, 792)).toEqual({
      x: 0.2,
      y: 0.3,
      width: 0.4,
      height: 0.2,
    });
  });

  it('keeps a drawn box at least the minimum size', () => {
    expect(boxFrom({ x: 0.5, y: 0.5 }, { x: 0.5, y: 0.5 })).toMatchObject({
      width: 0.01,
      height: 0.01,
    });
  });

  it('puts the middle of the first text line on the click', () => {
    const p = placement('text', { x: 0.3, y: 0.5 }, { x: 0.3, y: 0.5 }, false, 792);
    expect(p.x).toBe(0.3);
    expect(p.y as number).toBeLessThan(0.5);
    expect(0.5 - (p.y as number)).toBeCloseTo((14 * 1.2) / 2 / 792, 3);
  });

  it('draws a line from where the drag starts to where it ends', () => {
    expect(placement('line', { x: 0.1, y: 0.2 }, { x: 0.7, y: 0.9 }, true, 792)).toEqual({
      x1: 0.1,
      y1: 0.2,
      x2: 0.7,
      y2: 0.9,
    });
  });
});

describe('dragPatch', () => {
  it('moves a box without leaving the page', () => {
    expect(dragPatch(rect, 'move', 0.9, -0.5)).toEqual({ x: 0.6, y: 0 });
  });

  it('resizes from the left edge, keeping the right edge', () => {
    expect(dragPatch(rect, 'w', -0.1, 0)).toEqual({ x: 0.1, y: 0.2, width: 0.5, height: 0.2 });
  });

  it('resizes from a corner, never below the minimum size', () => {
    expect(dragPatch(rect, 'ne', 0.1, 0.5)).toEqual({ x: 0.2, y: 0.39, width: 0.5, height: 0.01 });
  });

  it('moves one end of a line', () => {
    const line: DrawnItem = {
      id: 2,
      page: 0,
      kind: 'line',
      x1: 0.1,
      y1: 0.1,
      x2: 0.5,
      y2: 0.5,
      stroke: '#000000',
      strokeWidth: 2,
    };
    expect(dragPatch(line, 'start', 0.1, 0)).toEqual({ x1: 0.2, y1: 0.1 });
    expect(dragPatch(line, 'end', 0, 0.1)).toEqual({ x2: 0.5, y2: 0.6 });
  });

  it('grows text in proportion to the drag', () => {
    const text: DrawnItem = {
      id: 3,
      page: 0,
      kind: 'text',
      x: 0.1,
      y: 0.1,
      text: 'Hi',
      font: 'sans',
      bold: false,
      italic: false,
      size: 12,
      color: '#000000',
    };
    // Dragging down by the text's own height doubles it.
    expect(dragPatch(text, 'size', 0, 0.02, 0.02)).toEqual({ size: 24 });
  });
});
