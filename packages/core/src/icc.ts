// Embedded ICC colour profiles: find them in JPEG, PNG and HEIF/AVIF files, and attach them to
// the PDF image so viewers colour-manage it. Without this, a Display P3 photo (every recent
// iPhone) is read as sRGB and its saturated colours come out dull.
import { Unzlib } from 'fflate';
import { PDFName, PDFRawStream, type PDFDocument, type PDFImage, type PDFRef } from 'pdf-lib';
import type { ImageFormat } from './images.ts';

export interface IccProfile {
  bytes: Uint8Array;
  /** Colour components the profile describes: 1 (grey) or 3 (RGB). */
  components: 1 | 3;
}

/** Larger than any real RGB or grey display profile (Display P3 is 536 bytes, sRGB 3 KB). */
export const MAX_ICC_BYTES = 1 << 20;

const ascii = (b: Uint8Array, at: number, len: number) =>
  String.fromCharCode(...b.subarray(at, at + len));
const view = (b: Uint8Array) => new DataView(b.buffer, b.byteOffset, b.byteLength);

/**
 * Check an ICC profile's header and tag table. Returns the profile trimmed to its declared size,
 * or undefined if it is damaged, too large, or not an RGB or grey profile.
 */
export function parseIccProfile(b: Uint8Array): IccProfile | undefined {
  if (b.length < 132) return undefined;
  const v = view(b);
  const size = v.getUint32(0);
  if (size < 132 || size > b.length || size > MAX_ICC_BYTES) return undefined;
  if (ascii(b, 36, 4) !== 'acsp') return undefined;
  // Only the device classes and ICC versions (2 to 4) a PDF /ICCBased colour space allows:
  // device-link, abstract, named-colour and v5 (iccMAX) profiles are not valid there.
  if (!['scnr', 'mntr', 'prtr', 'spac'].includes(ascii(b, 12, 4))) return undefined;
  if (b[8]! < 2 || b[8]! > 4) return undefined;
  const space = ascii(b, 16, 4);
  const components = space === 'RGB ' ? 3 : space === 'GRAY' ? 1 : undefined;
  if (!components || !['XYZ ', 'Lab '].includes(ascii(b, 20, 4))) return undefined;
  const tags = v.getUint32(128);
  if (132 + tags * 12 > size) return undefined;
  for (let t = 0; t < tags; t++) {
    const offset = v.getUint32(132 + t * 12 + 4);
    const length = v.getUint32(132 + t * 12 + 8);
    if (offset + length > size) return undefined;
  }
  return { bytes: b.slice(0, size), components };
}

// sRGB primaries as an ICC profile stores them (D50-adapted XYZ).
const SRGB_PRIMARIES: Record<string, [number, number, number]> = {
  rXYZ: [0.4361, 0.2225, 0.0139],
  gXYZ: [0.3851, 0.7169, 0.0971],
  bXYZ: [0.1431, 0.0606, 0.7141],
};

/**
 * True for a matrix profile with sRGB primaries. Such images already look right as /DeviceRGB,
 * so we leave them as they were (and save the 3 KB a full sRGB profile would add per file).
 */
export function hasSrgbPrimaries(p: IccProfile): boolean {
  if (p.components !== 3) return false;
  const v = view(p.bytes);
  const tags = v.getUint32(128);
  let matched = 0;
  for (let t = 0; t < tags; t++) {
    const entry = 132 + t * 12;
    const want = SRGB_PRIMARIES[ascii(p.bytes, entry, 4)];
    if (!want) continue;
    const offset = v.getUint32(entry + 4);
    if (v.getUint32(entry + 8) < 20 || ascii(p.bytes, offset, 4) !== 'XYZ ') return false;
    for (let i = 0; i < 3; i++) {
      if (Math.abs(v.getInt32(offset + 8 + i * 4) / 65536 - want[i]!) > 0.005) return false;
    }
    matched++;
  }
  return matched === 3;
}

function jpegProfile(b: Uint8Array): Uint8Array | undefined {
  const v = view(b);
  const chunks: Uint8Array[] = [];
  let count = 0;
  let i = 2;
  while (i + 4 <= b.length && b[i] === 0xff) {
    const marker = b[i + 1]!;
    if (marker === 0xff) {
      i++; // fill byte
      continue;
    }
    if (marker === 0xda || marker === 0xd9) break; // start of scan / end of image
    const len = v.getUint16(i + 2);
    if (len < 2 || i + 2 + len > b.length) return undefined;
    // APP2 "ICC_PROFILE\0", sequence number (1-based), chunk count, data.
    if (marker === 0xe2 && len >= 16 && ascii(b, i + 4, 12) === 'ICC_PROFILE\0') {
      const seq = b[i + 16]!;
      const total = b[i + 17]!;
      if (!total || seq < 1 || seq > total || (count && total !== count)) return undefined;
      count = total;
      chunks[seq - 1] ??= b.subarray(i + 18, i + 2 + len); // a repeated set: the first wins
    }
    i += 2 + len;
  }
  if (!count) return undefined;
  const parts: Uint8Array[] = [];
  for (let s = 0; s < count; s++) {
    const part = chunks[s];
    if (!part) return undefined; // a chunk is missing
    parts.push(part);
  }
  return concat(parts);
}

function pngProfile(b: Uint8Array): Uint8Array | undefined {
  const v = view(b);
  let o = 8;
  while (o + 12 <= b.length) {
    const len = v.getUint32(o);
    const type = ascii(b, o + 4, 4);
    if (o + 12 + len > b.length || type === 'IDAT' || type === 'IEND') return undefined;
    if (type === 'iCCP') {
      const data = b.subarray(o + 8, o + 8 + len);
      const nul = data.indexOf(0);
      // Profile name (1-79 bytes), NUL, compression method 0 (zlib), compressed profile.
      if (nul < 1 || nul > 79 || data[nul + 1] !== 0) return undefined;
      return inflateCapped(data.subarray(nul + 2), MAX_ICC_BYTES);
    }
    o += 12 + len;
  }
  return undefined;
}

/**
 * Inflate zlib data, giving up as soon as the output passes `cap`. Input is fed in small pieces
 * so a "zip bomb" costs at most a few MB of work: fflate's one-shot inflate truncates at a full
 * output buffer, but first decodes the rest of the current block, which can be the whole stream.
 */
function inflateCapped(data: Uint8Array, cap: number): Uint8Array | undefined {
  if (data.length > cap) return undefined; // a profile never compresses to more than itself
  const parts: Uint8Array[] = [];
  let total = 0;
  let ended = false;
  const z = new Unzlib((chunk, final) => {
    total += chunk.length;
    if (total <= cap) parts.push(chunk.slice());
    if (final) ended = true;
  });
  try {
    for (let o = 0; o < data.length && total <= cap; o += 4096) {
      z.push(data.subarray(o, o + 4096), o + 4096 >= data.length);
    }
  } catch {
    return undefined;
  }
  return ended && total <= cap ? concat(parts) : undefined;
}

interface Box {
  type: string;
  /** Payload, after the size and type. */
  body: Uint8Array;
}

function* boxes(b: Uint8Array): Generator<Box> {
  const v = view(b);
  let o = 0;
  while (o + 8 <= b.length) {
    let size = v.getUint32(o);
    let header = 8;
    if (size === 1) {
      if (o + 16 > b.length || v.getUint32(o + 8) !== 0) return; // over 4 GB: not ours to read
      size = v.getUint32(o + 12);
      header = 16;
    } else if (size === 0) size = b.length - o;
    if (size < header || o + size > b.length) return;
    yield { type: ascii(b, o + 4, 4), body: b.subarray(o + header, o + size) };
    o += size;
  }
}

const child = (b: Uint8Array, type: string) => {
  for (const box of boxes(b)) if (box.type === type) return box.body;
  return undefined;
};

/**
 * The ICC profile of a HEIF/AVIF file's primary image, from its `colr` property. A grid image
 * with no `colr` of its own takes its first tile's, as libheif does.
 */
function heifProfile(b: Uint8Array): Uint8Array | undefined {
  const meta = child(b, 'meta');
  if (!meta || meta.length < 4) return undefined;
  const m = meta.subarray(4); // FullBox: version and flags
  const pitm = child(m, 'pitm');
  const iprp = child(m, 'iprp');
  if (!pitm || pitm.length < 6 || !iprp) return undefined;
  const pv = view(pitm);
  // FullBox, then the item ID: 16-bit in version 0, 32-bit after.
  const primary = pitm[0] === 0 ? pv.getUint16(4) : pitm.length >= 8 ? pv.getUint32(4) : 0;
  const ipco = child(iprp, 'ipco');
  const ipma = child(iprp, 'ipma');
  if (!ipco || !ipma || ipma.length < 8) return undefined;
  const properties = [...boxes(ipco)];

  // Item ID -> 1-based property indexes.
  const assoc = new Map<number, number[]>();
  const av = view(ipma);
  const version = ipma[0]!;
  const wide = (ipma[3]! & 1) === 1;
  const entries = av.getUint32(4);
  let o = 8;
  for (let e = 0; e < entries; e++) {
    const idSize = version < 1 ? 2 : 4;
    if (o + idSize + 1 > ipma.length) break;
    const id = idSize === 2 ? av.getUint16(o) : av.getUint32(o);
    const n = ipma[o + idSize]!;
    o += idSize + 1;
    if (o + n * (wide ? 2 : 1) > ipma.length) break;
    const list: number[] = [];
    for (let k = 0; k < n; k++) {
      list.push(wide ? av.getUint16(o) & 0x7fff : ipma[o]! & 0x7f);
      o += wide ? 2 : 1;
    }
    assoc.set(id, list);
  }

  const colrOf = (id: number) => {
    for (const index of assoc.get(id) ?? []) {
      const prop = properties[index - 1];
      if (prop?.type !== 'colr' || prop.body.length < 4) continue;
      const kind = ascii(prop.body, 0, 4);
      if (kind === 'prof' || kind === 'rICC') return prop.body.subarray(4);
    }
    return undefined;
  };
  return colrOf(primary) ?? colrOf(firstTile(m, primary) ?? -1);
}

/** The first item a derived image (grid or overlay) is built from, via its `dimg` reference. */
function firstTile(meta: Uint8Array, id: number): number | undefined {
  const iref = child(meta, 'iref');
  if (!iref || iref.length < 4) return undefined;
  const small = iref[0] === 0;
  for (const ref of boxes(iref.subarray(4))) {
    if (ref.type !== 'dimg') continue;
    const rv = view(ref.body);
    const need = small ? 6 : 10;
    if (ref.body.length < need) continue;
    const from = small ? rv.getUint16(0) : rv.getUint32(0);
    const count = small ? rv.getUint16(2) : rv.getUint16(4);
    if (from === id && count > 0) return small ? rv.getUint16(4) : rv.getUint32(6);
  }
  return undefined;
}

/**
 * The colour profile embedded in an image file, if it has one worth attaching: valid, RGB or
 * grey, and not sRGB. Formats decoded by the browser (WebP, GIF, BMP) come back as sRGB
 * already, so only JPEG, PNG and HEIF/AVIF, whose pixels reach the PDF unconverted, are read.
 */
export function embeddedIccProfile(b: Uint8Array, format: ImageFormat): IccProfile | undefined {
  let raw: Uint8Array | undefined;
  try {
    if (format === 'jpeg') raw = jpegProfile(b);
    else if (format === 'png') raw = pngProfile(b);
    else if (format === 'heic' || format === 'avif') raw = heifProfile(b);
  } catch {
    return undefined; // a damaged header is the decoder's to report, not ours
  }
  const profile = raw && parseIccProfile(raw);
  return profile && !hasSrgbPrimaries(profile) ? profile : undefined;
}

const DEVICE_COMPONENTS = new Map([
  [PDFName.of('DeviceRGB'), 3],
  [PDFName.of('DeviceGray'), 1],
]);

/**
 * Give an embedded image an /ICCBased colour space built from `profile`, if the profile has the
 * same number of components as the image. Identical profiles share one stream via `cache`.
 */
export async function attachIccProfile(
  doc: PDFDocument,
  image: PDFImage,
  profile: IccProfile,
  cache: Map<string, PDFRef>,
): Promise<boolean> {
  await image.embed();
  const xobject = doc.context.lookup(image.ref);
  if (!(xobject instanceof PDFRawStream)) return false;
  const device = xobject.dict.get(PDFName.of('ColorSpace'));
  if (!(device instanceof PDFName) || DEVICE_COMPONENTS.get(device) !== profile.components) {
    return false;
  }
  const key = `${profile.components}:${latin1(profile.bytes)}`;
  let ref = cache.get(key);
  if (!ref) {
    ref = doc.context.register(
      doc.context.flateStream(profile.bytes, { N: profile.components, Alternate: device }),
    );
    cache.set(key, ref);
  }
  xobject.dict.set(PDFName.of('ColorSpace'), doc.context.obj([PDFName.of('ICCBased'), ref]));
  return true;
}

function latin1(b: Uint8Array): string {
  let s = '';
  for (let i = 0; i < b.length; i += 8192) s += String.fromCharCode(...b.subarray(i, i + 8192));
  return s;
}

function concat(parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let o = 0;
  for (const p of parts) {
    out.set(p, o);
    o += p.length;
  }
  return out;
}
