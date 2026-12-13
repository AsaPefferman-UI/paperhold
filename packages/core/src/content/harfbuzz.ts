// Font subsetting with HarfBuzz's hb-subset (harfbuzzjs, WebAssembly). The platform supplies the
// instantiated module through `Services.harfbuzz`, loaded only when a font is first needed.
import { PdfToolsError } from '../errors.ts';

/** The hb-subset exports used here (harfbuzzjs `harfbuzz-subset.wasm`). */
export interface HarfBuzzSubset {
  memory: WebAssembly.Memory;
  malloc(size: number): number;
  free(ptr: number): void;
  hb_blob_create(data: number, length: number, mode: number, user: number, destroy: number): number;
  hb_blob_destroy(blob: number): void;
  hb_blob_get_data(blob: number, length: number): number;
  hb_blob_get_length(blob: number): number;
  hb_face_create(blob: number, index: number): number;
  hb_face_destroy(face: number): void;
  hb_face_reference_blob(face: number): number;
  hb_set_add(set: number, value: number): void;
  hb_subset_input_create_or_fail(): number;
  hb_subset_input_destroy(input: number): void;
  hb_subset_input_unicode_set(input: number): number;
  hb_subset_input_set(input: number, which: number): number;
  hb_subset_input_set_flags(input: number, flags: number): void;
  hb_subset_input_pin_all_axes_to_default(input: number, face: number): number;
  hb_subset_or_fail(face: number, input: number): number;
}

const HB_MEMORY_MODE_READONLY = 1;
const HB_SUBSET_FLAGS_NO_HINTING = 0x1;
const HB_SUBSET_SETS_DROP_TABLE_TAG = 3;
/** Shaping tables: PDF text is positioned by widths alone, so they would be dead weight. */
const DROP = ['GSUB', 'GPOS', 'GDEF', 'BASE', 'JSTF', 'MATH', 'kern', 'morx', 'kerx', 'DSIG'];

const tagNumber = (t: string) =>
  ((t.charCodeAt(0) << 24) | (t.charCodeAt(1) << 16) | (t.charCodeAt(2) << 8) | t.charCodeAt(3)) >>>
  0;

/**
 * A standalone font holding face `index` of `font`, cut down to `codePoints` (with hinting,
 * shaping tables and variation axes removed, at their defaults). Throws a typed error if
 * HarfBuzz can't read or subset the font.
 */
export function subsetFont(
  hb: HarfBuzzSubset,
  font: Uint8Array,
  index: number,
  codePoints: Iterable<number>,
): Uint8Array {
  const damaged = () =>
    new PdfToolsError('invalid_input', 'The font could not be read, so it can’t be used.');
  const data = hb.malloc(font.length);
  if (!data) throw damaged();
  let blob = 0;
  let face = 0;
  let input = 0;
  let subset = 0;
  let result = 0;
  try {
    new Uint8Array(hb.memory.buffer).set(font, data);
    blob = hb.hb_blob_create(data, font.length, HB_MEMORY_MODE_READONLY, 0, 0);
    face = hb.hb_face_create(blob, index);
    input = hb.hb_subset_input_create_or_fail();
    if (!face || !input) throw damaged();
    const unicodes = hb.hb_subset_input_unicode_set(input);
    for (const c of codePoints) hb.hb_set_add(unicodes, c);
    const drop = hb.hb_subset_input_set(input, HB_SUBSET_SETS_DROP_TABLE_TAG);
    for (const t of DROP) hb.hb_set_add(drop, tagNumber(t));
    hb.hb_subset_input_set_flags(input, HB_SUBSET_FLAGS_NO_HINTING);
    hb.hb_subset_input_pin_all_axes_to_default(input, face);
    subset = hb.hb_subset_or_fail(face, input);
    if (!subset) throw damaged();
    result = hb.hb_face_reference_blob(subset);
    const length = hb.hb_blob_get_length(result);
    const at = hb.hb_blob_get_data(result, 0);
    if (!length || !at) throw damaged();
    // Read after every call: the module's memory may have grown and moved.
    return new Uint8Array(hb.memory.buffer, at, length).slice();
  } finally {
    if (result) hb.hb_blob_destroy(result);
    if (subset) hb.hb_face_destroy(subset);
    if (input) hb.hb_subset_input_destroy(input);
    if (face) hb.hb_face_destroy(face);
    if (blob) hb.hb_blob_destroy(blob);
    hb.free(data);
  }
}

/** The HarfBuzz module from the platform, or a typed error when it has none. */
export async function harfbuzz(load: (() => Promise<HarfBuzzSubset>) | undefined) {
  if (!load) {
    throw new PdfToolsError('unsupported', 'Fonts from this computer can’t be used here.');
  }
  return load();
}
