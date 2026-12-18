// "Open in another tool": a result handed to the next tool's file picker, in memory only
// (docs/plans/single-page-workspace.md, step 1). Nothing is stored: the file lives in this
// module until the tool it was meant for opens and takes it, or until anything else clears it.

interface Handoff {
  file: File;
  /** The route the file is meant for; no other page may take it. */
  path: string;
}

let pending: Handoff | null = null;

/** Hold `file` for the tool at `path`, replacing any file held before. */
export function setHandoff(file: File, path: string): void {
  pending = { file, path };
}

/**
 * The file held for the route shown now, or null. Whatever was held is gone afterwards, so a
 * file is never offered twice or on another page.
 */
export function takeHandoff(): File | null {
  const held = pending;
  pending = null;
  return held && held.path === window.location.pathname ? held.file : null;
}

export function clearHandoff(): void {
  pending = null;
}
