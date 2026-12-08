// One drawn item on the page, as a focusable element that can be moved and resized.
import { LINE_HEIGHT, shapeStroke } from '@pdf-tools/core';
import type { KeyboardEvent, PointerEvent, ReactNode } from 'react';
import { baselineShift, describe, FAMILIES, type DrawnItem } from './model.ts';

export function ItemView({
  item,
  image,
  pagePt,
  selected,
  onFocus,
  onKeyDown,
  onPointerDown,
  onPointerMove,
  onPointerUp,
}: {
  item: DrawnItem;
  image: string | undefined;
  /** Page size as displayed, in points. */
  pagePt: { width: number; height: number };
  selected: boolean;
  onFocus: () => void;
  onKeyDown: (e: KeyboardEvent<HTMLElement>) => void;
  onPointerDown: (e: PointerEvent<HTMLElement>, mode: 'move' | 'resize') => void;
  onPointerMove: (e: PointerEvent<HTMLElement>) => void;
  onPointerUp: () => void;
}) {
  let box: { left: number; top: number; width?: number; height?: number };
  let content: ReactNode = null;
  const style: Record<string, string> = {};
  switch (item.kind) {
    case 'text':
      box = { left: item.x, top: item.y };
      Object.assign(style, {
        '--size': String(item.size),
        '--line': String(LINE_HEIGHT),
        '--shift': String(baselineShift(item.font, item.bold, item.italic)),
        color: item.color,
        fontFamily: FAMILIES[item.font],
        fontWeight: item.bold ? '700' : '400',
        fontStyle: item.italic ? 'italic' : 'normal',
      });
      content = item.text;
      break;
    case 'line': {
      const left = Math.min(item.x1, item.x2);
      const top = Math.min(item.y1, item.y2);
      box = { left, top, width: Math.abs(item.x2 - item.x1), height: Math.abs(item.y2 - item.y1) };
      const fx = (v: number) => (box.width ? ((v - left) / box.width) * 100 : 50);
      const fy = (v: number) => (box.height ? ((v - top) / box.height) * 100 : 50);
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
      role="button"
      tabIndex={0}
      aria-pressed={selected}
      aria-label={`${describe(item)}, ${Math.round(box.left * 100)}% from left, ${Math.round(box.top * 100)}% from top`}
      aria-describedby="edit-keys"
      style={style}
      onFocus={onFocus}
      onKeyDown={onKeyDown}
      onPointerDown={(e) => onPointerDown(e, 'move')}
      onPointerMove={onPointerMove}
      onPointerUp={onPointerUp}
      onPointerCancel={onPointerUp}
    >
      {content}
      {selected && item.kind !== 'text' && (
        <span
          className="edit-handle"
          aria-hidden="true"
          onPointerDown={(e) => onPointerDown(e, 'resize')}
          onPointerMove={onPointerMove}
          onPointerUp={onPointerUp}
          onPointerCancel={onPointerUp}
        />
      )}
    </div>
  );
}
