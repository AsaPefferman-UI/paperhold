// Text widths in the standard PDF fonts, with no PDF library (UI-safe), from a table generated
// from pdf-lib's metrics (scripts/gen-metrics.ts). A unit test checks it against pdf-lib.
import { CHARS, WIDTHS } from './metrics-data.ts';
import type { FontFamily } from './ops/edit.ts';

const tables = new Map<string, Map<string, number>>();

function table(font: 'sans' | 'serif', style: number): Map<string, number> {
  const key = `${font}${style}`;
  let t = tables.get(key);
  if (!t) {
    const widths = WIDTHS[font][style]!.split(' ').map((w) => Number.parseInt(w, 36));
    t = new Map([...CHARS].map((c, i) => [c, widths[i]!]));
    tables.set(key, t);
  }
  return t;
}

/**
 * Width in points of the widest line of `text` drawn by the edit op (tabs are four spaces).
 * Characters the fonts can't show count as a space; the op refuses them anyway.
 */
export function measureText(
  font: FontFamily,
  bold: boolean,
  italic: boolean,
  size: number,
  text: string,
): number {
  const lines = text.replace(/\r\n?/g, '\n').replace(/\t/g, '    ').split('\n');
  const t = font === 'mono' ? null : table(font, (bold ? 1 : 0) + (italic ? 2 : 0));
  let widest = 0;
  for (const line of lines) {
    let w = 0;
    for (const ch of line) w += t ? (t.get(ch) ?? t.get(' ')!) : 600;
    widest = Math.max(widest, w);
  }
  return (widest * size) / 1000;
}
