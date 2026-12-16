// The Result view: the real output of the edit, opened with pdf.js and drawn page by page. It is
// the file that will be saved (or was saved), not a simulation, so removed text is gone because
// it is gone.
import { toOpError, type OpError } from '@pdf-tools/core';
import type { PDFDocumentProxy } from 'pdfjs-dist';
import { useEffect, useRef, useState } from 'react';

/** Pause after the last change before the result is made again. */
const SETTLE_MS = 250;

export interface ResultView {
  status: 'idle' | 'running' | 'ready' | 'error';
  url?: string | undefined;
  error?: OpError | undefined;
}

/**
 * While `active`, make the output with `produce` (again whenever `key` changes) and draw `page`
 * of it `width` CSS pixels wide. Work in progress is cancelled when the key changes or the view
 * closes.
 */
export function useResult(
  active: boolean,
  key: unknown,
  produce: (signal: AbortSignal) => Promise<ArrayBuffer>,
  page: number,
  width: number,
): ResultView {
  const make = useRef(produce);
  useEffect(() => {
    make.current = produce;
  });
  const [opened, setOpened] = useState<{
    key: unknown;
    doc?: PDFDocumentProxy;
    error?: OpError;
  } | null>(null);
  const [drawn, setDrawn] = useState<{
    doc: PDFDocumentProxy;
    page: number;
    width: number;
    url?: string;
    error?: OpError;
  } | null>(null);

  useEffect(() => {
    if (!active) return;
    const ctl = new AbortController();
    let destroy: (() => Promise<void>) | undefined;
    (async () => {
      // Typing changes the items on every key: wait for a pause before making the result.
      await new Promise((resolve) => setTimeout(resolve, SETTLE_MS));
      if (ctl.signal.aborted) return;
      const bytes = await make.current(ctl.signal);
      if (ctl.signal.aborted) return;
      const { openDocument } = await import('../../lib/thumbnails.ts');
      // `produce` makes a new buffer each time: pdf.js can have it without a copy.
      const o = await openDocument(bytes, true);
      destroy = o.destroy;
      if (ctl.signal.aborted) return void destroy();
      setOpened({ key, doc: o.doc });
    })().catch((err: unknown) => {
      if (!ctl.signal.aborted) setOpened({ key, error: toOpError(err) });
    });
    return () => {
      ctl.abort();
      setOpened(null);
      void destroy?.();
    };
  }, [active, key]);

  const doc = opened && opened.key === key ? opened.doc : undefined;
  useEffect(() => {
    if (!doc) return;
    let cancelled = false;
    let url: string | undefined;
    (async () => {
      const { renderThumbnail } = await import('../../lib/thumbnails.ts');
      const r = await renderThumbnail(doc, Math.min(page, doc.numPages - 1) + 1, width);
      url = r.url;
      if (cancelled) return URL.revokeObjectURL(url);
      setDrawn({ doc, page, width, url });
    })().catch((err: unknown) => {
      if (!cancelled) setDrawn({ doc, page, width, error: toOpError(err) });
    });
    return () => {
      cancelled = true;
      if (!url) return;
      URL.revokeObjectURL(url);
      // Never show a drawing whose URL is gone (going back to a page before its new one lands).
      const gone = url;
      setDrawn((d) => (d?.url === gone ? null : d));
    };
  }, [doc, page, width]);

  if (!active) return { status: 'idle' };
  const error = (opened && opened.key === key ? opened.error : undefined) ?? undefined;
  if (error) return { status: 'error', error };
  const shown =
    drawn && drawn.doc === doc && drawn.page === page && drawn.width === width ? drawn : null;
  if (shown?.error) return { status: 'error', error: shown.error };
  if (shown?.url) return { status: 'ready', url: shown.url };
  return { status: 'running' };
}
