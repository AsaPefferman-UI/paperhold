// What is under a redaction box, from inspectText: the editor's forecast of core's check
// (core decides; this only lets the editor say so before saving).
import type { PageTextInfo, TextRun } from '@pdf-tools/core';
import type { PageBox } from '../../lib/thumbnails.ts';
import { overlaps } from './model.ts';

export type Blocker = 'drawing' | 'graphics' | 'locked-text' | 'annotation' | 'unreadable';

export const BLOCKERS: Record<Blocker, string> = {
  drawing: 'a picture or drawing',
  graphics: 'embedded graphics',
  'locked-text': 'text that can’t be removed',
  annotation: 'a form field, comment or link',
  unreadable: 'content Paperhold can’t read',
};

/** About one point on a letter page, as core pads a box before looking under it. */
const PAD = 0.002;

export interface Under {
  /** Runs removed with the box: under it, or sharing replacement text with one that is. */
  runs: TextRun[];
  blockers: Blocker[];
}

export function underBox(box: PageBox, info: PageTextInfo): Under {
  const area = {
    x: box.x - PAD,
    y: box.y - PAD,
    width: box.width + 2 * PAD,
    height: box.height + 2 * PAD,
  };
  const blockers = new Set<Blocker>();
  if (info.refuse) blockers.add('unreadable');
  if (info.drawn.some((d) => overlaps(d, area))) blockers.add('drawing');
  if (info.graphics.some((g) => overlaps(g, area))) blockers.add('graphics');
  if (info.annotations.some((a) => overlaps(a, area))) blockers.add('annotation');
  const hit = info.runs.filter((r) => overlaps(r.box, area));
  const groups = new Set(hit.flatMap((r) => (r.group === null ? [] : [r.group])));
  const hits = new Set(hit);
  const runs = info.runs.filter((r) => hits.has(r) || (r.group !== null && groups.has(r.group)));
  if (runs.some((r) => r.editable !== true)) blockers.add('locked-text');
  return { runs, blockers: [...blockers] };
}

/** "a, b and c" */
export function listOf(parts: string[]): string {
  return parts.length <= 1
    ? (parts[0] ?? '')
    : `${parts.slice(0, -1).join(', ')} and ${parts[parts.length - 1]}`;
}
