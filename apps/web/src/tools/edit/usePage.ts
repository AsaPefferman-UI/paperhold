// Open the PDF once with pdf.js and render the page being edited, keeping each rendered page.
import { toOpError, type OpError } from '@pdf-tools/core';
import { useEffect, useState } from 'react';
import { seenText, type SeenText } from '../../lib/existingText.ts';
import type { PageBox, PageInfo } from '../../lib/thumbnails.ts';

interface Rendered {
  /** Width the page was drawn at, in CSS pixels. */
  width?: number;
  url?: string;
  info?: PageInfo;
  annotations?: PageBox[];
  seen?: SeenText[];
  error?: OpError;
}

interface OpenDoc {
  file: File;
  pageCount: number;
  /** The PDF has a digital signature field: any edit breaks the signature. */
  signed: boolean;
  /** Draw page `n` `width` CSS pixels wide; `known` skips reading what is already known of it. */
  render: (
    n: number,
    width: number,
    known?: Rendered,
  ) => Promise<{ url: string; info: PageInfo; annotations: PageBox[]; seen: SeenText[] }>;
}

export interface PageView {
  pageCount: number;
  url?: string | undefined;
  info?: PageInfo | undefined;
  /** Form fields, comments and links on the page: a cover does not hide them. */
  annotations: PageBox[];
  /** What pdf.js reads on the page, to label existing text. */
  seen: SeenText[] | undefined;
  signed: boolean;
  error: OpError | null;
}

/** Pages kept drawn; older ones are dropped and drawn again when shown. */
const KEEP = 12;

/**
 * Open the PDF once and draw the page being edited `width` CSS pixels wide, keeping the last few
 * pages drawn. A page drawn smaller is shown until the larger drawing is ready.
 */
export function usePage(file: File | null, page: number, width = 800): PageView {
  const [opened, setOpened] = useState<{ file: File; doc?: OpenDoc; error?: OpError } | null>(null);
  const [pages, setPages] = useState<{ doc: OpenDoc | null; map: Map<number, Rendered> }>({
    doc: null,
    map: new Map(),
  });
  const current = opened?.file === file ? opened : null;
  const doc = current?.doc ?? null;

  useEffect(() => {
    if (!file) return;
    let cancelled = false;
    let destroy: (() => Promise<void>) | undefined;
    const urls: string[] = [];
    (async () => {
      const { annotationBoxes, openDocument, renderThumbnail } =
        await import('../../lib/thumbnails.ts');
      const o = await openDocument(await file.arrayBuffer(), true);
      destroy = o.destroy;
      if (cancelled) return void destroy();
      const fields = (await o.doc.getFieldObjects().catch(() => null)) as Record<
        string,
        { type?: string }[]
      > | null;
      const signed = Object.values(fields ?? {}).some((list) =>
        list.some((f) => f?.type === 'signature'),
      );
      setOpened({
        file,
        doc: {
          file,
          pageCount: o.doc.numPages,
          signed,
          render: async (n, w, known) => {
            const r = await renderThumbnail(o.doc, n + 1, w);
            if (cancelled) URL.revokeObjectURL(r.url);
            else urls.push(r.url);
            const annotations =
              known?.annotations ?? (await annotationBoxes(o.doc, n + 1).catch(() => []));
            const seen = known?.seen ?? (await seenText(o.doc, n + 1).catch(() => []));
            return { ...r, annotations, seen };
          },
        },
      });
    })().catch((err: unknown) => {
      if (!cancelled) setOpened({ file, error: toOpError(err) });
    });
    return () => {
      cancelled = true;
      void destroy?.();
      for (const u of urls) URL.revokeObjectURL(u);
    };
  }, [file]);

  const map = pages.doc === doc ? pages.map : null;
  const hit = map?.get(page);

  // A failed drawing is tried again at another width (the failure may have been its size).
  const stale = !hit || (hit.error ? hit.width !== width : (hit.width ?? 0) < width);
  useEffect(() => {
    if (!doc || !stale) return;
    let cancelled = false;
    const store = (r: Rendered) => {
      if (cancelled) {
        // The page changed while this one rendered: nothing will show it.
        if (r.url) URL.revokeObjectURL(r.url);
        return;
      }
      setPages((s) => {
        const next = new Map(s.doc === doc ? s.map : []);
        const old = next.get(page);
        if (old?.url && old.url !== r.url) URL.revokeObjectURL(old.url);
        next.delete(page); // re-inserted last: the most recently drawn
        next.set(page, r);
        for (const [n, drawn] of next) {
          if (next.size <= KEEP) break;
          if (drawn.url) URL.revokeObjectURL(drawn.url);
          next.delete(n);
        }
        return { doc, map: next };
      });
    };
    doc.render(page, width, hit).then(
      (r) => store({ ...r, width }),
      () => store({ width, error: { code: 'damaged', message: 'This page could not be shown.' } }),
    );
    return () => {
      cancelled = true;
    };
    // `hit` is read for what is already known of the page; a new drawing of it must not restart.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [doc, page, width, stale]);

  return {
    pageCount: doc?.pageCount ?? 0,
    url: hit?.url,
    info: hit?.info,
    annotations: hit?.annotations ?? [],
    seen: hit?.seen,
    signed: doc?.signed ?? false,
    error: current?.error ?? hit?.error ?? null,
  };
}
