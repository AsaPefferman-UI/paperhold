// inspectText: list the text on pages that Edit PDF can remove, with where it is. Core is the
// only authority on what can be removed; the editor labels runs from pdf.js and only offers a
// run that pdf.js also sees there.
import { PDFArray, PDFName, type PDFPage, PDFRef } from 'pdf-lib';
import { type FontFacts, type InPlaceReason } from '../content/fontmap.ts';
import { apply, type Run } from '../content/interpreter.ts';
import { inPlaceRun, type InPlaceRunReason, pageFontFacts } from '../content/remove.ts';
import { type PageReason, readPageText, sha256 } from '../content/page.ts';
import { PdfToolsError } from '../errors.ts';
import { forFile, loadPdf } from '../pdf.ts';
import type { OpContext, OpOutput } from '../protocol.ts';
import { fromUserSpace, visualPage } from '../stamp.ts';
import { versionsDisagree } from '../content/versions.ts';
import {
  REDACT_PAD,
  type AnnotationKind,
  annotationContext,
  lockOf,
  pageAnnotations,
} from '../content/redact.ts';

export interface InspectTextArgs {
  file: { name: string; bytes: ArrayBuffer };
  /** 0-based pages to inspect; all pages when omitted. */
  pages?: number[];
}

/** A box as fractions of the page as displayed, from the top-left. */
export interface FractionBox {
  x: number;
  y: number;
  width: number;
  height: number;
}

export type TextRunReason = PageReason;

export interface TextRun {
  /** Identifies the run within its page's content (with the page hash). */
  id: number;
  box: FractionBox;
  /** The four corners, in visual fractions, starting at the baseline start. */
  quad: [number, number][];
  /** Counter-clockwise angle of the baseline as displayed, in degrees. */
  angle: number;
  /** Font size as drawn, in points. */
  size: number;
  family: 'sans' | 'serif' | 'mono';
  bold: boolean;
  italic: boolean;
  color: string | null;
  hidden: boolean;
  /** True when it can be removed, otherwise why not. */
  editable: true | TextRunReason;
  /** Removable and drawn upright and unskewed, so a replacement can match it. */
  replaceable: boolean;
  /**
   * Runs with the same group share replacement text (/ActualText) and are removed together:
   * the group's first run id, or null.
   */
  group: number | null;
  /**
   * Edit text, route 1 (ADR 0010): the page font (`PageTextInfo.fonts` key) and horizontal
   * scaling to write new words with, or why this line can't take new words in its own font.
   */
  inPlace:
    | {
        font: string;
        scale: number;
        /** Character and word spacing, as fractions of the font size (em). */
        charSpacing: number;
        wordSpacing: number;
      }
    | InPlaceRunReason
    | InPlaceReason;
}

/** A font the page uses, as Edit text needs it in the editor. */
export interface PageFont {
  /** The page's resource name for it. */
  key: string;
  /** Its name without a subset prefix, e.g. "Georgia" or "ArialMT". */
  name: string;
  /** Every character it can show (at most 4,096), and each one's width in 1/1000 em. */
  chars: string;
  widths: number[];
  /** Word spacing (Tw) applies to its space: a one-byte font whose space is code 32. */
  wordSpacing: boolean;
}

/** An annotation's place on the page, what it is, and whether redaction can take it off alone. */
export interface PageAnnotationBox extends FractionBox {
  kind: AnnotationKind;
  /**
   * A text-only redaction box can't take it off the page (it is also on another page, or a
   * form field whose value shows elsewhere too): a box over it needs the page as a picture.
   */
  locked: boolean;
}

export interface PageTextInfo {
  index: number;
  /** SHA-256 of the page's decoded content: removals must name the same content. */
  hash: string;
  /** Why none of the page's text can be removed, if so. */
  refuse: TextRunReason | null;
  runs: TextRun[];
  /** Areas drawn by embedded graphics (form XObjects), whose text can't be edited. */
  graphics: FractionBox[];
  /**
   * Areas painted by pictures, drawings and shadings (not white-only fills), clamped to the
   * page. A redaction box over one needs the page turned into a picture.
   */
  drawn: FractionBox[];
  /**
   * Every annotation (form field, comment, link), shown or not; the whole page, locked, if
   * they can't be read. A text-only redaction box takes the ones it touches off the page.
   */
  annotations: PageAnnotationBox[];
  /**
   * Other pages (0-based) that draw some of the same content streams. Removing text writes a
   * new stream for this page only, so the text stays on those pages.
   */
  sharedWith: number[];
  /** Fonts that lines on this page can be edited in (see `TextRun.inPlace`). */
  fonts: PageFont[];
  /**
   * How far core looks past a redaction box's edges (`REDACT_PAD`, one point), as fractions of
   * the page's width and height, so the editor's forecast pads the same.
   */
  boxPad: { x: number; y: number };
}

export interface InspectTextResult {
  pages: PageTextInfo[];
}

export const INSPECT_LIMITS = { pages: 10_000, runsPerFile: 200_000 } as const;

const round = (v: number) => Math.round(v * 1e5) / 1e5;

function toFractions(page: PDFPage, x: number, y: number): [number, number] {
  const { width: W, height: H } = visualPage(page);
  const v = fromUserSpace(page, x, y);
  return [round(v.vx / W), round(1 - v.vy / H)];
}

function boxOf(points: [number, number][]): FractionBox {
  const xs = points.map((p) => p[0]);
  const ys = points.map((p) => p[1]);
  const x = Math.min(...xs);
  const y = Math.min(...ys);
  return { x, y, width: round(Math.max(...xs) - x), height: round(Math.max(...ys) - y) };
}

/** A box cut to the page (an area may reach far past it, as a shading does). */
function clampBox(b: FractionBox): FractionBox {
  const x1 = Math.min(1, Math.max(0, b.x));
  const y1 = Math.min(1, Math.max(0, b.y));
  const x2 = Math.min(1, Math.max(0, b.x + b.width));
  const y2 = Math.min(1, Math.max(0, b.y + b.height));
  return { x: x1, y: y1, width: round(x2 - x1), height: round(y2 - y1) };
}

/** Whether a text-to-user matrix is a rotation with uniform scale and no mirror or skew. */
function isSimilarity(m: Run['matrix']): boolean {
  const s = Math.hypot(m[0], m[1]);
  if (!(s > 0)) return false;
  const eps = 1e-3 * s;
  return Math.abs(m[0] - m[3]) <= eps && Math.abs(m[1] + m[2]) <= eps;
}

export function describeRun(
  page: PDFPage,
  run: Run,
  pageRefuse: TextRunReason | null,
): Omit<TextRun, 'inPlace'> {
  const quad = run.quad.map(([x, y]) => toFractions(page, x, y));
  const m = run.matrix;
  const [ox, oy] = apply(m, 0, 0);
  const [dx, dy] = apply(m, 1, 0);
  const a = fromUserSpace(page, ox, oy);
  const b = fromUserSpace(page, dx, dy);
  const angle = round((Math.atan2(b.vy - a.vy, b.vx - a.vx) * 180) / Math.PI);
  const editable = pageRefuse ?? run.refuse ?? true;
  return {
    id: run.id,
    box: boxOf(quad),
    quad,
    angle,
    size: round(Math.abs(run.fontSize) * Math.hypot(m[0], m[1])),
    family: run.family,
    bold: run.bold,
    italic: run.italic,
    color: run.color,
    hidden: run.hidden,
    editable,
    replaceable: editable === true && isSimilarity(m),
    group: run.group,
  };
}

/** Inspect one page of a loaded document. */
/** The page's /Contents references: the entry itself and, for an array, its elements. */
function contentRefs(page: PDFPage): string[] {
  const contents = page.node.get(PDFName.of('Contents'));
  const out: string[] = [];
  if (contents instanceof PDFRef) out.push(String(contents));
  const top = contents instanceof PDFRef ? page.doc.context.lookup(contents) : contents;
  if (top instanceof PDFArray) {
    for (const e of top.asArray()) if (e instanceof PDFRef) out.push(String(e));
  }
  return out;
}

/** For each page, the other pages that share any of its content streams. */
function sharing(pages: PDFPage[]): number[][] {
  const users = new Map<string, number[]>();
  const refs = pages.map(contentRefs);
  refs.forEach((list, i) => {
    for (const r of new Set(list)) {
      const u = users.get(r);
      if (u) u.push(i);
      else users.set(r, [i]);
    }
  });
  return refs.map((list, i) => {
    const others = new Set<number>();
    for (const r of list) for (const j of users.get(r) ?? []) if (j !== i) others.add(j);
    return [...others].sort((a, b) => a - b);
  });
}

/** `REDACT_PAD` as fractions of the page shown; a letter page's when it has no usable size. */
function boxPad(page: PDFPage): PageTextInfo['boxPad'] {
  try {
    const { width, height } = visualPage(page);
    if (width > 0 && height > 0) return { x: REDACT_PAD / width, y: REDACT_PAD / height };
  } catch {
    // No usable media box: any edit of this page is refused as damaged anyway.
  }
  return { x: REDACT_PAD / 612, y: REDACT_PAD / 792 };
}

export async function inspectPage(
  page: PDFPage,
  index: number,
  sharedWith: number[] = [],
  fileRefuse: TextRunReason | null = null,
): Promise<PageTextInfo & { content: Uint8Array | null }> {
  const text = readPageText(page);
  const refuse = fileRefuse ?? text.refuse ?? text.interpretation.refuse;
  const facts = new Map<string, FontFacts | undefined>();
  const fonts: PageFont[] = [];
  const runs = text.interpretation.runs.map((r) => {
    const described = describeRun(page, r, refuse);
    return { ...described, inPlace: inPlaceOf(r, described.editable === true) };
  });
  function inPlaceOf(run: Run, editable: boolean): TextRun['inPlace'] {
    if (!editable) return 'mixed-line';
    const why = inPlaceRun(run);
    if (why) return why;
    const key = run.font!;
    if (!facts.has(key)) {
      const f = pageFontFacts(page, key, text.interpretation.used.get(key));
      facts.set(key, f);
      if (f && !f.refuse) {
        const chars = [...f.codes.keys()];
        fonts.push({
          key,
          name: f.name,
          chars: chars.join(''),
          widths: chars.map((c) => round(f.width(f.codes.get(c)!))),
          wordSpacing: f.codeLength === 1 && f.codes.get(' ') === 32,
        });
      }
    }
    const f = facts.get(key);
    if (!f) return 'font-unreadable';
    const em = (v: number) => (run.fontSize === 0 ? 0 : v / run.fontSize);
    return (
      f.refuse ?? {
        font: key,
        scale: run.scale,
        charSpacing: em(run.charSpacing),
        wordSpacing: em(run.wordSpacing),
      }
    );
  }
  const area = ([x1, y1, x2, y2]: number[]) =>
    boxOf([toFractions(page, x1!, y1!), toFractions(page, x2!, y2!)]);
  const graphics = text.interpretation.forms.map(area);
  const drawn = text.interpretation.paints.map((p) => clampBox(area(p)));
  const annots = pageAnnotations(page);
  const others =
    annots === 'unreadable' || annots.length === 0 ? undefined : annotationContext(page.doc, page);
  const annotations: PageAnnotationBox[] =
    annots === 'unreadable'
      ? [{ x: 0, y: 0, width: 1, height: 1, kind: 'other', locked: true }]
      : annots.map((a) => ({
          ...clampBox(area(a.rect)),
          kind: a.kind,
          // This annotation alone: a box over it is refused if any annotation it touches is.
          locked: lockOf(page.doc, a, others!) !== null,
        }));
  return {
    index,
    hash: await sha256(text.content ?? new Uint8Array(0)),
    refuse,
    runs,
    graphics,
    drawn,
    annotations,
    sharedWith,
    fonts,
    boxPad: boxPad(page),
    content: text.content,
  };
}

export async function inspectText(args: InspectTextArgs, ctx: OpContext): Promise<OpOutput> {
  return forFile(args.file.name, async () => {
    // References with a wrong generation are rewritten (content/refs.ts), so pages and
    // annotations pdf.js may show by object number are seen here too.
    const doc = await loadPdf(args.file.bytes, { onRefs: () => {} });
    const all = doc.getPages();
    const wanted: unknown = args.pages ?? all.map((_, i) => i);
    if (!Array.isArray(wanted) || wanted.length > INSPECT_LIMITS.pages) {
      throw new PdfToolsError('invalid_input', 'Choose the pages to inspect.');
    }
    const shared = sharing(all);
    const fileRefuse = versionsDisagree(new Uint8Array(args.file.bytes))
      ? 'conflicting-versions'
      : null;
    const pages: PageTextInfo[] = [];
    let total = 0;
    for (const [i, p] of (wanted as unknown[]).entries()) {
      if (typeof p !== 'number' || !Number.isInteger(p) || !all[p]) {
        throw new PdfToolsError('invalid_input', 'A page that does not exist was asked for.');
      }
      const info = await inspectPage(all[p], p, shared[p], fileRefuse);
      total += info.runs.length;
      if (total > INSPECT_LIMITS.runsPerFile) {
        throw new PdfToolsError('too_large', 'This PDF has too much text to edit at once.');
      }
      const page: PageTextInfo & { content?: Uint8Array | null } = { ...info };
      delete page.content;
      pages.push(page);
      ctx.progress((i + 1) / wanted.length);
    }
    const data: InspectTextResult = { pages };
    return { files: [], data };
  });
}
