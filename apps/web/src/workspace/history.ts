// The workspace's versions of one PDF: the file as opened, then one version per applied change.
// Undo and redo move along the list; applying a change after an undo drops what was undone.
// Versions live in this tab's memory only and go when the workspace closes.

export interface Version {
  bytes: Uint8Array;
  /** What made this version, e.g. "Opened report.pdf" or "Page numbers, bottom centre". */
  summary: string;
  /** A signature is in this version, from this change or an earlier one. */
  signed?: boolean;
  /** A cover box is in this version: it hides what is under it and removes nothing. */
  covers?: boolean;
  /** Something to know about this change, shown with the tool that made it. */
  note?: string | undefined;
  /**
   * Each removal in this version, oldest first: the removed phrases, searched for again before
   * any download (docs/plans/single-page-workspace.md, R4), and the text typed into the pages
   * from that change on, which may repeat them. Removed content, so memory only, like the bytes.
   */
  removed?: Removed[];
}

export interface Removed {
  phrases: string[][];
  added: string[];
}

/** The removals after a change that typed `added` and, if it removed text, took `phrases`. */
export function removedAfter(
  before: Removed[] | undefined,
  added: string[],
  phrases: string[][] | null,
): Removed[] | undefined {
  const kept = (before ?? []).map((r) => ({ phrases: r.phrases, added: [...r.added, ...added] }));
  if (phrases) kept.push({ phrases, added });
  return kept.length > 0 ? kept : undefined;
}

export interface History {
  versions: Version[];
  /** Index of the version shown and downloaded. */
  at: number;
  /** How many earlier versions were let go to stay under the memory budget. */
  dropped: number;
}

/** Memory kept for versions between the original and the current one. */
export const BUDGET_BYTES = 300 * 1024 * 1024;

export const start = (bytes: Uint8Array, name: string): History => ({
  versions: [{ bytes, summary: `Opened ${name}` }],
  at: 0,
  dropped: 0,
});

export const current = (h: History): Version => h.versions[h.at]!;

const total = (vs: Version[]) => vs.reduce((n, v) => n + v.bytes.byteLength, 0);

/**
 * Add a version after the current one. Undone versions go. While the versions in between the
 * original and the new one weigh more than the budget, the oldest of them goes first.
 */
export function push(h: History, v: Version, budget = BUDGET_BYTES): History {
  const versions = [...h.versions.slice(0, h.at + 1), v];
  let dropped = h.dropped;
  while (versions.length > 2 && total(versions.slice(1, -1)) > budget) {
    versions.splice(1, 1);
    dropped++;
  }
  return { versions, at: versions.length - 1, dropped };
}

export const canUndo = (h: History) => h.at > 0;
export const canRedo = (h: History) => h.at < h.versions.length - 1;
export const undo = (h: History): History => (canUndo(h) ? { ...h, at: h.at - 1 } : h);
export const redo = (h: History): History => (canRedo(h) ? { ...h, at: h.at + 1 } : h);
export const goTo = (h: History, at: number): History =>
  at >= 0 && at < h.versions.length ? { ...h, at } : h;

/** The download's name: the opened name, or "-edited" added once anything changed. */
export const downloadName = (name: string, h: History): string =>
  h.at === 0 ? name : `${name.replace(/\.pdf$/i, '')}-edited.pdf`;
