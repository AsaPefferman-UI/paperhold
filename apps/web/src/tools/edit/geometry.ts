// Where an item goes when placed or dragged with a pointer. Positions are fractions of the page
// as displayed, measured from the top-left; font sizes are in points.
import { EDIT_LIMITS, LINE_HEIGHT } from '@pdf-tools/core';
import { clamp, MIN, round, type DrawnItem, type Kind, type Patch } from './model.ts';

export interface Point {
  x: number;
  y: number;
}

/** Size of a new box when it is placed with a click rather than drawn. */
export const DEFAULT_SIZE: Partial<Record<Kind, { width: number; height: number }>> = {
  rectangle: { width: 0.3, height: 0.16 },
  ellipse: { width: 0.3, height: 0.16 },
  highlight: { width: 0.4, height: 0.04 },
  cover: { width: 0.4, height: 0.1 },
};
/** Length of a new line placed with a click. */
const LINE_LENGTH = 0.4;
/** Default size of new text, in points. */
export const TEXT_SIZE = 14;

/** A drag from `a` to `b` as a box, inside the page and at least MIN in each direction. */
export function boxFrom(a: Point, b: Point) {
  const x = clamp(Math.min(a.x, b.x), 0, 1 - MIN);
  const y = clamp(Math.min(a.y, b.y), 0, 1 - MIN);
  return {
    x: round(x),
    y: round(y),
    width: round(clamp(Math.abs(b.x - a.x), MIN, 1 - x)),
    height: round(clamp(Math.abs(b.y - a.y), MIN, 1 - y)),
  };
}

/**
 * The position (and size) of a new item placed at `a` with a click, or drawn from `a` to `b`
 * with a drag. `pageHeight` is the page height in points, to centre text on the click.
 */
export function placement(
  kind: Kind,
  a: Point,
  b: Point,
  drawn: boolean,
  pageHeight: number,
): Patch {
  switch (kind) {
    case 'text': {
      // The click marks the middle of the first line.
      const half = (TEXT_SIZE * LINE_HEIGHT) / 2 / pageHeight;
      return { x: round(clamp(a.x, 0, 0.99)), y: round(clamp(a.y - half, 0, 0.99)) };
    }
    case 'line': {
      if (drawn) {
        return {
          x1: round(clamp(a.x, 0, 1)),
          y1: round(clamp(a.y, 0, 1)),
          x2: round(clamp(b.x, 0, 1)),
          y2: round(clamp(b.y, 0, 1)),
        };
      }
      const x1 = clamp(a.x - LINE_LENGTH / 2, 0, 1 - LINE_LENGTH);
      const y = round(clamp(a.y, 0, 1));
      return { x1: round(x1), y1: y, x2: round(x1 + LINE_LENGTH), y2: y };
    }
    case 'image':
      return {};
    default: {
      if (drawn) return boxFrom(a, b);
      const size = DEFAULT_SIZE[kind]!;
      return {
        x: round(clamp(a.x - size.width / 2, 0, 1 - size.width)),
        y: round(clamp(a.y - size.height / 2, 0, 1 - size.height)),
      };
    }
  }
}

/** What a pointer drag changes: the whole item, one side or corner, a line end, or text size. */
export type DragMode =
  'move' | 'n' | 's' | 'e' | 'w' | 'ne' | 'nw' | 'se' | 'sw' | 'start' | 'end' | 'size';
export const BOX_HANDLES = ['nw', 'n', 'ne', 'e', 'se', 's', 'sw', 'w'] as const;

/**
 * The change for a drag of (dx, dy), in page fractions, from the item as it was when the drag
 * started. `grow` is the item's height in fractions of the page, for resizing text.
 */
export function dragPatch(o: DrawnItem, mode: DragMode, dx: number, dy: number, grow = 0): Patch {
  if (o.kind === 'line') {
    const p1 = { x1: round(clamp(o.x1 + dx, 0, 1)), y1: round(clamp(o.y1 + dy, 0, 1)) };
    const p2 = { x2: round(clamp(o.x2 + dx, 0, 1)), y2: round(clamp(o.y2 + dy, 0, 1)) };
    if (mode === 'start') return p1;
    if (mode === 'end') return p2;
    return { ...p1, ...p2 };
  }
  if (o.kind === 'text') {
    if (mode === 'size') {
      // Dragging the corner down by the text's own height doubles its size.
      const factor = grow > 0 ? (grow + dy) / grow : 1;
      return {
        size: clamp(
          Math.round(o.size * factor * 2) / 2,
          EDIT_LIMITS.minFontSize,
          EDIT_LIMITS.maxFontSize,
        ),
      };
    }
    return { x: round(clamp(o.x + dx, 0, 0.99)), y: round(clamp(o.y + dy, 0, 0.99)) };
  }
  if (mode === 'move') {
    return {
      x: round(clamp(o.x + dx, 0, 1 - o.width)),
      y: round(clamp(o.y + dy, 0, 1 - o.height)),
    };
  }
  let { x, y, width, height } = o;
  if (mode.includes('w')) {
    x = clamp(o.x + dx, 0, o.x + o.width - MIN);
    width = o.x + o.width - x;
  }
  if (mode.includes('e')) width = clamp(o.width + dx, MIN, 1 - o.x);
  if (mode.includes('n')) {
    y = clamp(o.y + dy, 0, o.y + o.height - MIN);
    height = o.y + o.height - y;
  }
  if (mode.includes('s')) height = clamp(o.height + dy, MIN, 1 - o.y);
  return { x: round(x), y: round(y), width: round(width), height: round(height) };
}
