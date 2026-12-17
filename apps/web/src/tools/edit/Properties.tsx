// Settings for the selected drawn item: its text, colours, position and size.
import { EDIT_LIMITS, listCharacters, measureText, unsupportedCharacters } from '@pdf-tools/core';
import type { ReactNode } from 'react';
import { allowLocalFonts, localFontsSupported, type LocalLookup } from './localFonts.ts';
import {
  clamp,
  type DrawnItem,
  type Patch,
  type Route,
  routeOf,
  widthInFont,
  widthInLocal,
} from './model.ts';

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
      const route = routeOf(item);
      // In the line's own or an installed font the standard fonts' limits don't apply; that
      // font's own do.
      const unsupported =
        route?.route === 'original' || route?.route === 'installed'
          ? []
          : unsupportedCharacters(item.text);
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
          {route && <RouteLine item={item} route={route} />}
          {route?.route === 'original' || route?.route === 'installed' ? (
            <SqueezeOffer item={item} pageWidth={pageWidth} onChange={onChange} />
          ) : (
            <FitWarning item={item} pageWidth={pageWidth} onChange={onChange} />
          )}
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
            {route?.route === 'original'
              ? 'Saved in this line’s own font, so only the characters it already has can be used. Moving or restyling the text uses the standard PDF font chosen above.'
              : route?.route === 'installed'
                ? `Saved in ${route.font.family} from this computer: only the characters used are added to the file. Changing the font, bold or italic uses the standard PDF font chosen above.`
                : 'Latin letters, digits and common punctuation only. The saved text uses the standard PDF font chosen above.'}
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
                comments or links, which show on top. The covered content stays in the file: its
                text can still be selected, copied or found by search.
              </p>
            )}
            {covering && (
              <p className="hint hint-error field-wide" role="status">
                This cover overlaps a form field, comment or link. It will still show on top, and
                still work. To take it out of the file, use Redact area instead.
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

const STANDARD_NAMES = { sans: 'Helvetica', serif: 'Times', mono: 'Courier' } as const;

/**
 * Edit text: which font the line will be saved in, and why (ADR 0010). A status region, so a
 * change of route is announced once, when it happens.
 */
/** A font name as the file has it, without its subset prefix. */
const shown = (name: string) => name.replace(/^[A-Z]{6}\+/, '');

/** Why an installed font was refused, after its name. */
const REFUSED: Record<Extract<LocalLookup, { state: 'refused' }>['reason'], string> = {
  restricted: 'doesn’t allow being added to documents',
  'not-truetype': 'isn’t a TrueType font, which Paperhold needs',
  variable: 'is a style of a variable font, which Paperhold can’t add yet',
  'too-large': 'is too large to use',
  'not-found': 'wasn’t found in its font file',
  damaged: 'couldn’t be read',
  failed: 'couldn’t be got ready; trying again shortly',
  'gave-up': 'couldn’t be got ready',
};

/** Why no installed font is used, as a clause after the reason the original can't be. */
function localClause(local: LocalLookup, original: string): string {
  switch (local.state) {
    case 'none':
      return `, and no font named ${original} or like it is on this computer`;
    case 'loading':
      return `. Getting ${local.family} from this computer ready…`;
    case 'refused':
      return `, and ${local.family} on this computer ${REFUSED[local.reason]}`;
    case 'ready':
      return `, and ${local.font.family} from this computer can’t show all of it either`;
    default:
      return '';
  }
}

function RouteLine({ item, route }: { item: Extract<DrawnItem, { kind: 'text' }>; route: Route }) {
  if (!item.inPlace) return null;
  const original = shown(item.inPlace.fontName);
  const standard = `${STANDARD_NAMES[item.font]}, a standard font`;
  const lacks = (missing: string[]) =>
    `${listCharacters(missing)} ${missing.length === 1 ? 'isn’t' : 'aren’t'} in the original font in the file`;
  let text: string;
  if (route.route === 'original') {
    text = `Original font (${item.inPlace.fontName}), kept in the file.`;
  } else if (route.route === 'installed') {
    const which = route.same
      ? `${route.font.family} from this computer, the same font as the original`
      : `${route.font.family} from this computer, the closest match (the original was ${original})`;
    text =
      route.missing.length > 0
        ? `${lacks(route.missing)}, so this line will use ${which}.`
        : `Moved, so this text will use ${which}.`;
  } else if (route.why === 'missing') {
    const clause = localClause(route.local, original);
    text = clause.startsWith('.')
      ? `${lacks(route.missing)}${clause}`
      : `${lacks(route.missing)}${clause}, so this line will use ${standard}.`;
  } else if (route.why === 'lines') {
    text = `More than one line can’t go in the original line, so this text will use ${standard}.`;
  } else {
    text = `Moved or restyled, so this text will use ${standard}.`;
  }
  if (route.route !== 'standard' && item.squeeze) text += ` Squeezed to ${item.squeeze}% to fit.`;
  const ask =
    route.route === 'standard' &&
    route.why !== 'lines' &&
    localFontsSupported() &&
    (route.local.state === 'idle' || route.local.state === 'asking');
  return (
    <>
      <p className="hint field-wide edit-route" role="status">
        {text}
      </p>
      {ask && (
        <div className="field-wide edit-local">
          <button
            type="button"
            className="button button-quiet"
            disabled={route.local.state === 'asking'}
            onClick={() => void allowLocalFonts()}
          >
            Use fonts installed on this computer
          </button>
          <p className="hint">
            Your browser asks first. The list of fonts stays on this device, and only the font this
            line needs is read.
          </p>
        </div>
      )}
    </>
  );
}

/** Edit text in the line's own font: wider words can be squeezed, down to 90%, if asked. */
function SqueezeOffer({
  item,
  pageWidth,
  onChange,
}: {
  item: Extract<DrawnItem, { kind: 'text' }>;
  pageWidth: number;
  onChange: (patch: Patch, record: boolean) => void;
}) {
  const route = routeOf(item);
  if (!item.inPlace || !item.fit || !route || route.route === 'standard') return null;
  const room = item.fit * pageWidth;
  const natural =
    route.route === 'installed'
      ? widthInLocal(route.font, item.text, item.size)
      : widthInFont(item.inPlace, item.text);
  const drawn = natural * ((item.squeeze ?? 100) / 100);
  const fits = drawn <= room + FIT_SLACK * pageWidth;
  if (fits && !item.squeeze) return null;
  const needed = Math.ceil((100 * room) / natural);
  return (
    <div className="field-wide edit-fit" role="status">
      {!fits && (
        <p className="hint">
          This is wider than the text it replaces and may overlap what follows it.
          {needed < 90 && ' Even squeezed to 90% it would not fit.'}
        </p>
      )}
      <div className="cluster">
        {!fits && needed >= 90 && needed < 100 && (
          <button
            type="button"
            className="button button-quiet"
            onClick={() => onChange({ squeeze: needed }, true)}
          >
            Squeeze to fit ({needed}%)
          </button>
        )}
        {item.squeeze && (
          <button
            type="button"
            className="button button-quiet"
            onClick={() => onChange({ squeeze: undefined }, true)}
          >
            Don’t squeeze
          </button>
        )}
      </div>
    </div>
  );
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
