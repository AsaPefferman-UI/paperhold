// What is under a redaction box, from inspectText: the editor's forecast of core's check
// (core decides; this only lets the editor say so before saving).
import type { AnnotationKind, PageAnnotationBox, PageTextInfo, TextRun } from '@pdf-tools/core';
import type { PageBox } from '../../lib/thumbnails.ts';
import { overlaps } from './model.ts';

export type Blocker = 'drawing' | 'graphics' | 'locked-text' | 'annotation' | 'unreadable';

export const BLOCKERS: Record<Blocker, string> = {
  drawing: 'a picture or drawing',
  graphics: 'embedded graphics',
  'locked-text': 'text that can’t be removed',
  annotation:
    'a form field, a pop-up note or reply, or another kind of annotation (such as an attachment)',
  unreadable: 'content Paperhold can’t read',
};

export interface Under {
  /** Runs removed with the box: under it, or sharing replacement text with one that is. */
  runs: TextRun[];
  /** Links, comments and form fields under the box: taken off the page with it. */
  annotations: PageAnnotationBox[];
  blockers: Blocker[];
}

export function underBox(box: PageBox, info: PageTextInfo): Under {
  // Core pads a box by one point before looking under it; the page says what that is here.
  const { x: px, y: py } = info.boxPad;
  const area = {
    x: box.x - px,
    y: box.y - py,
    width: box.width + 2 * px,
    height: box.height + 2 * py,
  };
  const blockers = new Set<Blocker>();
  if (info.refuse) blockers.add('unreadable');
  if (info.drawn.some((d) => overlaps(d, area))) blockers.add('drawing');
  if (info.graphics.some((g) => overlaps(g, area))) blockers.add('graphics');
  const annotations = info.annotations.filter((a) => overlaps(a, area));
  if (annotations.some((a) => a.locked)) blockers.add('annotation');
  const hit = info.runs.filter((r) => overlaps(r.box, area));
  const groups = new Set(hit.flatMap((r) => (r.group === null ? [] : [r.group])));
  const hits = new Set(hit);
  const runs = info.runs.filter((r) => hits.has(r) || (r.group !== null && groups.has(r.group)));
  if (runs.some((r) => r.editable !== true)) blockers.add('locked-text');
  return { runs, annotations, blockers: [...blockers] };
}

const KIND_WORDS: Record<AnnotationKind, [one: string, many: string]> = {
  link: ['a link', 'links'],
  field: ['a form field', 'form fields'],
  comment: ['a comment', 'comments'],
  other: ['another annotation (such as an attached file)', 'other annotations'],
};

/** "a link and 2 comments", counting by kind in a fixed order. */
export function annotationWords(counts: Partial<Record<AnnotationKind, number>>): string {
  return listOf(
    (['link', 'field', 'comment', 'other'] as const).flatMap((k) => {
      const n = counts[k] ?? 0;
      return n === 0 ? [] : [n === 1 ? KIND_WORDS[k][0] : `${n} ${KIND_WORDS[k][1]}`];
    }),
  );
}

/** Counts by kind. */
export function countKinds(
  list: { kind: AnnotationKind }[],
): Partial<Record<AnnotationKind, number>> {
  const out: Partial<Record<AnnotationKind, number>> = {};
  for (const a of list) out[a.kind] = (out[a.kind] ?? 0) + 1;
  return out;
}

/** "a, b and c" */
export function listOf(parts: string[]): string {
  return parts.length <= 1
    ? (parts[0] ?? '')
    : `${parts.slice(0, -1).join(', ')} and ${parts[parts.length - 1]}`;
}
