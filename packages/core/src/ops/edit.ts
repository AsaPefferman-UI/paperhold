// Edit PDF: draw new text, images, shapes, highlights and cover boxes onto existing pages.
// Everything here is additive: original page content stays in the file. "Cover" hides what is
// underneath on screen and in print, but does not remove it, and the UI says so.
import {
  BlendMode,
  degrees,
  type PDFDocument,
  type PDFFont,
  type PDFImage,
  type PDFPage,
  rgb,
  type RGB,
  StandardFonts,
} from 'pdf-lib';
import { PdfToolsError } from '../errors.ts';
import { sniffImage, validatePng } from '../images.ts';
import { baseName, PDF_MIME } from '../output.ts';
import { forFile, loadPdf, savePdf } from '../pdf.ts';
import { EDIT_LIMITS, LINE_HEIGHT } from '../limits.ts';
import type { OpContext, OpOutput } from '../protocol.ts';
import { assertEncodable, toUserSpace, visualPage } from '../stamp.ts';

/** A hex colour, `#rrggbb`. */
export type HexColor = string;

export type FontFamily = 'sans' | 'serif' | 'mono';

/**
 * Boxes are fractions (0..1) of the page as displayed (crop box, /Rotate applied), measured from
 * the top-left corner, as in Sign. `page` is 0-based.
 */
interface Box {
  page: number;
  x: number;
  y: number;
  width: number;
  height: number;
}

export type EditItem =
  | {
      kind: 'text';
      page: number;
      /** Top-left of the first line. */
      x: number;
      y: number;
      /** Lines are separated by `\n`. Latin (WinAnsi) characters only. */
      text: string;
      font: FontFamily;
      bold: boolean;
      italic: boolean;
      /** Points. */
      size: number;
      color: HexColor;
    }
  | (Box & { kind: 'image'; /** Index into `EditArgs.images`. */ image: number })
  | (Box & {
      kind: 'rectangle' | 'ellipse';
      /** Outline colour, or null for none. */
      stroke: HexColor | null;
      /** Fill colour, or null for none. */
      fill: HexColor | null;
      /** Points. */
      strokeWidth: number;
    })
  | {
      kind: 'line';
      page: number;
      x1: number;
      y1: number;
      x2: number;
      y2: number;
      stroke: HexColor;
      strokeWidth: number;
    }
  | (Box & { kind: 'highlight'; color: HexColor })
  | (Box & { kind: 'cover'; color: HexColor });

export interface EditArgs {
  file: { name: string; bytes: ArrayBuffer };
  /** PNG or JPEG images referenced by `image` edits. */
  images: ArrayBuffer[];
  /** Drawn in order, so later items are on top. */
  edits: EditItem[];
}

const HIGHLIGHT_OPACITY = 0.4;

const FONTS: Record<FontFamily, [StandardFonts, StandardFonts, StandardFonts, StandardFonts]> = {
  // regular, bold, italic, bold italic
  sans: [
    StandardFonts.Helvetica,
    StandardFonts.HelveticaBold,
    StandardFonts.HelveticaOblique,
    StandardFonts.HelveticaBoldOblique,
  ],
  serif: [
    StandardFonts.TimesRoman,
    StandardFonts.TimesRomanBold,
    StandardFonts.TimesRomanItalic,
    StandardFonts.TimesRomanBoldItalic,
  ],
  mono: [
    StandardFonts.Courier,
    StandardFonts.CourierBold,
    StandardFonts.CourierOblique,
    StandardFonts.CourierBoldOblique,
  ],
};

const bad = (message: string) => new PdfToolsError('invalid_input', message);
const fraction = (v: unknown): v is number =>
  typeof v === 'number' && Number.isFinite(v) && v >= 0 && v <= 1;
const isBool = (v: unknown): v is boolean => typeof v === 'boolean';

function color(v: unknown): RGB {
  if (typeof v !== 'string' || !/^#[0-9a-f]{6}$/i.test(v)) throw bad('A colour is not valid.');
  const n = Number.parseInt(v.slice(1), 16);
  return rgb(((n >> 16) & 255) / 255, ((n >> 8) & 255) / 255, (n & 255) / 255);
}

function strokeWidth(v: unknown): number {
  if (typeof v !== 'number' || !Number.isFinite(v) || v <= 0 || v > EDIT_LIMITS.maxStrokeWidth) {
    throw bad('A line width is not valid.');
  }
  return v;
}

function checkBox(e: Box): void {
  if (!fraction(e.x) || !fraction(e.y) || !fraction(e.width) || !fraction(e.height)) {
    throw bad('An item is placed outside the page.');
  }
  if (e.width === 0 || e.height === 0) throw bad('An item has no size.');
}

/** Embedded images, decoded once each and only when used. */
function imageStore(doc: PDFDocument, sources: ArrayBuffer[]) {
  const cache = new Map<number, PDFImage>();
  return async (index: unknown): Promise<PDFImage> => {
    if (typeof index !== 'number' || !Number.isInteger(index) || index < 0) {
      throw bad('An image is missing.');
    }
    const hit = cache.get(index);
    if (hit) return hit;
    const source = sources[index];
    if (!(source instanceof ArrayBuffer)) throw bad('An image is missing.');
    const bytes = new Uint8Array(source);
    const format = sniffImage(bytes);
    if (format !== 'png' && format !== 'jpeg') throw bad('Images must be PNG or JPG.');
    const damaged = () => bad('An image is damaged.');
    if (format === 'png') {
      try {
        validatePng(bytes);
      } catch {
        throw damaged();
      }
    }
    const embedded = await (format === 'png' ? doc.embedPng(bytes) : doc.embedJpg(bytes)).catch(
      () => {
        throw damaged();
      },
    );
    cache.set(index, embedded);
    return embedded;
  };
}

function fontStore(doc: PDFDocument) {
  const cache = new Map<StandardFonts, PDFFont>();
  return async (family: unknown, bold: boolean, italic: boolean): Promise<PDFFont> => {
    if (family !== 'sans' && family !== 'serif' && family !== 'mono') throw bad('Unknown font.');
    const name = FONTS[family][(bold ? 1 : 0) + (italic ? 2 : 0)]!;
    let font = cache.get(name);
    if (!font) {
      font = await doc.embedFont(name);
      cache.set(name, font);
    }
    return font;
  };
}

/** Visual bottom-left of a box, mapped to user space with the angle that keeps it upright. */
function boxOrigin(page: PDFPage, e: Box) {
  const { width: W, height: H } = visualPage(page);
  const w = e.width * W;
  const h = e.height * H;
  const origin = toUserSpace(page, e.x * W, H - e.y * H - h);
  return { ...origin, w, h, W, H };
}

export async function edit(args: EditArgs, ctx: OpContext): Promise<OpOutput> {
  const edits: unknown = args.edits;
  if (!Array.isArray(edits) || edits.length === 0) throw bad('Make at least one change first.');
  if (edits.length > EDIT_LIMITS.edits) {
    throw bad(`Too many changes at once (the limit is ${EDIT_LIMITS.edits}).`);
  }
  const images: unknown = args.images ?? [];
  if (!Array.isArray(images) || images.length > EDIT_LIMITS.images) {
    throw bad(`Too many images (the limit is ${EDIT_LIMITS.images}).`);
  }

  return forFile(args.file.name, async () => {
    const doc = await loadPdf(args.file.bytes);
    const pages = doc.getPages();
    const image = imageStore(doc, images as ArrayBuffer[]);
    const font = fontStore(doc);

    for (const [i, item] of (edits as EditItem[]).entries()) {
      if (typeof item !== 'object' || item === null) throw bad('A change is not valid.');
      const pageIndex: unknown = item.page;
      if (typeof pageIndex !== 'number' || !Number.isInteger(pageIndex)) {
        throw bad('A change is on a page that does not exist.');
      }
      const page = pages[pageIndex];
      if (!page) throw bad('A change is on a page that does not exist.');

      switch (item.kind) {
        case 'text': {
          if (!fraction(item.x) || !fraction(item.y)) throw bad('Text is placed outside the page.');
          if (typeof item.text !== 'string' || item.text.trim() === '') {
            throw bad('A text box is empty.');
          }
          if (item.text.length > EDIT_LIMITS.textLength) throw bad('A text box is too long.');
          const size = item.size;
          if (
            typeof size !== 'number' ||
            !Number.isFinite(size) ||
            size < EDIT_LIMITS.minFontSize ||
            size > EDIT_LIMITS.maxFontSize
          ) {
            throw bad(
              `Text size must be between ${EDIT_LIMITS.minFontSize} and ${EDIT_LIMITS.maxFontSize}.`,
            );
          }
          if (!isBool(item.bold) || !isBool(item.italic)) throw bad('A text style is not valid.');
          const f = await font(item.font, item.bold, item.italic);
          // Tabs are not printable in WinAnsi, and pasted text often has them.
          const lines = item.text.replace(/\r\n?/g, '\n').replace(/\t/g, '    ').split('\n');
          for (const line of lines) assertEncodable(f, line, 'Text');
          const fill = color(item.color);
          const { width: W, height: H } = visualPage(page);
          const ascent = f.heightAtSize(size, { descender: false });
          lines.forEach((line, n) => {
            if (line === '') return;
            const p = toUserSpace(
              page,
              item.x * W,
              H - item.y * H - ascent - n * size * LINE_HEIGHT,
            );
            page.drawText(line, {
              x: p.x,
              y: p.y,
              size,
              font: f,
              color: fill,
              rotate: degrees(p.angle),
            });
          });
          break;
        }
        case 'image': {
          checkBox(item);
          const img = await image(item.image);
          const o = boxOrigin(page, item);
          page.drawImage(img, {
            x: o.x,
            y: o.y,
            width: o.w,
            height: o.h,
            rotate: degrees(o.angle),
          });
          break;
        }
        case 'rectangle':
        case 'ellipse': {
          checkBox(item);
          const stroke = item.stroke === null ? undefined : color(item.stroke);
          const fill = item.fill === null ? undefined : color(item.fill);
          if (!stroke && !fill) throw bad('A shape needs an outline or a fill.');
          const borderWidth = stroke ? strokeWidth(item.strokeWidth) : 0;
          const o = boxOrigin(page, item);
          if (item.kind === 'rectangle') {
            page.drawRectangle({
              x: o.x,
              y: o.y,
              width: o.w,
              height: o.h,
              rotate: degrees(o.angle),
              ...(fill ? { color: fill } : {}),
              ...(stroke ? { borderColor: stroke, borderWidth } : {}),
            });
          } else {
            const centre = toUserSpace(
              page,
              (item.x + item.width / 2) * o.W,
              o.H - (item.y + item.height / 2) * o.H,
            );
            page.drawEllipse({
              x: centre.x,
              y: centre.y,
              xScale: o.w / 2,
              yScale: o.h / 2,
              rotate: degrees(centre.angle),
              ...(fill ? { color: fill } : {}),
              ...(stroke ? { borderColor: stroke, borderWidth } : {}),
            });
          }
          break;
        }
        case 'line': {
          if (![item.x1, item.y1, item.x2, item.y2].every(fraction)) {
            throw bad('A line is placed outside the page.');
          }
          const { width: W, height: H } = visualPage(page);
          const start = toUserSpace(page, item.x1 * W, H - item.y1 * H);
          const end = toUserSpace(page, item.x2 * W, H - item.y2 * H);
          page.drawLine({
            start,
            end,
            thickness: strokeWidth(item.strokeWidth),
            color: color(item.stroke),
          });
          break;
        }
        case 'highlight':
        case 'cover': {
          checkBox(item);
          const o = boxOrigin(page, item);
          page.drawRectangle({
            x: o.x,
            y: o.y,
            width: o.w,
            height: o.h,
            rotate: degrees(o.angle),
            color: color(item.color),
            ...(item.kind === 'highlight'
              ? { opacity: HIGHLIGHT_OPACITY, blendMode: BlendMode.Multiply }
              : {}),
          });
          break;
        }
        default:
          throw bad('A change is not valid.');
      }
      ctx.progress((0.7 * (i + 1)) / edits.length);
    }

    const bytes = await savePdf(doc);
    ctx.progress(1);
    return { files: [{ name: `${baseName(args.file.name)}-edited.pdf`, mime: PDF_MIME, bytes }] };
  });
}
