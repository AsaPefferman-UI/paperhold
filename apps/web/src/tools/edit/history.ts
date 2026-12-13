// Edit history: every change to the item list is one undo step (up to 200), except live updates
// while typing or dragging, which follow a checkpoint.
import { type Item, keepRoutes, type Patch } from './model.ts';

export interface History {
  past: Item[][];
  present: Item[];
  future: Item[][];
}
export type Action =
  | { type: 'add'; items: Item[] }
  | { type: 'update'; id: number; patch: Patch; record: boolean }
  | { type: 'remove'; id: number }
  /** Several items changed (or removed) as one step. */
  | { type: 'patchMany'; patches: { id: number; patch: Patch }[]; record: boolean }
  | { type: 'removeMany'; ids: number[] }
  | { type: 'order'; id: number; to: 'front' | 'back' }
  | { type: 'checkpoint' }
  | { type: 'undo' }
  | { type: 'redo' }
  | { type: 'clear' }
  /** Start from these items, with nothing to undo (edits kept from earlier, restored). */
  | { type: 'load'; items: Item[] };

export const EMPTY_HISTORY: History = { past: [], present: [], future: [] };

export function reducer(h: History, a: Action): History {
  const next = step(h, a);
  const present = keepRoutes(next.present);
  return present === next.present ? next : { ...next, present };
}

function step(h: History, a: Action): History {
  const commit = (present: Item[]): History => ({
    past: [...h.past, h.present].slice(-200),
    present,
    future: [],
  });
  switch (a.type) {
    case 'add':
      return commit([...h.present, ...a.items]);
    case 'update': {
      const present = h.present.map((it) =>
        it.id === a.id ? ({ ...it, ...a.patch } as Item) : it,
      );
      return a.record ? commit(present) : { ...h, present };
    }
    case 'remove':
      return commit(h.present.filter((it) => it.id !== a.id));
    case 'patchMany': {
      const by = new Map(a.patches.map((p) => [p.id, p.patch]));
      const present = h.present.map((it) =>
        by.has(it.id) ? ({ ...it, ...by.get(it.id) } as Item) : it,
      );
      return a.record ? commit(present) : { ...h, present };
    }
    case 'removeMany': {
      const ids = new Set(a.ids);
      return commit(h.present.filter((it) => !ids.has(it.id)));
    }
    case 'order': {
      const item = h.present.find((it) => it.id === a.id);
      if (!item) return h;
      const rest = h.present.filter((it) => it.id !== a.id);
      return commit(a.to === 'front' ? [...rest, item] : [item, ...rest]);
    }
    case 'checkpoint':
      return commit(h.present);
    case 'undo': {
      // A checkpoint with no change after it (a field focused, nothing typed) is not a step.
      let past = h.past;
      while (past.length > 0 && past[past.length - 1] === h.present) past = past.slice(0, -1);
      if (past.length === 0) return { ...h, past };
      return {
        past: past.slice(0, -1),
        present: past[past.length - 1]!,
        future: [h.present, ...h.future],
      };
    }
    case 'redo': {
      let future = h.future;
      while (future.length > 0 && future[0] === h.present) future = future.slice(1);
      if (future.length === 0) return { ...h, future };
      return { past: [...h.past, h.present], present: future[0]!, future: future.slice(1) };
    }
    case 'clear':
      return EMPTY_HISTORY;
    case 'load':
      return { past: [], present: a.items, future: [] };
  }
}
