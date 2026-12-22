import { toOpError, type OpError } from '@pdf-tools/core';
import { useEffect, useRef, useState } from 'react';
import type { PageInfo } from './thumbnails.ts';

export interface Thumbnails {
  pageCount: number | null;
  /** False while `keep` shows the pages of the file before this one. */
  current?: boolean;
  urls: (string | undefined)[];
  /** Each drawn page's size, as displayed. */
  infos: (PageInfo | undefined)[];
  error: OpError | null;
}

const FIRST_BATCH = 20;
const THUMB_WIDTH = 160;
const EMPTY: Thumbnails = { pageCount: null, urls: [], infos: [], error: null };

/**
 * Open a PDF and render its thumbnails: the first 20 straight away, the rest progressively
 * (yielding between pages so the UI stays responsive). Cleans up URLs and the document.
 *
 * With `keep`, a new file's pages replace the previous file's only once its first pages are
 * drawn, so a view that changes the file in place (the workspace) never blanks in between.
 */
export function useThumbnails(file: File | null, width = THUMB_WIDTH, keep = false): Thumbnails {
  // State is tagged with the file it belongs to, so a new file never shows stale pages.
  const [state, setStateFor] = useState<Thumbnails & { file: File | null }>({
    ...EMPTY,
    file: null,
  });

  // With `keep`: the URLs still on screen from an earlier file, revoked once the next is shown.
  const stale = useRef<(string | undefined)[]>([]);

  useEffect(() => {
    if (!file) return;
    const dropStale = () => {
      for (const u of stale.current) if (u) URL.revokeObjectURL(u);
      stale.current = [];
    };
    let cancelled = false;
    const urls: (string | undefined)[] = [];
    const infos: (PageInfo | undefined)[] = [];
    let destroy: (() => void) | undefined;
    const setState = (next: Thumbnails | ((s: Thumbnails) => Thumbnails)) =>
      setStateFor((prev) => ({
        ...(typeof next === 'function' ? next(prev.file === file ? prev : EMPTY) : next),
        file,
      }));
    (async () => {
      const { openDocument, renderThumbnail } = await import('./thumbnails.ts');
      const opened = await openDocument(await file.arrayBuffer(), true);
      const doc = opened.doc;
      destroy = () => void opened.destroy();
      if (cancelled) return destroy();
      if (!keep) setState({ pageCount: doc.numPages, urls: [], infos: [], error: null });
      const first = Math.min(FIRST_BATCH, doc.numPages);
      for (let n = 1; n <= doc.numPages && !cancelled; n++) {
        try {
          const drawn = await renderThumbnail(doc, n, width);
          if (cancelled) {
            // Drawn after the cleanup below: nothing else would let go of it.
            URL.revokeObjectURL(drawn.url);
            break;
          }
          urls[n - 1] = drawn.url;
          infos[n - 1] = drawn.info;
        } catch {
          urls[n - 1] = undefined; // a page that fails to render keeps its placeholder
        }
        if (cancelled) break;
        if (keep && n < first) continue;
        if (n <= FIRST_BATCH || n % 10 === 0 || n === doc.numPages) {
          setState((s) => ({ ...s, pageCount: doc.numPages, urls: [...urls], infos: [...infos] }));
          if (n === first) dropStale();
        }
        if (n >= FIRST_BATCH) await new Promise((r) => setTimeout(r, 0));
      }
    })().catch((err: unknown) => {
      if (!cancelled) setState({ pageCount: null, urls: [], infos: [], error: toOpError(err) });
    });
    return () => {
      cancelled = true;
      destroy?.();
      if (keep) stale.current.push(...urls);
      else for (const u of urls) if (u) URL.revokeObjectURL(u);
    };
  }, [file, width, keep]);

  // After the effect above: on unmount, cleanups run in this order, and that one's cleanup adds
  // the pages on screen to `stale`.
  useEffect(
    () => () => {
      for (const u of stale.current) if (u) URL.revokeObjectURL(u);
      stale.current = [];
    },
    [],
  );

  if (file && state.file === file) return { ...state, current: true };
  return keep && file && state.file ? { ...state, current: false } : EMPTY;
}
