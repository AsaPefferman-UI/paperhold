// D2 spike (edit-next-evolution.md): cutting some glyphs out of a text chain instead of the whole
// chain. Not used by the app. `readChain` walks one chain of the interpreter's output glyph by
// glyph with the text state each glyph is drawn in; `cutGlyphs` rewrites the chain's show
// operators as TJ arrays in which the cut glyphs are replaced by a number that moves the pen by
// exactly the advance they had, so every glyph after the cut stays where it was.
//
// The arithmetic (PDF 32000, 9.4.4): a glyph moves the pen by tx = (w0/1000 · Tfs + Tc + Tw) · Th,
// where Tw counts only for the single-byte code 32. A number n in a TJ array moves it by
// tx = -n/1000 · Tfs · Th. Setting the two equal, Th (Tz) cancels and a cut glyph is replaced by
// n = -(w0 + 1000 · (Tc + Tw) / Tfs). That is exact only when w0 is the width the reader uses:
// the font's /Widths (or /W and /DW), or a standard 14 font's own metrics.
import { splice } from '../src/content/remove.ts';
import {
  type FontInfo,
  type Resources,
  type Run,
  type ShowOp,
} from '../src/content/interpreter.ts';
import { Tokenizer, type Token } from '../src/content/tokenizer.ts';

/** One glyph of a chain, with the text state it is drawn in. */
export interface Glyph {
  /** Index of the show operator in the chain, and of the string in its TJ array. */
  op: number;
  item: number;
  code: number;
  /** Width from the font, thousandths of the font size; NaN when the font doesn't give one. */
  width: number;
  /** The width is what every reader uses: given by the font, not guessed. */
  exactWidth: boolean;
  /** Pen advance in TJ units (thousandths of the font size, before Tz). */
  advance: number;
  /** The text the glyph stands for, when the font says (ToUnicode or a known encoding). */
  text: string | undefined;
  /**
   * Drawn inside marked content with /ActualText, /Alt or /E that begins in the chain: that text
   * describes these glyphs, so they can't be cut on their own (removing the whole span could).
   */
  inSpan: boolean;
}

/** A show operator of the chain as TJ items: numbers, and strings as codes. */
export interface ChainOp extends ShowOp {
  codeLength: 1 | 2;
  items: (number | number[])[];
}

export interface Chain {
  ops: ChainOp[];
  glyphs: Glyph[];
  /** Why the chain can't be walked with certainty (state the walk can't follow). */
  problem: 'state' | 'zero-size' | 'missing-font' | 'op-count' | null;
}

/** Text for a code of a font (by resource name), when known. */
export type TextMap = (font: string, code: number) => string | undefined;

/**
 * Walk one chain from the interpreter. The chain's bytes hold only show operators and state that
 * doesn't move the line; q, Q and gs could change the font without saying, so they stop the walk.
 */
export function readChain(content: Uint8Array, run: Run, res: Resources, textOf: TextMap): Chain {
  const out: Chain = { ops: [], glyphs: [], problem: null };
  if (run.ops.length === 0) return out;
  const first = run.ops[0]!.start;
  const last = run.ops[run.ops.length - 1]!.end;
  let fontName = run.font;
  let font: FontInfo | undefined = fontName === null ? undefined : res.font(fontName);
  let size = run.fontSize;
  let tc = run.charSpacing;
  let tw = run.wordSpacing;
  const tok = new Tokenizer(content);
  tok.pos = first;
  const stack: (Token | (number | Uint8Array)[])[] = [];
  let array: (number | Uint8Array)[] | null = null;
  /** Marked content opened in the chain: whether each level replaces text. */
  const marked: boolean[] = [];
  const take = (bytes: Uint8Array, opIndex: number, item: number): number[] => {
    const len = font?.codeLength ?? 1;
    const codes: number[] = [];
    for (let i = 0; i + len <= bytes.length; i += len) {
      const code = len === 1 ? bytes[i]! : (bytes[i]! << 8) | bytes[i + 1]!;
      codes.push(code);
      const given = font ? font.width(code) : NaN;
      const w = Number.isFinite(given) ? given : 0;
      const space = len === 1 && code === 32 ? tw : 0;
      out.glyphs.push({
        op: opIndex,
        item,
        code,
        width: given,
        exactWidth: !!font && !font.guessed && Number.isFinite(given),
        advance: size === 0 ? NaN : w + (1000 * (tc + space)) / size,
        text: fontName === null ? undefined : textOf(fontName, code),
        inSpan: marked.includes(true),
      });
    }
    return codes;
  };
  for (let t = tok.next(); t && t.start < last; t = tok.next()) {
    if (array) {
      if (t.type === 'arrayEnd') {
        stack.push(array);
        array = null;
      } else if (t.type === 'number' || t.type === 'string') array.push(t.value);
      continue;
    }
    if (t.type === 'arrayStart') {
      array = [];
      continue;
    }
    if (t.type === 'inlineImage') out.problem ??= 'state';
    if (t.type !== 'op') {
      stack.push(t);
      continue;
    }
    const nums = stack
      .map((s) => (!Array.isArray(s) && s.type === 'number' ? s.value : NaN))
      .filter(Number.isFinite);
    const top = stack[stack.length - 1];
    const str = top && !Array.isArray(top) && top.type === 'string' ? top.value : null;
    switch (t.value) {
      case 'Tf': {
        const name = stack.find((s) => !Array.isArray(s) && s.type === 'name');
        if (name && !Array.isArray(name) && name.type === 'name') {
          fontName = name.value;
          font = res.font(fontName);
        }
        size = nums[nums.length - 1] ?? size;
        break;
      }
      case 'Tc':
        tc = nums[nums.length - 1] ?? tc;
        break;
      case 'Tw':
        tw = nums[nums.length - 1] ?? tw;
        break;
      case 'BMC':
        marked.push(false);
        break;
      case 'BDC': {
        // Inline properties carry the keys themselves; a named one is looked up.
        const keys = stack.filter((v) => !Array.isArray(v) && v.type === 'name');
        const props = keys[keys.length - 1];
        const inline = stack.some((v) => !Array.isArray(v) && v.type === 'dictStart');
        marked.push(
          inline
            ? keys.some(
                (k) =>
                  !Array.isArray(k) && k.type === 'name' && /^(ActualText|Alt|E)$/.test(k.value),
              )
            : !!props &&
                !Array.isArray(props) &&
                props.type === 'name' &&
                res.propertiesReplaceText(props.value),
        );
        break;
      }
      case 'EMC':
        // Closing marked content opened before the chain is fine: the interpreter judged that.
        marked.pop();
        break;
      case 'q':
      case 'Q':
      case 'gs':
        out.problem ??= 'state';
        break;
      case 'Tj':
      case "'":
      case '"':
      case 'TJ': {
        if (t.value === '"' && nums.length >= 2) {
          tw = nums[0]!;
          tc = nums[1]!;
        }
        const i = out.ops.length;
        const src = run.ops[i];
        if (!src || src.end !== t.end) {
          out.problem ??= 'op-count';
          break;
        }
        if (!font) out.problem ??= 'missing-font';
        if (size === 0) out.problem ??= 'zero-size';
        const items: (number | number[])[] = [];
        const parts = t.value === 'TJ' ? (Array.isArray(top) ? top : []) : str ? [str] : [];
        for (const p of parts) items.push(typeof p === 'number' ? p : take(p, i, items.length));
        out.ops.push({ ...src, codeLength: font?.codeLength ?? 1, items });
        break;
      }
      default:
        break;
    }
    stack.length = 0;
  }
  if (out.ops.length !== run.ops.length) out.problem ??= 'op-count';
  return out;
}

const hex = (codes: number[], len: 1 | 2) =>
  `<${codes.map((c) => c.toString(16).padStart(len * 2, '0')).join('')}>`;
/** A TJ number, short but exact to well under a thousandth of a point. */
const number = (n: number) => {
  const s = n.toFixed(4).replace(/\.?0+$/, '');
  return s === '-0' ? '0' : s;
};

/**
 * Content with glyphs [from, to) of the chain cut out. Each show operator that holds a cut glyph
 * becomes a TJ array (after what `keep` says the operator also did, such as T*), with the cut
 * glyphs' advance put back as one number. Throws when the chain can't be cut exactly.
 */
export function cutGlyphs(content: Uint8Array, chain: Chain, from: number, to: number): Uint8Array {
  if (chain.problem) throw new Error(`chain can't be cut: ${chain.problem}`);
  const cut = chain.glyphs.slice(from, to);
  if (cut.length === 0) return content;
  if (cut.some((g) => !g.exactWidth || !Number.isFinite(g.advance)))
    throw new Error('a cut glyph has no exact width');
  if (cut.some((g) => g.inSpan)) throw new Error('a cut glyph is described by /ActualText');
  const touched = new Set(cut.map((g) => g.op));
  const edits: ShowOp[] = [];
  let index = 0;
  chain.ops.forEach((op, i) => {
    const parts: string[] = [];
    let pending = 0;
    let gap = false;
    const flush = () => {
      if (gap && pending !== 0) parts.push(number(pending));
      pending = 0;
      gap = false;
    };
    for (const item of op.items) {
      if (typeof item === 'number') {
        pending += item;
        gap = true;
        continue;
      }
      let kept: number[] = [];
      for (const code of item) {
        const g = chain.glyphs[index]!;
        if (index >= from && index < to) {
          if (kept.length) {
            flush();
            parts.push(hex(kept, op.codeLength));
            kept = [];
          }
          pending -= g.advance;
          gap = true;
        } else {
          if (!kept.length) flush();
          kept.push(code);
        }
        index++;
      }
      if (kept.length) {
        flush();
        parts.push(hex(kept, op.codeLength));
      }
    }
    flush();
    if (!touched.has(i)) return;
    const tj = `[${parts.join(' ')}] TJ`;
    edits.push({ start: op.start, end: op.end, keep: op.keep ? `${op.keep} ${tj}` : tj });
  });
  return splice(content, edits);
}
