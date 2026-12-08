// Open the PDF once with pdf.js and render the page being edited, keeping each rendered page.
import { toOpError, type OpError } from '@pdf-tools/core';
import { useEffect, useState } from 'react';
import { seenText, type SeenText } from '../../lib/existingText.ts';
import type { PageBox, PageInfo } from '../../lib/thumbnails.ts';

interface Rendered {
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
  render: (
    n: number,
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

/** Open the PDF once and render the page being edited, keeping each rendered page. */
export function usePage(file: File | null, page: number): PageView {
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
      const o = await openDocument(await file.arrayBuffer());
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
          render: async (n) => {
            const r = await renderThumbnail(o.doc, n + 1, 800);
            if (cancelled) URL.revokeObjectURL(r.url);
            else urls.push(r.url);
            const annotations = await annotationBoxes(o.doc, n + 1).catch(() => []);
            const seen = await seenText(o.doc, n + 1).catch(() => []);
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

  useEffect(() => {
    if (!doc || hit) return;
    let cancelled = false;
    const store = (r: Rendered) => {
      if (cancelled) {
        // The page changed while this one rendered: nothing will show it.
        if (r.url) URL.revokeObjectURL(r.url);
        return;
      }
      setPages((s) => {
        const next = new Map(s.doc === doc ? s.map : []);
        next.set(page, r);
        return { doc, map: next };
      });
    };
    doc
      .render(page)
      .then(store, () =>
        store({ error: { code: 'damaged', message: 'This page could not be shown.' } }),
      );
    return () => {
      cancelled = true;
    };
  }, [doc, page, hit]);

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
