import { PdfToolsError } from './errors.ts';

const MB = 1024 * 1024;

export interface Limits {
  /** Above this, the UI warns that processing may be slow or run out of memory. */
  warnBytes: number;
  /** Above this, files are refused. */
  maxBytes: number;
  /** Total pages an operation will touch. Guards against page-tree bombs. */
  maxPages: number;
  /** Per-operation wall clock before the worker is terminated. */
  timeoutMs: number;
}

export const DEFAULT_LIMITS: Limits = {
  warnBytes: 200 * MB,
  maxBytes: 1024 * MB,
  maxPages: 10_000,
  timeoutMs: 5 * 60_000,
};

export type SizeVerdict = 'ok' | 'warn';

/** Throws `too_large` above the cap; returns 'warn' above the warning threshold. */
export function checkFileSize(bytes: number, limits: Limits = DEFAULT_LIMITS): SizeVerdict {
  if (bytes > limits.maxBytes) {
    throw new PdfToolsError(
      'too_large',
      `This file is ${formatBytes(bytes)}. The limit is ${formatBytes(limits.maxBytes)}.`,
    );
  }
  return bytes > limits.warnBytes ? 'warn' : 'ok';
}

export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < MB) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * MB) return `${(bytes / MB).toFixed(1)} MB`;
  return `${(bytes / (1024 * MB)).toFixed(2)} GB`;
}

/** Edit PDF bounds, shared by the op and the editor. */
export const EDIT_LIMITS = {
  edits: 2000,
  images: 50,
  textLength: 5000,
  minFontSize: 4,
  maxFontSize: 200,
  maxStrokeWidth: 50,
  /** Text runs removed per page in one save. */
  removeRuns: 20_000,
  /** Installed fonts (Edit text, route 2): distinct fonts per save, bytes per font and in all. */
  maxFonts: 8,
  maxFontBytes: 25 * MB,
  maxFontBytesTotal: 64 * MB,
  maxGlyphs: 65_535,
} as const;

/**
 * Strokes of Edit PDF's tick and cross, as fractions of their box from the top-left
 * (x1, y1, x2, y2), shared with the editor's preview.
 */
export const MARK_STROKES: Record<
  'tick' | 'cross',
  readonly (readonly [number, number, number, number])[]
> = {
  tick: [
    [0.12, 0.55, 0.4, 0.85],
    [0.4, 0.85, 0.88, 0.15],
  ],
  cross: [
    [0.15, 0.15, 0.85, 0.85],
    [0.85, 0.15, 0.15, 0.85],
  ],
};

/** Edit PDF line height as a multiple of the font size, shared with the editor's preview. */
export const LINE_HEIGHT = 1.2;

/**
 * Where Edit PDF puts the first baseline of a text box, below its top, as a multiple of the font
 * size (the standard fonts' ascender). The editor's preview offsets its text to match.
 */
export const TEXT_ASCENT = { sans: 0.718, serif: 0.683, mono: 0.629 } as const;

/**
 * Edit PDF: a shape's outline is at most half its shorter side (in points), so it never spills
 * out of the box; at that width the shape is solid. The op and the editor's preview both use it.
 */
export function shapeStroke(strokeWidth: number, widthPt: number, heightPt: number): number {
  return Math.min(strokeWidth, widthPt / 2, heightPt / 2);
}
