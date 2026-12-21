import type { NumberPosition } from '@pdf-tools/core';
import { useState } from 'react';
import { urlParam } from '../../lib/params.ts';
import type { ToolMeta } from '../../tools.ts';

const POSITIONS: { value: NumberPosition; label: string }[] = [
  { value: 'bottom-center', label: 'Bottom centre' },
  { value: 'bottom-right', label: 'Bottom right' },
  { value: 'bottom-left', label: 'Bottom left' },
  { value: 'top-center', label: 'Top centre' },
  { value: 'top-right', label: 'Top right' },
  { value: 'top-left', label: 'Top left' },
];

const FORMATS = [
  { value: '{n}', label: '1' },
  { value: 'Page {n}', label: 'Page 1' },
  { value: '{n} of {total}', label: '1 of 10' },
  { value: 'Page {n} of {total}', label: 'Page 1 of 10' },
];

/** Page numbers' settings, shared by its page and the workspace panel. */
export function usePageNumberOptions(tool: ToolMeta) {
  const [position, setPosition] = useState<NumberPosition>(
    () => (urlParam(tool, 'position') as NumberPosition | undefined) ?? 'bottom-center',
  );
  const [format, setFormat] = useState(() => urlParam(tool, 'format') ?? '{n}');
  const [startAt, setStartAt] = useState(() => Number(urlParam(tool, 'start') ?? 1));
  const [fontSize, setFontSize] = useState(11);
  const [pages, setPages] = useState(() => urlParam(tool, 'pages') ?? '');

  const fields = (
    <div className="fields">
      <label className="field">
        <span>Position</span>
        <select value={position} onChange={(e) => setPosition(e.target.value as NumberPosition)}>
          {POSITIONS.map((p) => (
            <option key={p.value} value={p.value}>
              {p.label}
            </option>
          ))}
        </select>
      </label>
      <label className="field">
        <span>Style</span>
        <select value={format} onChange={(e) => setFormat(e.target.value)}>
          {FORMATS.map((f) => (
            <option key={f.value} value={f.value}>
              {f.label}
            </option>
          ))}
        </select>
      </label>
      <label className="field">
        <span>First number</span>
        <input
          type="number"
          min={0}
          value={startAt}
          onChange={(e) => setStartAt(Number(e.target.value))}
        />
      </label>
      <label className="field">
        <span>Text size (pt)</span>
        <input
          type="number"
          min={6}
          max={72}
          value={fontSize}
          onChange={(e) => setFontSize(Number(e.target.value))}
        />
      </label>
      <label className="field field-wide">
        <span>Only these pages (optional)</span>
        <input
          type="text"
          inputMode="numeric"
          placeholder="All pages, or e.g. 2-"
          value={pages}
          onChange={(e) => setPages(e.target.value)}
        />
      </label>
    </div>
  );

  const where = POSITIONS.find((p) => p.value === position)!.label.toLowerCase();
  return {
    fields,
    ready: true,
    args: { position, format, startAt, fontSize, pages },
    summary: `Page numbers, ${where}${pages.trim() ? `, pages ${pages.trim()}` : ''}`,
  };
}
