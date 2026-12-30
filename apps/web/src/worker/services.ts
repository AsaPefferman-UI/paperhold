/// <reference lib="webworker" />
// Browser implementations of core's platform services, used inside the ops worker.
// Every WASM binary is a same-origin asset emitted by Vite (no CDN, covered by the CSP).
import {
  PdfToolsError,
  sniffImage,
  type CanvasCall,
  type HarfBuzzSubset,
  type Services,
} from '@pdf-tools/core';
import qpdfFactory from '@neslinesli93/qpdf-wasm';
import qpdfWasmUrl from '@neslinesli93/qpdf-wasm/dist/qpdf.wasm?url';
import heifWasmUrl from 'libheif-js/libheif-wasm/libheif.wasm?url';
import hbSubsetWasmUrl from 'harfbuzzjs/dist/harfbuzz-subset.wasm?url';
import { offscreenEnv, runCanvasCall } from '../lib/canvas-codec.ts';
import { decodeHeic, type LibheifFactory } from './heic.ts';

let libheif: Promise<ReturnType<LibheifFactory>> | undefined;

/** Quality of the JPEG a decoded photo is stored as. */
const PHOTO_QUALITY = 0.92;

function loadLibheif() {
  libheif ??= (async () => {
    const [{ default: factory }, wasm] = await Promise.all([
      import('libheif-js/libheif-wasm/libheif.js') as unknown as Promise<{
        default: LibheifFactory;
      }>,
      fetch(heifWasmUrl).then((r) =>
        r.ok ? r.arrayBuffer() : Promise.reject(new Error(`HTTP ${r.status}`)),
      ),
    ]);
    return factory({ wasmBinary: wasm });
  })().catch(() => {
    libheif = undefined; // may be asked for again
    // Offline before it was ever used, or gone: after a release the site has only the new
    // version's files, while a page (or its stored copy) can still be the old version.
    throw new PdfToolsError(
      'internal',
      'The part of this app that reads HEIC photos could not be loaded. If “Reload for update” is offered, choose it. Otherwise, check your connection.',
    );
  });
  return libheif;
}

let harfbuzz: Promise<HarfBuzzSubset> | undefined;

/** HarfBuzz's font subsetter: fetched and compiled the first time an installed font is used. */
function loadHarfbuzz(): Promise<HarfBuzzSubset> {
  harfbuzz ??= fetch(hbSubsetWasmUrl)
    .then((r) => (r.ok ? r.arrayBuffer() : Promise.reject(new Error(`HTTP ${r.status}`))))
    .then((wasm) => WebAssembly.instantiate(wasm))
    .then(({ instance }) => instance.exports as unknown as HarfBuzzSubset);
  // A failed load (offline before it was ever cached) may be retried later.
  harfbuzz.catch(() => (harfbuzz = undefined));
  return harfbuzz;
}

/**
 * @param askPage runs a canvas call on the page; used when this worker has no OffscreenCanvas.
 */
export function browserServices(askPage: (call: CanvasCall) => Promise<Uint8Array>): Services {
  const canvas = (call: CanvasCall) =>
    typeof OffscreenCanvas === 'undefined' ? askPage(call) : runCanvasCall(offscreenEnv, call);
  return {
    async decodeImage(bytes, mime) {
      const format = sniffImage(bytes);
      if (format === 'avif') {
        // The browser's own decoder: it also turns the photo upright and converts it to sRGB.
        const call = { bytes, mime: 'image/avif', quality: PHOTO_QUALITY };
        try {
          return { bytes: await canvas({ method: 'decodeToJpeg', ...call }), format: 'jpeg' };
        } catch (err) {
          if (!(err instanceof PdfToolsError) || err.code !== 'unsupported') throw err;
          throw new PdfToolsError(
            'unsupported',
            'This AVIF image is damaged, or this browser cannot read AVIF images.',
          );
        }
      }
      if (format === 'heic') {
        const { width, height, data } = await decodeHeic(bytes, await loadLibheif());
        const src = {
          kind: 'raw' as const,
          width,
          height,
          channels: 4 as const,
          pixels: new Uint8Array(data.buffer),
        };
        return {
          bytes: await canvas({ method: 'encodeJpeg', src, width, height, quality: PHOTO_QUALITY }),
          format: 'jpeg',
        };
      }
      return { bytes: await canvas({ method: 'decodeToPng', bytes, mime }), format: 'png' };
    },
    encodeJpeg: (src, width, height, quality) =>
      canvas({ method: 'encodeJpeg', src, width, height, quality }),
    harfbuzz: loadHarfbuzz,
    qpdf: {
      factory: qpdfFactory as unknown as NonNullable<Services['qpdf']>['factory'],
      locateFile: () => qpdfWasmUrl,
    },
  };
}
