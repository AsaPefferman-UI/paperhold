// test/helpers' proofOf renders pages with removals as the editor's proof does (PR #61 review 14
// nit), so a core test can't pass where the app would refuse.
import { PDFDocument, StandardFonts, rgb } from 'pdf-lib';
import { describe, expect, it } from 'vitest';
import { proofOf, renderedDifference } from './helpers.ts';

async function page(shape: boolean): Promise<Uint8Array> {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const p = doc.addPage([612, 792]);
  p.drawText('Kept line', { x: 72, y: 700, size: 24, font });
  if (shape) p.drawRectangle({ x: 300, y: 300, width: 40, height: 40, color: rgb(0.8, 0, 0) });
  return doc.save();
}

describe('proofOf: the editor’s pixel step on pages with removals', () => {
  const box = { x: 0.5, y: 0.1, width: 0.1, height: 0.05 };
  it('refuses a drawing lost outside the removed runs', async () => {
    const [a, b] = [await page(true), await page(false)];
    expect(await renderedDifference(a, b, 0, [box])).toBeGreaterThan(1000);
    expect(await proofOf(a, b, new Map([[0, [box]]]))).toMatch(/page 1: \d+ pixels differ/);
  });
  it('masks the removed runs’ boxes', async () => {
    const [a, b] = [await page(true), await page(false)];
    const over = { x: 290 / 612, y: (792 - 350) / 792, width: 60 / 612, height: 60 / 792 };
    expect(await renderedDifference(a, b, 0, [over])).toBe(0);
  });
  it('passes the same page', async () => {
    const a = await page(true);
    expect(await proofOf(a, a, new Map([[0, [box]]]))).toBe(null);
  });
});
