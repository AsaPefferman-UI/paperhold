// One drawn item on the page, as a focusable element that can be moved and resized, and the
// field for typing text in place.
import { EDIT_LIMITS, LINE_HEIGHT, MARK_STROKES, shapeStroke } from '@pdf-tools/core';
import {
  useEffect,
  useRef,
  type CSSProperties,
  type KeyboardEvent,
  type PointerEvent,
  type ReactNode,
} from 'react';
import { BOX_HANDLES, type DragMode } from './geometry.ts';
import { baselineShift, describe, FAMILIES, type DrawnItem, routeOf } from './model.ts';

type TextItem = Extract<DrawnItem, { kind: 'text' }>;

/** Text as the saved file draws it: a tab is four spaces (see `textLines` in the edit op). */
const asSaved = (text: string) => text.replace(/\t/g, '    ');

/** Font and position of text on the page, shared by the item and the in-place field. */
function textStyle(item: TextItem): Record<string, string> {
  const route = routeOf(item);
  // An installed font is drawn from the very face that will be embedded; that face already
  // has its weight and slant, so none is added on top.
  const local = route?.route === 'installed' ? `"${route.font.css}", ${FAMILIES[item.font]}` : null;
  const bold = !local && item.bold;
  const italic = !local && item.italic;
  return {
    left: `${item.x * 100}%`,
    top: `${item.y * 100}%`,
    '--size': String(item.size),
    '--line': String(LINE_HEIGHT),
    '--shift': String(baselineShift(item.font, bold, italic, local ?? undefined)),
    color: item.color,
    fontFamily: local ?? FAMILIES[item.font],
    fontWeight: bold ? '700' : '400',
    fontStyle: italic ? 'italic' : 'normal',
    // Squeeze to fit (Edit text in the line's own or an installed font) narrows the words, not
    // the place. Only while the box is saved that way: a standard-font box is never squeezed.
    ...(item.squeeze && (route?.route === 'original' || route?.route === 'installed')
      ? { transform: `scaleX(${item.squeeze / 100})`, transformOrigin: 'left' }
      : {}),
  };
}

export function ItemView({
  item,
  image,
  pagePt,
  selected,
  editing,
  onFocus,
  onKeyDown,
  onDoubleClick,
  onPointerDown,
  onPointerMove,
  onPointerUp,
}: {
  item: DrawnItem;
  image: string | undefined;
  /** Page size as displayed, in points. */
  pagePt: { width: number; height: number };
  selected: boolean;
  /** Its text is being typed in place: the field shows it instead. */
  editing: boolean;
  onFocus: () => void;
  onKeyDown: (e: KeyboardEvent<HTMLElement>) => void;
  onDoubleClick: () => void;
  onPointerDown: (e: PointerEvent<HTMLElement>, mode: DragMode) => void;
  onPointerMove: (e: PointerEvent<HTMLElement>) => void;
  onPointerUp: () => void;
}) {
  let box: { left: number; top: number; width?: number; height?: number };
  let content: ReactNode = null;
  /** Where a line's ends are, in % of its box. */
  let ends: { start: [number, number]; end: [number, number] } | null = null;
  const style: Record<string, string> = {};
  switch (item.kind) {
    case 'text':
      box = { left: item.x, top: item.y };
      Object.assign(style, textStyle(item));
      content = asSaved(item.text);
      break;
    case 'line': {
      const left = Math.min(item.x1, item.x2);
      const top = Math.min(item.y1, item.y2);
      box = { left, top, width: Math.abs(item.x2 - item.x1), height: Math.abs(item.y2 - item.y1) };
      const fx = (v: number) => (box.width ? ((v - left) / box.width) * 100 : 50);
      const fy = (v: number) => (box.height ? ((v - top) / box.height) * 100 : 50);
      ends = { start: [fx(item.x1), fy(item.y1)], end: [fx(item.x2), fy(item.y2)] };
      content = (
        <svg viewBox="0 0 100 100" preserveAspectRatio="none" aria-hidden="true">
          <line
            x1={fx(item.x1)}
            y1={fy(item.y1)}
            x2={fx(item.x2)}
            y2={fy(item.y2)}
            stroke={item.stroke}
            style={{ strokeWidth: `calc(var(--pt) * ${item.strokeWidth})` }}
            vectorEffect="non-scaling-stroke"
          />
        </svg>
      );
      break;
    }
    default:
      box = { left: item.x, top: item.y, width: item.width, height: item.height };
      if (item.kind === 'image')
        content = image ? <img src={image} alt="" draggable={false} /> : null;
      if (item.kind === 'rectangle' || item.kind === 'ellipse') {
        Object.assign(style, {
          '--stroke': item.stroke ?? 'transparent',
          '--fill': item.fill ?? 'transparent',
          '--stroke-width': String(
            item.stroke
              ? shapeStroke(
                  item.strokeWidth,
                  item.width * pagePt.width,
                  item.height * pagePt.height,
                )
              : 0,
          ),
        });
      }
      if (item.kind === 'highlight' || item.kind === 'cover') style['--fill'] = item.color;
      if (item.kind === 'tick' || item.kind === 'cross') {
        content = (
          <svg viewBox="0 0 100 100" preserveAspectRatio="none" aria-hidden="true">
            {MARK_STROKES[item.kind].map(([x1, y1, x2, y2], i) => (
              <line
                key={i}
                x1={x1 * 100}
                y1={y1 * 100}
                x2={x2 * 100}
                y2={y2 * 100}
                stroke={item.color}
                strokeLinecap="round"
                style={{ strokeWidth: `calc(var(--pt) * ${item.strokeWidth})` }}
                vectorEffect="non-scaling-stroke"
              />
            ))}
          </svg>
        );
      }
  }
  Object.assign(style, {
    left: `${box.left * 100}%`,
    top: `${box.top * 100}%`,
    ...(box.width !== undefined ? { width: `${box.width * 100}%` } : {}),
    ...(box.height !== undefined ? { height: `${box.height * 100}%` } : {}),
  });

  return (
    <div
      className={`edit-item edit-${item.kind}`}
      data-item={item.id}
      data-selected={selected || undefined}
      data-editing={editing || undefined}
      role="button"
      tabIndex={0}
      aria-pressed={selected}
      aria-label={`${describe(item)}, ${Math.round(box.left * 100)}% from left, ${Math.round(box.top * 100)}% from top`}
      aria-describedby="edit-keys"
      style={style}
      onFocus={onFocus}
      onKeyDown={onKeyDown}
      onDoubleClick={onDoubleClick}
      onPointerDown={(e) => onPointerDown(e, 'move')}
      onPointerMove={onPointerMove}
      onPointerUp={onPointerUp}
      onPointerCancel={onPointerUp}
    >
      {content}
      {selected &&
        !editing &&
        handles(item, ends).map(({ mode, style: at }) => (
          <span
            key={mode}
            className="edit-handle"
            data-handle={mode}
            aria-hidden="true"
            style={at}
            onPointerDown={(e) => onPointerDown(e, mode)}
            onPointerMove={onPointerMove}
            onPointerUp={onPointerUp}
            onPointerCancel={onPointerUp}
          />
        ))}
    </div>
  );
}

/** The pointer handles of a selected item: eight for a box, both ends of a line, one for text. */
function handles(
  item: DrawnItem,
  ends: { start: [number, number]; end: [number, number] } | null,
): { mode: DragMode; style: CSSProperties }[] {
  if (item.kind === 'text') return [{ mode: 'size', style: { left: '100%', top: '100%' } }];
  if (ends) {
    // A line's box has 6 px of padding around the line itself (see .edit-line).
    const at = ([x, y]: [number, number]) => ({
      left: `calc(6px + (100% - 12px) * ${x / 100})`,
      top: `calc(6px + (100% - 12px) * ${y / 100})`,
    });
    return [
      { mode: 'start', style: at(ends.start) },
      { mode: 'end', style: at(ends.end) },
    ];
  }
  return BOX_HANDLES.map((mode) => ({
    mode,
    style: {
      left: mode.includes('w') ? '0%' : mode.includes('e') ? '100%' : '50%',
      top: mode.includes('n') ? '0%' : mode.includes('s') ? '100%' : '50%',
    },
  }));
}

/**
 * Text typed straight on the page: a field laid over the item with the same font, size and
 * baseline, growing with what is typed. The settings panel's Text field edits the same text.
 */
export function InlineText({
  item,
  onStart,
  onChange,
  onDone,
}: {
  item: TextItem;
  onStart: () => void;
  onChange: (text: string) => void;
  /** `restore`: put focus back on the item (Escape), rather than wherever it went. */
  onDone: (restore: boolean) => void;
}) {
  const field = useRef<HTMLTextAreaElement>(null);
  useEffect(() => {
    field.current?.focus();
    field.current?.select();
  }, []);
  return (
    <span
      className="edit-inline"
      data-value={asSaved(item.text)}
      style={textStyle(item)}
      onPointerDown={(e) => e.stopPropagation()}
    >
      <textarea
        ref={field}
        id="edit-text-inline"
        aria-label="Text"
        aria-describedby="edit-inline-help"
        rows={1}
        maxLength={EDIT_LIMITS.textLength}
        value={item.text}
        spellCheck={false}
        onFocus={onStart}
        onChange={(e) => onChange(e.target.value)}
        onBlur={() => onDone(false)}
        onKeyDown={(e) => {
          e.stopPropagation();
          if (e.key === 'Escape' || (e.key === 'Enter' && (e.ctrlKey || e.metaKey))) {
            e.preventDefault();
            onDone(true);
          }
        }}
      />
    </span>
  );
}
