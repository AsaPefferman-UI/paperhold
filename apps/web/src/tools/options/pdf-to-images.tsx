import { pdfToImages, type ImageType, type OpOutput } from '@pdf-tools/core';
import { useState } from 'react';
import { urlParam } from '../../lib/params.ts';
import type { ToolMeta } from '../../tools.ts';

/** PDF to images' settings and the work itself, shared by its page and the workspace panel. */
export function useImageOptions(tool: ToolMeta) {
  const [type, setType] = useState<ImageType>(
    () => (urlParam(tool, 'format') as ImageType | undefined) ?? 'png',
  );
  const [dpi, setDpi] = useState(() => Number(urlParam(tool, 'dpi') ?? 150));
  const [pages, setPages] = useState(() => urlParam(tool, 'pages') ?? '');

  const fields = (
    <div className="fields">
      <label className="field">
        <span>Format</span>
        <select value={type} onChange={(e) => setType(e.target.value as ImageType)}>
          <option value="png">PNG (sharp text, larger)</option>
          <option value="jpeg">JPG (photos, smaller)</option>
        </select>
      </label>
      <label className="field">
        <span>Resolution</span>
        <select value={dpi} onChange={(e) => setDpi(Number(e.target.value))}>
          <option value={72}>72 DPI (screen)</option>
          <option value={150}>150 DPI (standard)</option>
          <option value={300}>300 DPI (print)</option>
        </select>
      </label>
      <label className="field field-wide">
        <span>Only these pages (optional)</span>
        <input
          type="text"
          inputMode="numeric"
          placeholder="All pages, or e.g. 1-3"
          value={pages}
          onChange={(e) => setPages(e.target.value)}
        />
      </label>
    </div>
  );

  /** Draw the pages. This runs on the page itself: pdf.js needs a canvas. It takes `bytes`. */
  const convert = async (
    name: string,
    bytes: ArrayBuffer,
    signal: AbortSignal,
    onProgress: (f: number) => void,
  ): Promise<OpOutput> => {
    const { pageRenderer } = await import('../../lib/thumbnails.ts');
    const renderer = await pageRenderer(bytes, signal);
    try {
      return await pdfToImages({ name, type, dpi, pages }, renderer, {
        progress: onProgress,
        signal,
      });
    } finally {
      await renderer.destroy();
    }
  };

  return { fields, convert, settings: { type, dpi, pages } };
}
