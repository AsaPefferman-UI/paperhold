// Settings for the selected drawn item: its text, colours, position and size.
import { EDIT_LIMITS, listCharacters, measureText, unsupportedCharacters } from '@pdf-tools/core';
import type { ReactNode } from 'react';
import { clamp, type DrawnItem, type Patch } from './model.ts';

export function Properties({
  item,
  covering,
  pageWidth,
  onChange,
  onCheckpoint,
  onDelete,
  onOrder,
}: {
  item: DrawnItem;
  covering: boolean;
  /** The page's width in points. */
  pageWidth: number;
  onChange: (patch: Patch, record: boolean) => void;
  onCheckpoint: () => void;
  onDelete: () => void;
  onOrder: (to: 'front' | 'back') => void;
}) {
  // Typing in a field records one undo step when the field is focused, then updates live.
  const live = { onFocus: onCheckpoint };
  const pct = (name: string, label: string, value: number, max = 100, min = 0) => (
    <label className="field" key={name}>
      <span>{label} (%)</span>
      <input
        type="number"
        min={min}
        max={max}
        step="0.5"
        value={Math.round(value * 1000) / 10}
        {...live}
        onChange={(e) => {
          const v = Number(e.target.value);
          if (Number.isFinite(v)) onChange({ [name]: clamp(v / 100, min / 100, max / 100) }, false);
        }}
      />
    </label>
  );
  const colour = (name: string, label: string, value: string) => (
    <label className="field" key={name}>
      <span>{label}</span>
      <input
        type="color"
        value={value}
        {...live}
        onChange={(e) => onChange({ [name]: e.target.value }, false)}
      />
    </label>
  );
  const width = (value: number) => (
    <label className="field">
      <span>Line width (pt)</span>
      <input
        type="number"
        min={0.5}
        max={EDIT_LIMITS.maxStrokeWidth}
        step="0.5"
        value={value}
        {...live}
        onChange={(e) => {
          const v = Number(e.target.value);
          if (v > 0) onChange({ strokeWidth: clamp(v, 0.5, EDIT_LIMITS.maxStrokeWidth) }, false);
        }}
      />
    </label>
  );

  let fields: ReactNode;
  switch (item.kind) {
    case 'text': {
      const unsupported = unsupportedCharacters(item.text);
      fields = (
        <>
          <label className="field field-wide">
            <span>Text</span>
            <textarea
              id="edit-text"
              rows={3}
              maxLength={EDIT_LIMITS.textLength}
              value={item.text}
              aria-invalid={unsupported.length > 0 || undefined}
              aria-describedby={
                unsupported.length > 0 ? 'edit-text-error edit-text-help' : 'edit-text-help'
              }
              {...live}
              onChange={(e) => onChange({ text: e.target.value }, false)}
            />
          </label>
          {unsupported.length > 0 && (
            <p className="hint hint-error field-wide" id="edit-text-error" role="status">
              The standard PDF fonts cannot show {listCharacters(unsupported)}. Remove{' '}
              {unsupported.length === 1 ? 'it' : 'them'} to save.
            </p>
          )}
          <FitWarning item={item} pageWidth={pageWidth} onChange={onChange} />
          {/* Font, size and colour share a row: the size field is sized to three digits so the
              font name gets the room. */}
          <div className="edit-type-row field-wide">
            <label className="field edit-font">
              <span>Font</span>
              <select value={item.font} onChange={(e) => onChange({ font: e.target.value }, true)}>
                <option value="sans">Sans serif (Helvetica)</option>
                <option value="serif">Serif (Times)</option>
                <option value="mono">Monospace (Courier)</option>
              </select>
            </label>
            <label className="field edit-size">
              <span>Size (pt)</span>
              <input
                type="number"
                min={EDIT_LIMITS.minFontSize}
                max={EDIT_LIMITS.maxFontSize}
                value={item.size}
                {...live}
                onChange={(e) => {
                  const v = Number(e.target.value);
                  if (v > 0)
                    onChange(
                      { size: clamp(v, EDIT_LIMITS.minFontSize, EDIT_LIMITS.maxFontSize) },
                      false,
                    );
                }}
              />
            </label>
            {colour('color', 'Colour', item.color)}
          </div>
          <div className="field">
            <label className="check">
              <input
                type="checkbox"
                checked={item.bold}
                onChange={(e) => onChange({ bold: e.target.checked }, true)}
              />
              <span>Bold</span>
            </label>
            <label className="check">
              <input
                type="checkbox"
                checked={item.italic}
                onChange={(e) => onChange({ italic: e.target.checked }, true)}
              />
              <span>Italic</span>
            </label>
          </div>
          {pct('x', 'From left', item.x, 99)}
          {pct('y', 'From top', item.y, 99)}
          <p className="hint field-wide" id="edit-text-help">
            Latin letters, digits and common punctuation only. The saved text uses the standard PDF
            font chosen above.
          </p>
        </>
      );
      break;
    }
    case 'line':
      fields = (
        <>
          {colour('stroke', 'Colour', item.stroke)}
          {width(item.strokeWidth)}
          {pct('x1', 'Start from left', item.x1)}
          {pct('y1', 'Start from top', item.y1)}
          {pct('x2', 'End from left', item.x2)}
          {pct('y2', 'End from top', item.y2)}
        </>
      );
      break;
    default: {
      const geometry = (
        <>
          {pct('x', 'From left', item.x, 100 - item.width * 100)}
          {pct('y', 'From top', item.y, 100 - item.height * 100)}
          {pct('width', 'Width', item.width, 100 - item.x * 100, 1)}
          {pct('height', 'Height', item.height, 100 - item.y * 100, 1)}
        </>
      );
      if (item.kind === 'rectangle' || item.kind === 'ellipse') {
        fields = (
          <>
            <div className="field">
              <label className="check">
                <input
                  type="checkbox"
                  checked={item.stroke !== null}
                  disabled={item.stroke !== null && item.fill === null}
                  onChange={(e) => onChange({ stroke: e.target.checked ? '#000000' : null }, true)}
                />
                <span>Outline</span>
              </label>
              {item.stroke !== null && (
                <input
                  type="color"
                  aria-label="Outline colour"
                  value={item.stroke}
                  {...live}
                  onChange={(e) => onChange({ stroke: e.target.value }, false)}
                />
              )}
            </div>
            <div className="field">
              <label className="check">
                <input
                  type="checkbox"
                  checked={item.fill !== null}
                  disabled={item.fill !== null && item.stroke === null}
                  onChange={(e) => onChange({ fill: e.target.checked ? '#ffffff' : null }, true)}
                />
                <span>Fill</span>
              </label>
              {item.fill !== null && (
                <input
                  type="color"
                  aria-label="Fill colour"
                  value={item.fill}
                  {...live}
                  onChange={(e) => onChange({ fill: e.target.value }, false)}
                />
              )}
            </div>
            {item.stroke !== null && width(item.strokeWidth)}
            {geometry}
          </>
        );
      } else if (item.kind === 'image' || item.kind === 'redact') {
        fields = geometry;
      } else if ('color' in item) {
        fields = (
          <>
            {colour('color', 'Colour', item.color)}
            {(item.kind === 'tick' || item.kind === 'cross') && width(item.strokeWidth)}
            {item.kind === 'cover' && (
              <p className="hint field-wide">
                A cover hides page content under it when viewed or printed, but not form fields,
                comments or links, which show on top. The covered content stays in the file.
              </p>
            )}
            {covering && (
              <p className="hint hint-error field-wide" role="status">
                This cover overlaps a form field, comment or link. It will still show on top.
              </p>
            )}
            {geometry}
          </>
        );
      }
    }
  }

  return (
    <div className="edit-fields">
      <div className="fields">{fields}</div>
      <div className="cluster edit-actions">
        <button type="button" className="button button-quiet" onClick={() => onOrder('front')}>
          Bring to front
        </button>
        <button type="button" className="button button-quiet" onClick={() => onOrder('back')}>
          Send to back
        </button>
        <button type="button" className="button button-quiet" onClick={onDelete}>
          Delete
        </button>
      </div>
    </div>
  );
}

/** Slack before replacement text counts as wider than what it replaces (page fraction). */
const FIT_SLACK = 0.002;

/** How wide text is drawn, as a fraction of the page width. */
export const textWidth = (item: Extract<DrawnItem, { kind: 'text' }>, pageWidth: number) =>
  measureText(item.font, item.bold, item.italic, item.size, item.text) / pageWidth;

/** The size at which text fits the width it replaces (half points, within the limits). */
export function sizeToFit(item: Extract<DrawnItem, { kind: 'text' }>, pageWidth: number): number {
  const wide = textWidth(item, pageWidth);
  if (!item.fit || wide <= item.fit + FIT_SLACK) return item.size;
  const size = Math.floor(((item.size * item.fit) / wide) * 2) / 2;
  return clamp(size, EDIT_LIMITS.minFontSize, EDIT_LIMITS.maxFontSize);
}

/** Replacement text wider than the text it replaces may run into what follows it. */
function FitWarning({
  item,
  pageWidth,
  onChange,
}: {
  item: Extract<DrawnItem, { kind: 'text' }>;
  pageWidth: number;
  onChange: (patch: Patch, record: boolean) => void;
}) {
  if (!item.fit || textWidth(item, pageWidth) <= item.fit + FIT_SLACK) return null;
  const smaller = sizeToFit(item, pageWidth);
  return (
    <div className="field-wide edit-fit" role="status">
      <p className="hint">
        This is wider than the text it replaces and may overlap what follows it.
        {smaller >= item.size && ' It is already at the smallest size.'}
      </p>
      {smaller < item.size && (
        <button
          type="button"
          className="button button-quiet"
          onClick={() => onChange({ size: smaller }, true)}
        >
          Shrink to fit ({smaller} pt)
        </button>
      )}
    </div>
  );
}
