import { degrees, type PDFFont, type PDFPage, type RGB } from 'pdf-lib';
import { PdfToolsError } from './errors.ts';

/** The page as the reader sees it: visible (crop) box, with /Rotate applied. */
export interface VisualPage {
  width: number;
  height: number;
  rotation: 0 | 90 | 180 | 270;
}

/**
 * The part of the page a reader shows, in user space: the crop box cut to the media box, both
 * put in order first (a box may be written top-down), as pdf.js does. pdf-lib's getCropBox
 * does neither, so a crop box larger than the media box, or a top-down box, misplaces things.
 */
export function shownBox(page: PDFPage): { x: number; y: number; width: number; height: number } {
  const norm = (b: { x: number; y: number; width: number; height: number }) => {
    const x1 = Math.min(b.x, b.x + b.width);
    const x2 = Math.max(b.x, b.x + b.width);
    const y1 = Math.min(b.y, b.y + b.height);
    const y2 = Math.max(b.y, b.y + b.height);
    return [x1, y1, x2, y2] as const;
  };
  const m = norm(page.getMediaBox());
  const c = norm(page.getCropBox());
  const x1 = Math.max(m[0], c[0]);
  const y1 = Math.max(m[1], c[1]);
  const x2 = Math.min(m[2], c[2]);
  const y2 = Math.min(m[3], c[3]);
  // No overlap: pdf.js falls back to the media box.
  if (!(x2 > x1 && y2 > y1)) return { x: m[0], y: m[1], width: m[2] - m[0], height: m[3] - m[1] };
  return { x: x1, y: y1, width: x2 - x1, height: y2 - y1 };
}

export function visualPage(page: PDFPage): VisualPage {
  const box = shownBox(page);
  const rotation = (((page.getRotation().angle % 360) + 360) % 360) as VisualPage['rotation'];
  const sideways = rotation === 90 || rotation === 270;
  return {
    width: sideways ? box.height : box.width,
    height: sideways ? box.width : box.height,
    rotation,
  };
}

/**
 * Map a point in visual space (origin bottom-left of the page as displayed) to user space,
 * plus the text angle that makes text upright on screen. /Rotate turns the page clockwise.
 */
export function toUserSpace(
  page: PDFPage,
  vx: number,
  vy: number,
): { x: number; y: number; angle: number } {
  const box = shownBox(page);
  const { rotation } = visualPage(page);
  const W = box.width;
  const H = box.height;
  let x: number;
  let y: number;
  switch (rotation) {
    case 90:
      x = W - vy;
      y = vx;
      break;
    case 180:
      x = W - vx;
      y = H - vy;
      break;
    case 270:
      x = vy;
      y = H - vx;
      break;
    default:
      x = vx;
      y = vy;
  }
  return { x: box.x + x, y: box.y + y, angle: rotation };
}

/** The inverse of toUserSpace: a user-space point in visual space (origin bottom-left). */
export function fromUserSpace(page: PDFPage, x: number, y: number): { vx: number; vy: number } {
  const box = shownBox(page);
  const { rotation } = visualPage(page);
  const dx = x - box.x;
  const dy = y - box.y;
  switch (rotation) {
    case 90:
      return { vx: dy, vy: box.width - dx };
    case 180:
      return { vx: box.width - dx, vy: box.height - dy };
    case 270:
      return { vx: box.height - dy, vy: dx };
    default:
      return { vx: dx, vy: dy };
  }
}

export interface TextStamp {
  text: string;
  font: PDFFont;
  size: number;
  color: RGB;
  opacity?: number;
  /** Extra rotation in visual space, counter-clockwise degrees (e.g. 45 for a diagonal). */
  angle?: number;
}

/** Draw text centred on a visual point, upright for the reader regardless of /Rotate. */
export function drawCentred(page: PDFPage, vx: number, vy: number, s: TextStamp): void {
  const width = s.font.widthOfTextAtSize(s.text, s.size);
  const height = s.font.heightAtSize(s.size, { descender: false });
  const extra = ((s.angle ?? 0) * Math.PI) / 180;
  // Offset from the centre to the text origin (bottom-left of the baseline), rotated in visual space.
  const ox = -width / 2;
  const oy = -height / 2;
  const sx = vx + ox * Math.cos(extra) - oy * Math.sin(extra);
  const sy = vy + ox * Math.sin(extra) + oy * Math.cos(extra);
  const p = toUserSpace(page, sx, sy);
  page.drawText(s.text, {
    x: p.x,
    y: p.y,
    size: s.size,
    font: s.font,
    color: s.color,
    opacity: s.opacity ?? 1,
    rotate: degrees(p.angle + (s.angle ?? 0)),
  });
}

/** Standard 14 fonts only cover WinAnsi; refuse early with a clear message instead of crashing. */
export function assertEncodable(font: PDFFont, text: string, what: string): void {
  try {
    font.encodeText(text);
  } catch {
    throw new PdfToolsError(
      'invalid_input',
      `${what} can only use Latin characters for now (letters, digits and common punctuation).`,
    );
  }
}
