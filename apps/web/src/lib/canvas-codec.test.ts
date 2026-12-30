import type { PictureTurn } from '@pdf-tools/core';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { runCanvasCall, type CanvasEnv } from './canvas-codec.ts';

/** A canvas that only keeps track of where the picture's corners are drawn. */
function tracker() {
  const seen = { size: [0, 0], corners: [] as string[] };
  let place = (x: number, y: number): [number, number] => [x, y];
  /** Like a real canvas: what is asked for last is applied to the picture first. */
  const then = (step: (x: number, y: number) => [number, number]) => {
    const before = place;
    place = (x, y) => before(...step(x, y));
  };
  const context = {
    fillRect() {},
    translate: (dx: number, dy: number) => then((x, y) => [x + dx, y + dy]),
    scale: (sx: number, sy: number) => then((x, y) => [x * sx, y * sy]),
    // Clockwise on screen, where y points down.
    rotate: (a: number) =>
      then((x, y) => [x * Math.cos(a) - y * Math.sin(a), x * Math.sin(a) + y * Math.cos(a)]),
    drawImage({ width, height }: ImageBitmap, x: number, y: number) {
      for (const [cx, cy] of [
        [0, 0],
        [width, 0],
        [0, height],
        [width, height],
      ] as const) {
        const [px, py] = place(x + cx, y + cy).map(Math.round) as [number, number];
        const [w, h] = seen.size as [number, number];
        expect([0, w]).toContain(px + 0);
        expect([0, h]).toContain(py + 0);
        seen.corners.push(`${py === 0 ? 'top' : 'bottom'} ${px === 0 ? 'left' : 'right'}`);
      }
    },
  };
  const env = {
    create: (width: number, height: number) => {
      seen.size = [width, height];
      return { getContext: () => context };
    },
    toBlob: async () => new Blob([]),
  } as unknown as CanvasEnv;
  return { seen, env };
}

afterEach(() => vi.unstubAllGlobals());

describe('runCanvasCall turns a picture as HEIF says: anticlockwise, then mirrored', () => {
  // Where the stored top left, top right, bottom left and bottom right corners end up.
  const cases: [PictureTurn, string[]][] = [
    [{ quarters: 0 }, ['top left', 'top right', 'bottom left', 'bottom right']],
    [{ quarters: 1 }, ['bottom left', 'top left', 'bottom right', 'top right']],
    [{ quarters: 2 }, ['bottom right', 'bottom left', 'top right', 'top left']],
    [{ quarters: 3 }, ['top right', 'bottom right', 'top left', 'bottom left']],
    [
      { quarters: 0, mirror: 'left-right' },
      ['top right', 'top left', 'bottom right', 'bottom left'],
    ],
    [
      { quarters: 0, mirror: 'top-bottom' },
      ['bottom left', 'bottom right', 'top left', 'top right'],
    ],
    [
      { quarters: 1, mirror: 'top-bottom' },
      ['top left', 'bottom left', 'top right', 'bottom right'],
    ],
    [
      { quarters: 3, mirror: 'top-bottom' },
      ['bottom right', 'top right', 'bottom left', 'top left'],
    ],
  ];
  it.each(cases)('%o', async (turn, corners) => {
    vi.stubGlobal('createImageBitmap', async () => ({ width: 40, height: 20, close() {} }));
    const { seen, env } = tracker();
    const bytes = new Uint8Array(1);
    await runCanvasCall(env, { method: 'decodeToJpeg', bytes, mime: '', quality: 1, turn });
    expect(seen.size).toEqual(turn.quarters % 2 ? [20, 40] : [40, 20]);
    expect(seen.corners).toEqual(corners);
  });
});
