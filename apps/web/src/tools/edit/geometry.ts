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
  tick: { width: 0.04, height: 0.03 },
  cross: { width: 0.04, height: 0.03 },
  redact: { width: 0.3, height: 0.03 },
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

export interface Box {
  x: number;
  y: number;
  width: number;
  height: number;
}

/** The box an item takes on the page. Text needs its drawn size, measured on screen. */
export function itemBox(it: DrawnItem, textSize = { width: 0, height: 0 }): Box {
  if (it.kind === 'line') {
    const x = Math.min(it.x1, it.x2);
    const y = Math.min(it.y1, it.y2);
    return { x, y, width: Math.abs(it.x2 - it.x1), height: Math.abs(it.y2 - it.y1) };
  }
  if (it.kind === 'text') return { x: it.x, y: it.y, ...textSize };
  return { x: it.x, y: it.y, width: it.width, height: it.height };
}

/** How far a group of items can move together and all stay on the page. */
export function moveLimits(items: DrawnItem[]) {
  let minX = -Infinity;
  let maxX = Infinity;
  let minY = -Infinity;
  let maxY = Infinity;
  for (const it of items) {
    const b = itemBox(it);
    // Text keeps its top-left on the page (as dragPatch does); everything else its whole box.
    const right = it.kind === 'text' ? 0.99 : 1 - b.width;
    const bottom = it.kind === 'text' ? 0.99 : 1 - b.height;
    minX = Math.max(minX, -b.x);
    maxX = Math.min(maxX, right - b.x);
    minY = Math.max(minY, -b.y);
    maxY = Math.min(maxY, bottom - b.y);
  }
  return { minX, maxX, minY, maxY };
}

/** How close (page fraction) an edge or middle must come to a guide to snap to it. */
export const SNAP = 0.006;

/**
 * Snap a box being moved by (dx, dy) so its left, middle or right comes onto one of `xs`, and
 * its top, middle or bottom onto one of `ys`, when within `tol`. Returns the snapped move and
 * the guides it snapped to.
 */
export function snapMove(box: Box, dx: number, dy: number, xs: number[], ys: number[], tol = SNAP) {
  const near = (edges: number[], lines: number[]) => {
    let best: { d: number; line: number } | null = null;
    for (const e of edges) {
      for (const line of lines) {
        const d = line - e;
        if (Math.abs(d) <= tol && (!best || Math.abs(d) < Math.abs(best.d))) best = { d, line };
      }
    }
    return best;
  };
  const x = box.x + dx;
  const y = box.y + dy;
  const sx = near([x, x + box.width / 2, x + box.width], xs);
  const sy = near([y, y + box.height / 2, y + box.height], ys);
  return {
    dx: dx + (sx?.d ?? 0),
    dy: dy + (sy?.d ?? 0),
    gx: sx?.line ?? null,
    gy: sy?.line ?? null,
  };
}

/** Lines to snap to: the page's middle, and the edges and middles of other boxes. */
export function guides(boxes: Box[]) {
  const xs = [0.5];
  const ys = [0.5];
  for (const b of boxes) {
    xs.push(b.x, b.x + b.width / 2, b.x + b.width);
    ys.push(b.y, b.y + b.height / 2, b.y + b.height);
  }
  return { xs, ys };
}

/** The smallest box holding all of `boxes` (at least one). */
export function union(boxes: Box[]): Box {
  const x = Math.min(...boxes.map((b) => b.x));
  const y = Math.min(...boxes.map((b) => b.y));
  return {
    x,
    y,
    width: Math.max(...boxes.map((b) => b.x + b.width)) - x,
    height: Math.max(...boxes.map((b) => b.y + b.height)) - y,
  };
}
