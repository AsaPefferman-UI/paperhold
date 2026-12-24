// "Open in another tool": a result handed to the next tool's file picker, in memory only
// (docs/plans/single-page-workspace.md, step 1). Nothing is stored: the file lives in this
// module until the tool it was meant for opens and takes it, or until anything else clears it.

interface Handoff {
  /** A tool's result, only in memory: the page that takes it must be able to give it back. */
  result?: File;
  /** Files just picked from the device (Home), which are still there. */
  picked?: File[];
  /** The route the file is meant for; no other page may take it. */
  path: string;
}

let pending: Handoff | null = null;

/** A route without a trailing slash, so `/protect/` and `/protect` are the same page. */
export const route = (path: string): string => path.replace(/(.)\/+$/, '$1');

/** Hold a result for the tool at `path`, replacing any file held before. */
export function setHandoff(file: File, path: string): void {
  pending = { result: file, path: route(path) };
}

/** Hold files just picked from the device for the page at `path`, replacing any held before. */
export function setPicked(files: File[], path: string): void {
  pending = { picked: files, path: route(path) };
}

/** Whatever is held, if it is for the route shown now. It is gone afterwards either way. */
function take(): Handoff | null {
  const held = pending;
  pending = null;
  return held && held.path === route(window.location.pathname) ? held : null;
}

/**
 * The result held for the route shown now, or null. Whatever was held is gone afterwards, so a
 * file is never offered twice or on another page.
 */
export function takeHandoff(): File | null {
  return take()?.result ?? null;
}

/** For the workspace, which takes both: files picked from the device, or another tool's result. */
export function takeForWorkspace(): { files: File[]; result: File | null } | null {
  const held = take();
  if (held?.result) return { files: [held.result], result: held.result };
  return held?.picked ? { files: held.picked, result: null } : null;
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
