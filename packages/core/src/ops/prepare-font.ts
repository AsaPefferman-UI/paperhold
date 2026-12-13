// Edit text route 2 (ADR 0010): get one installed font ready. The face named by its PostScript
// name is found in the file (a collection can hold many), checked for embedding permission and
// TrueType outlines, and returned as a standalone font with every character it maps. The page
// previews with exactly those bytes, and sends the same bytes back to `edit` when saving.
import { harfbuzz, subsetFont } from '../content/harfbuzz.ts';
import {
  embedRefusal,
  faceOffsets,
  FontTooLarge,
  readFace,
  type SfntFace,
} from '../content/sfnt.ts';
import { PdfToolsError } from '../errors.ts';
import { EDIT_LIMITS } from '../limits.ts';
import type { OpContext, OpOutput } from '../protocol.ts';

export interface PrepareFontArgs {
  /** The font file as the browser gave it (`FontData.blob()`). */
  font: { name: string; bytes: ArrayBuffer };
  /** Which face to use (`FontData.postscriptName`). */
  postscriptName: string;
}

/**
 * Why a font can't be used. 'variable': the name asked for is a named instance of a variable
 * font (only the default instance is named in the file, and only it would be embedded).
 */
export type FontRefusal =
  'restricted' | 'not-truetype' | 'not-found' | 'variable' | 'damaged' | 'too-large';

/** `OpOutput.data` of prepareFont. When `ok`, `files[0]` is the standalone font. */
export type PreparedFontInfo =
  | {
      ok: true;
      postscriptName: string;
      family: string;
      bold: boolean;
      italic: boolean;
      /** Every character the font shows, and each one's advance width in 1/1000 em. */
      chars: string;
      widths: number[];
    }
  | { ok: false; reason: FontRefusal };

/** Characters never drawn: controls. */
const drawable = (c: number) => c >= 0x20 && !(c >= 0x7f && c <= 0x9f);

export async function prepareFont(args: PrepareFontArgs, ctx: OpContext): Promise<OpOutput> {
  const refuse = (reason: FontRefusal): OpOutput => ({
    files: [],
    data: { ok: false, reason } satisfies PreparedFontInfo,
  });
  const source = args.font?.bytes;
  if (!(source instanceof ArrayBuffer) || typeof args.postscriptName !== 'string') {
    throw new PdfToolsError('invalid_input', 'A font is missing.');
  }
  if (source.byteLength > EDIT_LIMITS.maxFontBytes) return refuse('too-large');
  const bytes = new Uint8Array(source);

  let index = -1;
  let face: SfntFace | undefined;
  let variable = false;
  try {
    const offsets = faceOffsets(bytes);
    for (const [i, offset] of offsets.entries()) {
      const f = readFace(bytes, offset);
      variable ||= f.variable;
      if (f.postscriptName === args.postscriptName) {
        index = i;
        face = f;
        break;
      }
    }
  } catch (e) {
    return refuse(e instanceof FontTooLarge ? 'too-large' : 'damaged');
  }
  if (!face) return refuse(variable ? 'variable' : 'not-found');
  const why = embedRefusal(face);
  if (why) return refuse(why);
  ctx.progress(0.3);

  const hb = await harfbuzz(ctx.services?.harfbuzz);
  const wanted = [...face.cmap.keys()].filter(drawable);
  let standalone: Uint8Array;
  let out: SfntFace;
  try {
    standalone = subsetFont(hb, bytes, index, wanted);
    out = readFace(standalone);
  } catch (e) {
    return refuse(e instanceof FontTooLarge ? 'too-large' : 'damaged');
  }
  // The subset must still be embeddable as TrueType; HarfBuzz keeps OS/2, but check again.
  if (embedRefusal(out)) return refuse(embedRefusal(out)!);
  if (out.numGlyphs > EDIT_LIMITS.maxGlyphs) return refuse('too-large');
  ctx.progress(0.9);

  let chars = '';
  const widths: number[] = [];
  for (const [code, gid] of [...out.cmap].sort((a, b) => a[0] - b[0])) {
    if (!drawable(code)) continue;
    chars += String.fromCodePoint(code);
    widths.push(Math.round((out.advance(gid) * 1000) / out.unitsPerEm));
  }
  const data: PreparedFontInfo = {
    ok: true,
    postscriptName: face.postscriptName,
    family: face.family,
    bold: face.bold,
    italic: face.italic,
    chars,
    widths,
  };
  ctx.progress(1);
  return {
    files: [{ name: `${face.postscriptName || 'font'}.ttf`, mime: 'font/ttf', bytes: standalone }],
    data,
  };
}
