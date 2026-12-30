// The removal proof, in the editor (ADR 0009, 1.6.1). Before a file with anything removed is
// offered, pdf.js reads the original (the bytes the preview showed) and the proof copy (the same
// removals, boxes unpainted, nothing added), and every page must be the same apart from the
// runs core reports it removed (`proofDifference` in core). Pages with removals are also
// rendered and compared outside the removed runs. Every other page must draw the same: its
// pdf.js operator list, with fonts and images compared by digest (`readDrawing`, review 6),
// each optional content marker shown or hidden as the render would, its crop box (review 7),
// and pdf.js's own transparency flag for the page (review 8).
// Any difference refuses: core and pdf.js read the file as different documents, so what was
// removed may not be what the user saw.
// The proof checks that nothing ELSE changed. That the removed text is gone, on every page
// pdf.js shows, is checked by `checkRemoved` (existingText.ts); that pdf.js and core list the
// same pages, by core (`checkPages`, with the page list Edit.tsx sends for every removal).
import {
  PROOF,
  PdfToolsError,
  READ_TWO_WAYS,
  drawingDifference,
  renderChecks,
  inOrder,
  pixelDifference,
  readDrawing,
  proofDifference,
  readPage,
  type FractionBox,
} from '@pdf-tools/core';
import { AnnotationMode, type PDFDocumentProxy } from 'pdfjs-dist';
import { readAhead } from './existingText.ts';
import { MAX_CANVAS_PIXELS, MAX_CANVAS_SIDE, drawPage, openDocument } from './thumbnails.ts';

export interface ProofPlan {
  /** Per page (0-based) with removals: the boxes of the runs core removed, from inspectText. */
  removed: Map<number, FractionBox[]>;
  /** Pages saved as pictures (0-based). */
  pictures: Set<number>;
  /** Per page: text-only redaction boxes, which remove the annotations they cover. */
  covers: Map<number, FractionBox[]>;
}

/**
 * Whether every page is compared (text and annotations on every page, and what every page
 * without removals draws), or only the pages with removals (every page's size and turn are
 * always compared, which checks the page order). On: a page the user didn't edit can show
 * other text (review 3b) or other graphics (reviews 5 and 6) in the saved file than in the
 * original. Off is for measuring only.
 */
export const PROOF_ALL_PAGES = true;

/** Pages read at once: drawings decode every image, so this bounds memory. */
const READ_AHEAD = 8;

const refuse = (why: string): never => {
  // The reason is for whoever debugs a refusal; the user sees the plain message.
  console.warn(`Removal proof failed: ${why}`);
  throw new PdfToolsError('invalid_input', READ_TWO_WAYS);
};

/** Throws `invalid_input` unless the proof copy reads as the original minus the removed runs. */
export async function proveRemoval(
  original: ArrayBuffer,
  proof: Uint8Array,
  plan: ProofPlan,
  options: { signal?: AbortSignal; onProgress?: (f: number) => void; allPages?: boolean } = {},
): Promise<void> {
  const started = performance.now();
  const a = await openDocument(original, false, true);
  const b = await openDocument(proof, false, true);
  const fonts = [new Map<string, Promise<string>>(), new Map<string, Promise<string>>()];
  // What the canvas asks for every OC marker; the same object the preview renders with.
  const oc = await Promise.all(
    [a.doc, b.doc].map((d) => d.getOptionalContentConfig({ intent: 'display' })),
  );
  const stop = () => {
    if (options.signal?.aborted) throw new PdfToolsError('cancelled');
  };
  try {
    if (a.doc.numPages !== b.doc.numPages) refuse('the page count differs');
    const edited = new Set([...plan.removed.keys(), ...plan.pictures, ...plan.covers.keys()]);
    const all = Array.from({ length: a.doc.numPages }, (_, i) => i);
    const pages = (options.allPages ?? PROOF_ALL_PAGES) ? all : [...edited].sort((x, y) => x - y);
    if (pages.length < all.length) {
      // Only when some pages aren't read below (PROOF_ALL_PAGES off): `proofDifference`
      // compares the size and turn of every page it reads, which checks the page order.
      const shape = async (i: number) => {
        stop();
        return Promise.all(
          [a.doc, b.doc].map(async (d) => {
            const p = await d.getPage(i + 1);
            const v = p.getViewport({ scale: 1 });
            return `${Math.round(v.width * 100)}x${Math.round(v.height * 100)}@${p.rotate}`;
          }),
        );
      };
      for await (const [i, [x, y]] of readAhead(all, shape, 32)) {
        if (x !== y) refuse(`page ${i + 1} has another size or turn`);
      }
    }
    let done = 0;
    // Every page's drawing is asked for in page order in both files, edited pages too, so
    // pdf.js's transparency flags are computed as in a viewer opened at page 1 (review 9; the
    // other document-wide caches are left to the first gate, `orderProblem`, review 10).
    const turns = [inOrder(), inOrder()];
    const read = async (i: number) => {
      // Taken now, in page order: `readAhead` starts reads in order.
      const turn = [turns[0]!(), turns[1]!()];
      try {
        stop();
        const [pa, pb] = await Promise.all([a.doc.getPage(i + 1), b.doc.getPage(i + 1)]);
        try {
          const [drawn, before, after] = await Promise.all([
            Promise.all([
              readDrawing(pa, oc[0]!, fonts[0], turn[0]),
              readDrawing(pb, oc[1]!, fonts[1], turn[1]),
            ]),
            readPage(pa),
            readPage(pb),
          ]);
          // Edited pages are rendered below instead (pixels outside the masks), so what
          // `drawingDifference` checks (font and image digests, optional content, the
          // transparency flag) is not checked on them; that includes a page whose Redact box
          // took nothing (ADR 0009, the review of #68). Size, unit and turn still are.
          return { before, after, drawn: edited.has(i) ? null : drawn };
        } catch (err) {
          if (err instanceof PdfToolsError) throw err;
          // pdf.js couldn't give a page's drawing: nothing proves the saved page is the same.
          return refuse(`page ${i + 1}: ${err instanceof Error ? err.message : String(err)}`);
        } finally {
          pa.cleanup();
          pb.cleanup();
        }
      } finally {
        // A page that failed before its drawing was asked for must not hold up the next.
        turn[0]!.done();
        turn[1]!.done();
      }
    };
    const masks = new Map<number, ReturnType<typeof renderChecks>>();
    for await (const [i, { before, after, drawn }] of readAhead(pages, read, READ_AHEAD)) {
      const covers = plan.covers.get(i) ?? [];
      const removed = plan.removed.get(i) ?? [];
      const why = proofDifference(before, after, removed, plan.pictures.has(i), covers);
      if (why) refuse(`page ${i + 1}: ${why}`);
      const other = drawn && drawingDifference(drawn[0], drawn[1]);
      if (other) refuse(`page ${i + 1}: ${other}`);
      // Rendered below (`renderChecks`): with annotations, masking what was taken off; and
      // without them, so a large removed annotation's mask hides nothing of the page.
      if (edited.has(i) && !plan.pictures.has(i))
        masks.set(i, renderChecks(before, after, removed));
      options.onProgress?.(++done / (pages.length + edited.size));
    }
    for (const [i, checks] of masks) {
      for (const check of checks) {
        stop();
        const changed = await renderedDifference(
          a.doc,
          b.doc,
          i,
          check.masks,
          check.annotations,
          options.signal,
        );
        if (changed > PROOF.pixels) refuse(`page ${i + 1}: ${changed} pixels differ`);
      }
      options.onProgress?.(++done / (pages.length + edited.size));
    }
  } finally {
    await a.destroy();
    await b.destroy();
    // Read by the perf check (e2e/perf/edit.perf.ts).
    performance.measure('paperhold-proof', { start: started });
  }
}

/** Pixels of page `index` (0-based) that differ between the two files, outside `boxes`. */
async function renderedDifference(
  a: PDFDocumentProxy,
  b: PDFDocumentProxy,
  index: number,
  boxes: FractionBox[],
  annotations: boolean,
  signal: AbortSignal | undefined,
): Promise<number> {
  const first = await a.getPage(index + 1);
  const base = first.getViewport({ scale: 1 });
  const scale = Math.min(
    2,
    Math.sqrt(MAX_CANVAS_PIXELS / (base.width * base.height)),
    MAX_CANVAS_SIDE / Math.max(base.width, base.height),
  );
  const draw = async (doc: PDFDocumentProxy) => {
    const page = doc === a ? first : await doc.getPage(index + 1);
    const viewport = page.getViewport({ scale });
    const canvas = document.createElement('canvas');
    canvas.width = Math.ceil(viewport.width);
    canvas.height = Math.ceil(viewport.height);
    const g = canvas.getContext('2d', { alpha: false, willReadFrequently: true });
    if (!g) throw new PdfToolsError('internal');
    try {
      g.fillStyle = '#ffffff';
      g.fillRect(0, 0, canvas.width, canvas.height);
      await drawPage(
        page,
        {
          canvas,
          viewport,
          background: '#ffffff',
          annotationMode: annotations ? AnnotationMode.ENABLE : AnnotationMode.DISABLE,
        },
        signal,
      );
      return {
        data: g.getImageData(0, 0, canvas.width, canvas.height).data,
        w: canvas.width,
        h: canvas.height,
      };
    } finally {
      page.cleanup();
      canvas.width = 0;
    }
  };
  const x = await draw(a);
  const y = await draw(b);
  if (x.w !== y.w || x.h !== y.h) return x.w * x.h;
  const padX = (PROOF.maskPadPt / base.width) * x.w;
  const padY = (PROOF.maskPadPt / base.height) * x.h;
  const masks = boxes.map(
    (r) =>
      [
        r.x * x.w - padX,
        r.y * x.h - padY,
        (r.x + r.width) * x.w + padX,
        (r.y + r.height) * x.h + padY,
      ] as [number, number, number, number],
  );
  return pixelDifference(x.data, y.data, x.w, x.h, masks);
}
