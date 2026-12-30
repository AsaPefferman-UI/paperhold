// Page thumbnails with pdf.js. Parsing runs in pdf.js's own worker; only drawing the small
// bitmaps happens on the main thread. Loaded lazily by the tools that show pages.
import { PdfToolsError, type PageRenderer } from '@pdf-tools/core';
import {
  AnnotationMode,
  getDocument,
  GlobalWorkerOptions,
  PasswordException,
  type PDFDocumentProxy,
  type PDFPageProxy,
} from 'pdfjs-dist';
import workerUrl from 'pdfjs-dist/build/pdf.worker.min.mjs?url';

GlobalWorkerOptions.workerSrc = workerUrl;

export interface PageInfo {
  /** The page's own /Rotate, so the UI can add to it. */
  rotation: number;
  /** Width / height as displayed. */
  aspect: number;
  /** Size as displayed, in PDF points (crop box, /Rotate applied). */
  width: number;
  height: number;
}

/**
 * Open a PDF with pdf.js, which takes ownership of (detaches) the buffer it is given: so `bytes`
 * is copied, unless the caller gives it up with `take` (a buffer read for this call only). Large
 * files make each copy count, so callers pass their bytes as they are and let this copy once.
 */
export async function openDocument(
  bytes: ArrayBuffer | Uint8Array,
  take = false,
  /** Images arrive as bytes, not bitmaps, so the removal proof can compare them. */
  exactImages = false,
): Promise<{ doc: PDFDocumentProxy; destroy: () => Promise<void> }> {
  const data = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  const task = getDocument({
    data: take ? data : data.slice(),
    wasmUrl: `${__PDFJS_BASE__}wasm/`,
    cMapUrl: `${__PDFJS_BASE__}cmaps/`,
    standardFontDataUrl: `${__PDFJS_BASE__}standard_fonts/`,
    iccUrl: `${__PDFJS_BASE__}iccs/`,
    enableXfa: false,
    // Guard against image bombs: skip images above ~64 megapixels in previews.
    maxImageSize: 64_000_000,
    ...(exactImages ? { isOffscreenCanvasSupported: false } : {}),
  });
  try {
    return { doc: await task.promise, destroy: () => task.destroy() };
  } catch (err) {
    void task.destroy();
    if (err instanceof PasswordException) throw new PdfToolsError('encrypted');
    throw new PdfToolsError('damaged');
  }
}

/**
 * Largest canvas drawn, in pixels and per side: under the smallest browser limits (Safari allows
 * about 16.7 million pixels). A larger request is drawn at this size and scaled up on screen.
 */
export const MAX_CANVAS_PIXELS = 16_000_000;
export const MAX_CANVAS_SIDE = 16_000;

/**
 * Draw a page, until `signal` stops it. pdf.js draws from animation frames and those don't always
 * come, so a stop has to end the drawing itself: whoever waits for it would wait for ever.
 */
export async function drawPage(
  page: PDFPageProxy,
  params: Parameters<PDFPageProxy['render']>[0],
  signal?: AbortSignal,
): Promise<void> {
  if (signal?.aborted) throw new PdfToolsError('cancelled');
  const task = page.render(params);
  const stop = () => task.cancel();
  signal?.addEventListener('abort', stop, { once: true });
  try {
    await task.promise;
  } catch (err) {
    throw signal?.aborted ? new PdfToolsError('cancelled') : err;
  } finally {
    signal?.removeEventListener('abort', stop);
  }
}

/** Render one page to an object URL of a PNG `width` CSS pixels wide (device-pixel aware). */
export async function renderThumbnail(
  doc: PDFDocumentProxy,
  pageNumber: number,
  width: number,
): Promise<{ url: string; info: PageInfo }> {
  const page = await doc.getPage(pageNumber);
  const base = page.getViewport({ scale: 1 });
  const wanted = (width * Math.min(2, globalThis.devicePixelRatio || 1)) / base.width;
  const scale = Math.min(
    wanted,
    Math.sqrt(MAX_CANVAS_PIXELS / (base.width * base.height)),
    MAX_CANVAS_SIDE / Math.max(base.width, base.height),
  );
  const viewport = page.getViewport({ scale });
  const canvas = document.createElement('canvas');
  canvas.width = Math.ceil(viewport.width);
  canvas.height = Math.ceil(viewport.height);
  await page.render({ canvas, viewport }).promise;
  const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, 'image/png'));
  page.cleanup();
  if (!blob) throw new PdfToolsError('internal');
  return {
    url: URL.createObjectURL(blob),
    info: {
      rotation: page.rotate,
      aspect: base.width / base.height,
      width: base.width,
      height: base.height,
    },
  };
}

/** Density of a redacted page's picture, unless the page is too large for a canvas. */
export const PICTURE_DPI = 200;

/**
 * Whether pdf.js draws nothing inside each box (fractions of the page as shown) on a page of
 * an open document: the redaction check's pixel reader. It renders as a viewer would (white
 * page, annotations shown) at 2 pixels per point or more, and looks inside each box one pixel in
 * from its edges (a stroke just outside may spill a pixel in); anything but near-white counts.
 * Returns how many boxes have something drawn in them, or can't be checked.
 */
export async function drawnUnder(
  doc: PDFDocumentProxy,
  index: number,
  boxes: PageBox[],
  signal?: AbortSignal,
): Promise<number> {
  const page = await doc.getPage(index + 1);
  const base = page.getViewport({ scale: 1 });
  const scale = Math.min(
    2,
    Math.sqrt(MAX_CANVAS_PIXELS / (base.width * base.height)),
    MAX_CANVAS_SIDE / Math.max(base.width, base.height),
  );
  // Coarser than that, faint or small marks could be missed.
  if (scale < 2) {
    page.cleanup();
    return boxes.length;
  }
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
      { canvas, viewport, background: '#ffffff', annotationMode: AnnotationMode.ENABLE },
      signal,
    );
    let marked = 0;
    const inset = 1;
    for (const b of boxes) {
      const x1 = Math.ceil(b.x * canvas.width) + inset;
      const y1 = Math.ceil(b.y * canvas.height) + inset;
      const x2 = Math.floor((b.x + b.width) * canvas.width) - inset;
      const y2 = Math.floor((b.y + b.height) * canvas.height) - inset;
      // A box too thin to look inside can't be checked.
      if (x2 <= x1 || y2 <= y1) {
        marked++;
        continue;
      }
      const px = g.getImageData(x1, y1, x2 - x1, y2 - y1).data;
      for (let i = 0; i < px.length; i += 4) {
        if (Math.min(px[i]!, px[i + 1]!, px[i + 2]!) < 250) {
          marked++;
          break;
        }
      }
    }
    return marked;
  } finally {
    page.cleanup();
    canvas.width = 0;
  }
}

/**
 * Redaction: draw page `index` (0-based) on white at up to PICTURE_DPI, form fields and comments
 * included, paint `boxes` black (rounded outwards to whole pixels), and return it as a PNG.
 * Core checks every pixel inside the boxes is black before it uses the picture.
 */
export async function renderPicture(
  bytes: ArrayBuffer,
  index: number,
  boxes: PageBox[],
  signal?: AbortSignal,
): Promise<Blob> {
  const { doc, destroy } = await openDocument(bytes);
  try {
    const page = await doc.getPage(index + 1);
    const base = page.getViewport({ scale: 1 });
    const scale = Math.min(
      PICTURE_DPI / 72,
      Math.sqrt(MAX_CANVAS_PIXELS / (base.width * base.height)),
      MAX_CANVAS_SIDE / Math.max(base.width, base.height),
    );
    if (scale < 1)
      throw new PdfToolsError('too_large', 'This page is too large to turn into a picture.');
    const viewport = page.getViewport({ scale });
    const canvas = document.createElement('canvas');
    canvas.width = Math.ceil(viewport.width);
    canvas.height = Math.ceil(viewport.height);
    const g = canvas.getContext('2d', { alpha: false });
    if (!g) throw new PdfToolsError('internal');
    g.fillStyle = '#ffffff';
    g.fillRect(0, 0, canvas.width, canvas.height);
    await drawPage(
      page,
      { canvas, viewport, background: '#ffffff', annotationMode: AnnotationMode.ENABLE },
      signal,
    );
    g.fillStyle = '#000000';
    for (const b of boxes) {
      const x = Math.floor(b.x * canvas.width);
      const y = Math.floor(b.y * canvas.height);
      g.fillRect(
        x,
        y,
        Math.ceil((b.x + b.width) * canvas.width) - x,
        Math.ceil((b.y + b.height) * canvas.height) - y,
      );
    }
    page.cleanup();
    const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, 'image/png'));
    // Free the canvas memory at once (large pages).
    canvas.width = 0;
    if (!blob) throw new PdfToolsError('internal');
    return blob;
  } finally {
    await destroy();
  }
}

/** A box as fractions of the page as displayed, measured from the top-left. */
export interface PageBox {
  x: number;
  y: number;
  width: number;
  height: number;
}

/** Where the page's visible annotations (form fields, comments, links) are. */
export async function annotationBoxes(
  doc: PDFDocumentProxy,
  pageNumber: number,
): Promise<PageBox[]> {
  const page = await doc.getPage(pageNumber);
  const viewport = page.getViewport({ scale: 1 });
  const annotations = (await page.getAnnotations({ intent: 'display' })) as {
    subtype?: string;
    rect?: number[];
  }[];
  // Information only: entries that cannot be read are left out, never an error.
  return annotations.flatMap((a) => {
    if (!a || a.subtype === 'Popup' || !Array.isArray(a.rect) || a.rect.length !== 4) return [];
    if (!a.rect.every((v) => typeof v === 'number' && Number.isFinite(v))) return [];
    const [x1, y1] = viewport.convertToViewportPoint(a.rect[0]!, a.rect[1]!) as number[];
    const [x2, y2] = viewport.convertToViewportPoint(a.rect[2]!, a.rect[3]!) as number[];
    if (![x1, y1, x2, y2].every((v) => Number.isFinite(v))) return [];
    return [
      {
        x: Math.min(x1!, x2!) / viewport.width,
        y: Math.min(y1!, y2!) / viewport.height,
        width: Math.abs(x2! - x1!) / viewport.width,
        height: Math.abs(y2! - y1!) / viewport.height,
      },
    ];
  });
}

/**
 * A full-resolution page renderer for OCR and PDF to images (runs pdf.js on this page). Once
 * `signal` stops it, nothing here is waited for any more: drawing can stand still, since pdf.js
 * draws from animation frames and those don't always come. `destroy` still cancels it.
 */
export async function pageRenderer(
  bytes: ArrayBuffer,
  signal: AbortSignal,
): Promise<PageRenderer & { destroy: () => Promise<void> }> {
  const stopped = new Promise<never>((_, reject) => {
    const stop = () => reject(new PdfToolsError('cancelled'));
    if (signal.aborted) stop();
    else signal.addEventListener('abort', stop, { once: true });
  });
  stopped.catch(() => {}); // not every stop is waited for
  const orStop = <T>(work: Promise<T>) => Promise.race([work, stopped]);

  const opening = openDocument(bytes);
  const { doc, destroy } = await orStop(opening).catch((err: unknown) => {
    opening.then(
      (late) => late.destroy(),
      () => {},
    );
    throw err;
  });
  const renderer: PageRenderer = {
    pageCount: doc.numPages,
    async pageSize(index) {
      const v = (await doc.getPage(index + 1)).getViewport({ scale: 1 });
      return { width: v.width, height: v.height };
    },
    async render(index, scale, type, quality) {
      const page = await doc.getPage(index + 1);
      const viewport = page.getViewport({ scale });
      const canvas = document.createElement('canvas');
      canvas.width = Math.ceil(viewport.width);
      canvas.height = Math.ceil(viewport.height);
      const ctx = canvas.getContext('2d')!;
      // JPEG has no transparency: paint white first so empty areas are not black.
      ctx.fillStyle = 'white';
      ctx.fillRect(0, 0, canvas.width, canvas.height);
      await page.render({ canvas, viewport }).promise;
      const blob = await new Promise<Blob | null>((resolve) =>
        canvas.toBlob(resolve, type === 'png' ? 'image/png' : 'image/jpeg', quality),
      );
      page.cleanup();
      canvas.width = canvas.height = 0; // release the bitmap memory now
      if (!blob)
        throw new PdfToolsError('too_large', 'A page was too large to turn into an image.');
      return new Uint8Array(await blob.arrayBuffer());
    },
  };
  return {
    pageCount: renderer.pageCount,
    pageSize: (...args) => orStop(renderer.pageSize(...args)),
    render: (...args) => orStop(renderer.render(...args)),
    destroy: () => orStop(destroy()),
  };
}
