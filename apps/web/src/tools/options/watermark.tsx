import { useState } from 'react';
import { urlParam } from '../../lib/params.ts';
import type { ToolMeta } from '../../tools.ts';

type Color = 'gray' | 'red' | 'blue';

/**
 * Watermark's settings, shared by the Watermark page and the workspace panel: the fields to
 * show, the op's arguments apart from the file, and whether they can run.
 */
export function useWatermarkOptions(tool: ToolMeta) {
  const [text, setText] = useState(() => urlParam(tool, 'text') ?? 'CONFIDENTIAL');
  const [fontSize, setFontSize] = useState(64);
  const [opacity, setOpacity] = useState(() => Number(urlParam(tool, 'opacity') ?? 25));
  const [angle, setAngle] = useState(() => Number(urlParam(tool, 'angle') ?? 45));
  const [color, setColor] = useState<Color>(
    () => (urlParam(tool, 'color') as Color | undefined) ?? 'gray',
  );
  const [pages, setPages] = useState(() => urlParam(tool, 'pages') ?? '');

  const fields = (
    <div className="fields">
      <label className="field field-wide">
        <span>Text</span>
        <input type="text" maxLength={200} value={text} onChange={(e) => setText(e.target.value)} />
      </label>
      <label className="field">
        <span>Text size (pt)</span>
        <input
          type="number"
          min={6}
          max={300}
          value={fontSize}
          onChange={(e) => setFontSize(Number(e.target.value))}
        />
      </label>
      <label className="field">
        <span>Opacity: {opacity}%</span>
        <input
          type="range"
          min={5}
          max={100}
          step={5}
          value={opacity}
          onChange={(e) => setOpacity(Number(e.target.value))}
        />
      </label>
      <label className="field">
        <span>Direction</span>
        <select value={angle} onChange={(e) => setAngle(Number(e.target.value))}>
          <option value={45}>Diagonal, rising</option>
          <option value={-45}>Diagonal, falling</option>
          <option value={0}>Horizontal</option>
        </select>
      </label>
      <label className="field">
        <span>Colour</span>
        <select value={color} onChange={(e) => setColor(e.target.value as Color)}>
          <option value="gray">Grey</option>
          <option value="red">Red</option>
          <option value="blue">Blue</option>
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

  return {
    fields,
    ready: text.trim() !== '',
    args: { text, fontSize, opacity: opacity / 100, angle, color, pages },
    summary: `Watermark “${text.trim()}”${pages.trim() ? `, pages ${pages.trim()}` : ''}`,
  };
}
