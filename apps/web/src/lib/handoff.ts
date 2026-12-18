// "Open in another tool": a result handed to the next tool's file picker, in memory only
// (docs/plans/single-page-workspace.md, step 1). Nothing is stored: the file lives in this
// module until the tool it was meant for opens and takes it, or until anything else clears it.

interface Handoff {
  file: File;
  /** The route the file is meant for; no other page may take it. */
  path: string;
}

let pending: Handoff | null = null;

/** A route without a trailing slash, so `/protect/` and `/protect` are the same page. */
export const route = (path: string): string => path.replace(/(.)\/+$/, '$1');

/** Hold `file` for the tool at `path`, replacing any file held before. */
export function setHandoff(file: File, path: string): void {
  pending = { file, path: route(path) };
}

/**
 * The file held for the route shown now, or null. Whatever was held is gone afterwards, so a
 * file is never offered twice or on another page.
 */
export function takeHandoff(): File | null {
  const held = pending;
  pending = null;
  return held && held.path === route(window.location.pathname) ? held.file : null;
}

export function clearHandoff(): void {
  pending = null;
}

/**
 * Drop the file when the app shows any other route than the one it was meant for, so a detour
 * (Home before the tool has opened) doesn't leave it for a later visit.
 */
export function dropIfElsewhere(): void {
  if (pending && pending.path !== route(window.location.pathname)) pending = null;
}

if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
  // Every route change in the app arrives as popstate (router.tsx's navigate dispatches one).
  window.addEventListener('popstate', dropIfElsewhere);
}
