import type { PageTextInfo } from '@pdf-tools/core';
import { describe, expect, it } from 'vitest';
import { underBox } from './redact.ts';

/** A page with one link whose left edge is `gap` points right of a box ending at x = 100 pt. */
function page(
  widthPt: number,
  gap: number,
): { info: PageTextInfo; box: { x: number; y: number; width: number; height: number } } {
  const heightPt = widthPt;
  const info: PageTextInfo = {
    index: 0,
    hash: '',
    refuse: null,
    runs: [],
    graphics: [],
    drawn: [],
    annotations: [
      { x: (100 + gap) / widthPt, y: 0.4, width: 0.1, height: 0.1, kind: 'link', locked: false },
    ],
    sharedWith: [],
    fonts: [],
    boxPad: { x: 1 / widthPt, y: 1 / heightPt },
  };
  return { info, box: { x: 50 / widthPt, y: 0.4, width: 50 / widthPt, height: 0.1 } };
}

describe('underBox pads a box by one point, as core does, on any page size', () => {
  for (const width of [144, 612, 2384, 14400]) {
    it(`${width} pt wide: a link 0.5 pt away is under the box, one 1.5 pt away is not`, () => {
      const near = page(width, 0.5);
      expect(underBox(near.box, near.info).annotations).toHaveLength(1);
      const far = page(width, 1.5);
      expect(underBox(far.box, far.info).annotations).toHaveLength(0);
    });
  }
});
