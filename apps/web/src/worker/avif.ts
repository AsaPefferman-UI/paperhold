import { PdfToolsError, pictureTurn, type CanvasCall } from '@pdf-tools/core';

/**
 * A plain green AVIF, stored as 32 x 16 with a quarter turn, in Display P3. Browsers don't agree
 * on what they do with either: Playwright's WebKit on Linux leaves out the turn, and Firefox the
 * profile when its colour management is off.
 */
const SAMPLE =
  'AAAAIGZ0eXBhdmlmAAAAAGF2aWZtaWYxbWlhZk1BMUEAAALibWV0YQAAAAAAAAAhaGRscgAAAAAAAAAAcGljdAAAAAAAAAAAAAAAAAAAAAAOcGl0bQAAAAAAAQAAAB5pbG9jAAAAAEQAAAEAAQAAAAEAAAMKAAAAJAAAAChpaW5mAAAAAAABAAAAGmluZmUCAAAAAAEAAGF2MDFDb2xvcgAAAAJhaXBycAAAAkBpcGNvAAAAFGlzcGUAAAAAAAAAIAAAABAAAAAQcGl4aQAAAAADCAgIAAAADGF2MUOBIAAAAAAB7GNvbHJwcm9mAAAB4AAAAAACQAAAbW50clJHQiBYWVogB+oADAAdAAAAAAAAYWNzcAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAPbWAAEAAAAA0y0AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAJZGVzYwAAAPAAAABkY3BydAAAAVQAAAAMd3RwdAAAAWAAAAAUclhZWgAAAXQAAAAUZ1hZWgAAAYgAAAAUYlhZWgAAAZwAAAAUclRSQwAAAbAAAAAQZ1RSQwAAAcAAAAAQYlRSQwAAAdAAAAAQZGVzYwAAAAAAAAAIVGVzdCBQMwAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAHRleHQAAAAAQ0MwAFhZWiAAAAAAAAD21gABAAAAANMtWFlaIAAAAAAAAIPeAAA9v////7hYWVogAAAAAAAASsEAALE0AAAKulhZWiAAAAAAAAAoOAAAEQ0AAMi7Y3VydgAAAAAAAAABAjMAAGN1cnYAAAAAAAAAAQIzAABjdXJ2AAAAAAAAAAECMwAAAAAAE2NvbHJuY2x4AAIAAgAGgAAAAAlpcm90AwAAABlpcG1hAAAAAAAAAAEAAQYBAoMEBYYAAAAsbWRhdBIACgg4EP/tIEBA0jIWEQIjUoAA8gAArrGZAzr36yuuYIaewA==';

/** What this browser's own decoder takes care of. */
interface Applies {
  turn: boolean;
  profile: boolean;
}

async function askBrowser(canvas: (call: CanvasCall) => Promise<Uint8Array>): Promise<Applies> {
  const bytes = Uint8Array.from(atob(SAMPLE), (c) => c.charCodeAt(0));
  const [width, height, , , blue] = await canvas({ method: 'sample', bytes, mime: 'image/avif' });
  // The green is stored as (40, 180, 60), which in sRGB is (0, 185, 23).
  return { turn: height! > width!, profile: blue! < 42 };
}

/**
 * Decodes AVIFs with the browser's own decoder, and does what that leaves undone: the photo comes
 * out upright, and `converted` says whether its colours are sRGB or still those of its profile.
 */
export function avifDecoder(canvas: (call: CanvasCall) => Promise<Uint8Array>, quality: number) {
  let applies: Promise<Applies> | undefined;
  return async (bytes: Uint8Array) => {
    let does: Applies;
    try {
      does = await (applies ??= askBrowser(canvas));
    } catch {
      applies = undefined;
      throw new PdfToolsError('unsupported', 'This browser cannot read AVIF images.');
    }
    const turn = does.turn ? {} : { turn: pictureTurn(bytes) };
    try {
      const jpeg = await canvas({
        method: 'decodeToJpeg',
        bytes,
        mime: 'image/avif',
        quality,
        ...turn,
      });
      return { bytes: jpeg, format: 'jpeg' as const, converted: does.profile };
    } catch (err) {
      if (!(err instanceof PdfToolsError) || err.code !== 'unsupported') throw err;
      throw new PdfToolsError(
        'damaged',
        'This AVIF image is damaged or uses an unsupported feature.',
      );
    }
  };
}
