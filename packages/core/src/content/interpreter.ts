// Walks a page's decoded content and finds its text as removable "chains": a maximal run of
// show-text operators (Tj TJ ' ") inside one BT..ET with no positioning operator (Td TD Tm T*)
// between them. A positioning operator sets the next position from the line matrix, which show
// operators never change, so removing whole chains never moves the text that stays: correctness
// does not depend on font widths. Widths only size the box shown on screen.
//
// Fonts, marked-content properties and XObjects come in through callbacks, so this module has
// no PDF library and can be tested on hand-written streams.
import { latin1, type Token, Tokenizer } from './tokenizer.ts';

export type Matrix = [number, number, number, number, number, number];
export const IDENTITY: Matrix = [1, 0, 0, 1, 0, 0];

/** a × b: apply a, then b. */
export function multiply(a: Matrix, b: Matrix): Matrix {
  return [
    a[0] * b[0] + a[1] * b[2],
    a[0] * b[1] + a[1] * b[3],
    a[2] * b[0] + a[3] * b[2],
    a[2] * b[1] + a[3] * b[3],
    a[4] * b[0] + a[5] * b[2] + b[4],
    a[4] * b[1] + a[5] * b[3] + b[5],
  ];
}

export function apply(m: Matrix, x: number, y: number): [number, number] {
  return [m[0] * x + m[2] * y + m[4], m[1] * x + m[3] * y + m[5]];
}

/** What the interpreter needs to know about a font. */
export interface FontInfo {
  /** 1 for simple fonts, 2 for Identity-H CID fonts. */
  codeLength: 1 | 2;
  /** Advance of a character code, in thousandths of the font size; NaN when unknown. */
  width(code: number): number;
  /** Ascent and descent in thousandths of the font size (descent negative). */
  ascent: number;
  descent: number;
  /** Why text in this font can't be edited, if it can't. */
  refuse?: Reason;
  /** The widths are guesses (a simple font with no /Widths that is not a standard font). */
  guessed?: boolean;
  family: 'sans' | 'serif' | 'mono';
  bold: boolean;
  italic: boolean;
}

export type Reason =
  | 'type3-font'
  | 'vertical-text'
  | 'font-encoding'
  | 'missing-font'
  | 'clipping-text'
  | 'actual-text'
  | 'tagged-alt-text'
  | 'bad-matrix'
  | 'outside-text-object'
  | 'malformed'
  | 'inline-image'
  | 'too-complex';

export interface Resources {
  font(name: string): FontInfo | undefined;
  /** Whether a /Properties entry carries /ActualText, /Alt or /E. */
  propertiesReplaceText(name: string): boolean;
  /** The /MCID of a /Properties entry, if any. */
  propertiesMcid?(name: string): number | null;
  /** Whether the structure tree gives this page's marked content `mcid` /Alt, /ActualText or /E. */
  mcidAltText?(mcid: number): boolean;
  /** A form XObject's bounding box in its own space and its /Matrix; undefined for others. */
  form(name: string): { bbox: [number, number, number, number]; matrix: Matrix } | undefined;
  /** Whether an XObject is an image (drawn inside the unit square). */
  isImage?(name: string): boolean;
  /**
   * What an ExtGState changes that the reader must know: a font (/Font), or anything that can
   * make a white fill show (a blend mode, soft mask or transfer function). 'unreadable' when it
   * names something that is not a dictionary.
   */
  extGState?(name: string): { font: boolean; blends: boolean } | 'unreadable';
}

/** One show operator inside a chain: the bytes to cut, and what to leave in their place. */
export interface ShowOp {
  start: number;
  end: number;
  /** Bytes that replace the cut range: '' for Tj/TJ, "T*" for ', "aw Tw ac Tc T*" for ". */
  keep: string;
}

export interface Run {
  /** Byte offset of the chain's first operand: stable for identical content. */
  id: number;
  ops: ShowOp[];
  /** Glyphs shown (codes), across the chain. */
  glyphs: number;
  /** Text-space to user-space matrix (text matrix × CTM) where the chain starts. */
  matrix: Matrix;
  /** User-space corners of the chain's box, in order around it. */
  quad: [number, number][];
  /** Font size in text space and as drawn (scaled by the matrix). */
  fontSize: number;
  family: FontInfo['family'];
  bold: boolean;
  italic: boolean;
  /** Fill colour as #rrggbb when it is a Device colour, else null. */
  color: string | null;
  /** Rendering mode 3 or 7: drawn invisibly (often an OCR text layer). */
  hidden: boolean;
  /** Null when the chain can be removed; otherwise why not. */
  refuse: Reason | null;
  /** Ids of the /ActualText spans the chain draws into (see Span). */
  spans: number[];
  /** Drawn with guessed widths, so its box may be too small (redaction can't rely on it). */
  guessed?: boolean;
  /**
   * Chains that share an /ActualText span are removed together: the id of the group's first
   * chain, or null when the chain stands alone.
   */
  group: number | null;
  /** The font's resource name where the chain starts (null when none is set). */
  font: string | null;
  /** Horizontal scaling (Tz / 100) where the chain starts. */
  scale: number;
  /** Character and word spacing (Tc, Tw, unscaled text space units) where the chain starts. */
  charSpacing: number;
  wordSpacing: number;
  /**
   * Font, size, rise, character and word spacing and scaling are the same for every operator of
   * the chain: it can be rewritten as one string (Edit text, ADR 0010).
   */
  uniform: boolean;
}

/**
 * Marked content whose inline properties carry /ActualText, /Alt or /E (expansion text). Its
 * text can be removed only all together, and then the BDC and EMC operators go too, so no
 * replacement text is left behind describing words that are gone.
 */
export interface Span {
  id: number;
  /** The BDC (with its operands) and EMC byte ranges. */
  cuts: ShowOp[];
  /** Ids of the chains that draw text inside it. */
  runs: number[];
}

export interface Interpretation {
  runs: Run[];
  /** Whole-page refusal (a limit or an unreadable inline image): no run is removable. */
  refuse: Reason | null;
  /** Areas drawn by form XObjects, user space, as [x1, y1, x2, y2]: their text is not reachable. */
  forms: [number, number, number, number][];
  /**
   * Areas painted by anything other than text and form XObjects (paths, images, inline images,
   * shadings), user space, as [x1, y1, x2, y2]. Conservative: a box may be larger than what is
   * painted, never smaller. Paths filled only with white are left out (they show nothing on
   * their own). Redaction refuses to treat an area as text-only when one of these touches it.
   */
  paints: [number, number, number, number][];
  spans: Span[];
  /**
   * Codes shown on the page, by font resource name: in a subset font whose glyphs can't be
   * checked, only these are known to have a glyph (Edit text, ADR 0010).
   */
  used: Map<string, Set<number>>;
}

export const CONTENT_LIMITS = {
  tokens: 5_000_000,
  operands: 1024,
  nesting: 64,
  saveDepth: 256,
  runsPerPage: 20_000,
  /** Marked-content entries applied to chains (one per entry each time a chain is re-marked). */
  markWork: 10_000_000,
  /** Painted areas kept apart per page; past this they are merged into one box (conservative). */
  paints: 4000,
} as const;

/** Stands for "the whole page" (a shading paints its whole clip). */
export const EVERYWHERE: [number, number, number, number] = [-1e9, -1e9, 1e9, 1e9];

type Operand = number | string | Uint8Array | boolean | null | Operand[] | Map<string, Operand>;
/** Names are kept apart from string bytes. */
/**
 * The operands each operator takes, last on the stack last: n a finite number, s a string, N a
 * name, a an array, p a name or dictionary, * any count of numbers (a name may end it).
 * Extra operands before them are allowed (readers use the last ones).
 */
const OPERANDS: Record<string, string> = {
  w: 'n',
  J: 'n',
  j: 'n',
  M: 'n',
  d: 'an',
  ri: 'N',
  i: 'n',
  gs: 'N',
  q: '',
  Q: '',
  cm: 'nnnnnn',
  m: 'nn',
  l: 'nn',
  c: 'nnnnnn',
  v: 'nnnn',
  y: 'nnnn',
  h: '',
  re: 'nnnn',
  S: '',
  s: '',
  f: '',
  F: '',
  'f*': '',
  B: '',
  'B*': '',
  b: '',
  'b*': '',
  n: '',
  W: '',
  'W*': '',
  CS: 'N',
  cs: 'N',
  SC: '*',
  SCN: '*',
  sc: '*',
  scn: '*',
  G: 'n',
  g: 'n',
  RG: 'nnn',
  rg: 'nnn',
  K: 'nnnn',
  k: 'nnnn',
  sh: 'N',
  Do: 'N',
  MP: 'N',
  DP: 'Np',
  BMC: 'N',
  BDC: 'Np',
  EMC: '',
  BT: '',
  ET: '',
  Tc: 'n',
  Tw: 'n',
  Tz: 'n',
  TL: 'n',
  Tf: 'Nn',
  Tr: 'n',
  Ts: 'n',
  Td: 'nn',
  TD: 'nn',
  Tm: 'nnnnnn',
  'T*': '',
  Tj: 's',
  TJ: 'a',
  "'": 's',
  '"': 'nns',
  d0: 'nn',
  d1: 'nnnnnn',
};

function fits(sig: string, stack: Value[]): boolean {
  const isNum = (v: Value | undefined) => typeof v === 'number' && Number.isFinite(v);
  if (sig === '*') {
    const last = stack.length - 1;
    return stack.every((v, i) => isNum(v) || (i === last && v instanceof Name));
  }
  if (stack.length < sig.length) return false;
  for (let i = 0; i < sig.length; i++) {
    const v = stack[stack.length - sig.length + i];
    const want = sig[i];
    const ok =
      want === 'n'
        ? isNum(v)
        : want === 's'
          ? v instanceof Uint8Array
          : want === 'N'
            ? v instanceof Name
            : want === 'a'
              ? Array.isArray(v)
              : v instanceof Name || v instanceof Map;
    if (!ok) return false;
  }
  return true;
}

class Name {
  readonly value: string;
  constructor(value: string) {
    this.value = value;
  }
}
type Value = Operand | Name;

interface State {
  ctm: Matrix;
  font: string | null;
  size: number;
  charSpacing: number;
  wordSpacing: number;
  scale: number;
  leading: number;
  rise: number;
  render: number;
  fill: string | null;
  fillSpace: 'gray' | 'rgb' | 'cmyk' | 'other';
  lineWidth: number;
  miterLimit: number;
  /** A blend mode, soft mask or transfer function is set: a white fill may show. */
  blends: boolean;
}

const hex2 = (v: number) =>
  Math.round(Math.min(1, Math.max(0, v)) * 255)
    .toString(16)
    .padStart(2, '0');
const rgbHex = (r: number, g: number, b: number) => `#${hex2(r)}${hex2(g)}${hex2(b)}`;
const cmykHex = (c: number, m: number, y: number, k: number) =>
  rgbHex((1 - c) * (1 - k), (1 - m) * (1 - k), (1 - y) * (1 - k));

const finite = (m: Matrix) => m.every(Number.isFinite);

/**
 * Stands in for a font that can't be read, so its text is still listed (as not removable). Its
 * widths are guesses: pdf.js draws such text in a font of its own, maybe wider, so a redaction
 * box can't rely on the run's box (review of #68, B2).
 */
const FALLBACK_FONT: FontInfo = {
  codeLength: 1,
  width: () => 500,
  guessed: true,
  ascent: 800,
  descent: -200,
  refuse: 'missing-font',
  family: 'sans',
  bold: false,
  italic: false,
};

export function interpret(content: Uint8Array, res: Resources): Interpretation {
  const tok = new Tokenizer(content);
  const runs: Run[] = [];
  const forms: Interpretation['forms'] = [];
  let pageRefuse: Reason | null = null;

  let gs: State = {
    ctm: IDENTITY,
    font: null,
    size: 0,
    charSpacing: 0,
    wordSpacing: 0,
    scale: 1,
    leading: 0,
    rise: 0,
    render: 0,
    fill: '#000000',
    fillSpace: 'gray',
    lineWidth: 1,
    miterLimit: 10,
    blends: false,
  };
  const paints: Interpretation['paints'] = [];
  /** The path being built, in user space, as a box; null when there is none. */
  let path: [number, number, number, number] | null = null;
  const addPoint = (x: number, y: number) => {
    const [ux, uy] = apply(gs.ctm, x, y);
    if (!Number.isFinite(ux) || !Number.isFinite(uy)) {
      path = EVERYWHERE;
      return;
    }
    path = path
      ? [Math.min(path[0], ux), Math.min(path[1], uy), Math.max(path[2], ux), Math.max(path[3], uy)]
      : [ux, uy, ux, uy];
  };
  const paint = (b: [number, number, number, number]) => {
    if (paints.length >= CONTENT_LIMITS.paints) {
      const all = paints.splice(0);
      paints.push([
        Math.min(...all.map((p) => p[0])),
        Math.min(...all.map((p) => p[1])),
        Math.max(...all.map((p) => p[2])),
        Math.max(...all.map((p) => p[3])),
      ]);
    }
    paints.push(b);
  };
  /** The unit square through the CTM: where an image is drawn. */
  const paintUnitSquare = () => {
    const pts = [
      apply(gs.ctm, 0, 0),
      apply(gs.ctm, 1, 0),
      apply(gs.ctm, 1, 1),
      apply(gs.ctm, 0, 1),
    ];
    const xs = pts.map((p) => p[0]);
    const ys = pts.map((p) => p[1]);
    const b: [number, number, number, number] = [
      Math.min(...xs),
      Math.min(...ys),
      Math.max(...xs),
      Math.max(...ys),
    ];
    paint(b.every(Number.isFinite) ? b : EVERYWHERE);
  };
  const saved: State[] = [];
  let inText = false;
  let tm: Matrix = IDENTITY;
  let tlm: Matrix = IDENTITY;
  /** Marked-content stack. */
  interface Marked {
    kind: 'plain' | 'inline-alt' | 'resource-alt';
    /** The structure tree describes this entry's MCID with /Alt or /ActualText. */
    tagged: boolean;
    span: Span | null;
  }
  const marked: Marked[] = [];
  const spans: Span[] = [];
  const used = new Map<string, Set<number>>();
  let chain: Run | null = null;
  /**
   * The chain a text object ended on (no positioning since). Text shown after ET without a new
   * BT (malformed, but drawn by viewers) starts where that chain ended, so removing it would
   * move that text: it is then refused.
   */
  let flowsOut: Run | null = null;
  /** Bumped whenever the marked-content stack changes, so a chain is marked once per state. */
  let markedVersion = 0;
  let chainVersion = -1;
  let markWork = 0;

  // Operands of the operator being read, and where the first one starts.
  const stack: Value[] = [];
  let opStart = -1;
  // Containers being built ([..] and <<..>>).
  const building: (Value[] | { dict: Value[] })[] = [];
  let tokens = 0;

  /** Each chain's text state where it started, to tell whether it stays the same. */
  const chainLook = new WeakMap<Run, string>();
  const endChain = () => {
    chainVersion = -1;
    if (chain && chain.glyphs > 0) {
      if (runs.length >= CONTENT_LIMITS.runsPerPage) pageRefuse = 'too-complex';
      else runs.push(chain);
    }
    chain = null;
  };

  /**
   * A positioning operator whose operands can't be read (`1e5` is not a PDF number, or one is
   * missing) ends the chain but moves nothing, so the next text starts where this chain ended:
   * removing it would move that text. The chain is refused, and text after ET stays linked.
   */
  const unpositioned = () => {
    const last = chain;
    endChain();
    if (last && runs[runs.length - 1] === last) last.refuse ??= 'malformed';
    // Everything drawn after it is placed relative to a position not read: other readers may
    // read the operand (pdf.js takes --300 as -300), so nothing on the page is where we think.
    pageRefuse ??= 'malformed';
  };
  /** An operator that sets a position or size with operands that can't be read. */
  const unread = () => {
    pageRefuse ??= 'malformed';
  };

  /** Mark the current chain as not removable (a closure, so the chain is read live). */
  const taint = (reason: Reason) => {
    if (chain) chain.refuse ??= reason;
  };

  /**
   * Apply the marked content around a show operator to the current chain. Only when the stack
   * changed since the chain was last marked, so a long chain inside deep marked content costs
   * one pass, not one per operator. A chain is the last one added to any span it is already in
   * (chains come in order), so checking a span's last entry is enough.
   */
  const markChain = (c: Run) => {
    if (chainVersion === markedVersion) return;
    chainVersion = markedVersion;
    markWork += marked.length;
    if (markWork > CONTENT_LIMITS.markWork) {
      pageRefuse = 'too-complex';
      return;
    }
    for (const m of marked) {
      if (m.kind === 'resource-alt') c.refuse ??= 'actual-text';
      if (m.tagged) c.refuse ??= 'tagged-alt-text';
      if (m.span && m.span.runs[m.span.runs.length - 1] !== c.id) {
        m.span.runs.push(c.id);
        c.spans.push(m.span.id);
      }
    }
  };

  const push = (v: Value, start: number) => {
    const top = building[building.length - 1];
    if (top) {
      (Array.isArray(top) ? top : top.dict).push(v);
      return;
    }
    if (stack.length === 0) opStart = start;
    if (stack.length >= CONTENT_LIMITS.operands) {
      pageRefuse = 'too-complex';
      return;
    }
    stack.push(v);
  };

  const nums = (count: number): number[] | null => {
    if (stack.length < count) return null;
    const out = stack.slice(stack.length - count);
    return out.every((v) => typeof v === 'number' && Number.isFinite(v)) ? (out as number[]) : null;
  };

  /**
   * Show one string from `base` (text space, along the baseline): advance, glyph count, and the
   * lowest and highest point any glyph reaches (spacing can move glyphs backwards).
   */
  const show = (
    bytes: Uint8Array,
    font: FontInfo,
    base: number,
  ): { glyphs: number; adv: number; min: number; max: number; guessed: boolean } => {
    const len = font.codeLength;
    let seen: Set<number> | undefined;
    if (gs.font !== null) {
      seen = used.get(gs.font);
      if (!seen) used.set(gs.font, (seen = new Set()));
    }
    let guessed = false;
    let adv = 0;
    let glyphs = 0;
    let min = base;
    let max = base;
    for (let i = 0; i + len <= bytes.length; i += len) {
      const code = len === 1 ? bytes[i]! : (bytes[i]! << 8) | bytes[i + 1]!;
      seen?.add(code);
      const given = font.width(code);
      // An unknown width counts as 0, as pdf.js does, and makes the run's box unreliable.
      if (!Number.isFinite(given)) guessed = true;
      const w = (Number.isFinite(given) ? given : 0) / 1000;
      const space = len === 1 && code === 32 ? gs.wordSpacing : 0;
      const at = base + adv;
      const right = at + w * gs.size * gs.scale;
      min = Math.min(min, at, right);
      max = Math.max(max, at, right);
      adv += (w * gs.size + gs.charSpacing + space) * gs.scale;
      glyphs++;
    }
    return { glyphs, adv, min, max, guessed };
  };

  /** Handle a show operator: extend the chain and its box. */
  const showOp = (
    start: number,
    end: number,
    keep: string,
    items: (Uint8Array | number)[],
    newLine: boolean,
  ) => {
    if (newLine) {
      // ' and " move to the next line first: that is a positioning step, so a new chain.
      endChain();
      tlm = multiply([1, 0, 0, 1, 0, -gs.leading], tlm);
      tm = tlm;
    }
    const font = gs.font === null ? undefined : res.font(gs.font);
    const trm = multiply(tm, gs.ctm);
    const look = `${gs.font}|${gs.size}|${gs.rise}|${gs.charSpacing}|${gs.wordSpacing}|${gs.scale}|${gs.render}|${gs.fill ?? `unknown@${start}`}`;
    // An unknown colour (a pattern, say) never matches another, so such a line is not one look.
    if (!inText && !newLine && flowsOut) flowsOut.refuse ??= 'outside-text-object';
    if (!chain) {
      const reason: Reason | null = !inText
        ? 'outside-text-object'
        : !font
          ? 'missing-font'
          : (font.refuse ??
            (gs.render >= 4 ? 'clipping-text' : !finite(trm) ? 'bad-matrix' : null));
      chain = {
        id: start,
        ops: [],
        glyphs: 0,
        matrix: trm,
        quad: [],
        fontSize: gs.size,
        family: font?.family ?? 'sans',
        bold: font?.bold ?? false,
        italic: font?.italic ?? false,
        color: gs.fill,
        hidden: gs.render === 3 || gs.render === 7,
        refuse: reason,
        spans: [],
        group: null,
        font: gs.font,
        scale: gs.scale,
        charSpacing: gs.charSpacing,
        wordSpacing: gs.wordSpacing,
        uniform: true,
      };
      chainLook.set(chain, look);
    } else if (chainLook.get(chain) !== look) chain.uniform = false;
    if (chain.refuse === null && chain.ops.length > 0) {
      // A later operator in the chain with a problem makes the whole chain non-removable.
      if (!font) chain.refuse = 'missing-font';
      else if (font.refuse) chain.refuse = font.refuse;
      else if (gs.render >= 4) chain.refuse = 'clipping-text';
      else if (!finite(trm)) chain.refuse = 'bad-matrix';
    }
    chain.ops.push({ start, end, keep });
    markChain(chain);
    let adv = 0;
    let glyphs = 0;
    let from = 0;
    let to = 0;
    for (const item of items) {
      if (typeof item === 'number') {
        adv += (-item / 1000) * gs.size * gs.scale;
      } else {
        const r = show(item, font ?? FALLBACK_FONT, adv);
        if (r.guessed) chain.guessed = true;
        if (r.glyphs > 0) {
          from = glyphs === 0 ? r.min : Math.min(from, r.min);
          to = glyphs === 0 ? r.max : Math.max(to, r.max);
        }
        adv += r.adv;
        glyphs += r.glyphs;
      }
    }
    if ((font ?? FALLBACK_FONT).guessed) chain.guessed = true;
    chain.glyphs += glyphs;
    if (glyphs > 0) {
      const f = font ?? FALLBACK_FONT;
      const lo = (f.descent / 1000) * gs.size + gs.rise;
      const hi = (f.ascent / 1000) * gs.size + gs.rise;
      const m = multiply(tm, gs.ctm);
      // Where the glyphs are, not where the operator starts and ends: a big offset in a TJ
      // array can jump past them.
      const corners: [number, number][] = [
        apply(m, from, lo),
        apply(m, to, lo),
        apply(m, to, hi),
        apply(m, from, hi),
      ];
      chain.quad = chain.quad.length === 0 ? corners : mergeQuad(chain.quad, corners, chain.matrix);
    }
    tm = multiply([1, 0, 0, 1, adv, 0], tm);
  };

  const src = (from: number, to: number) => latin1(content, from, to);
  // Byte ranges of the operands currently on the stack, for ".
  const operandRanges: [number, number][] = [];

  for (;;) {
    let t: Token | null;
    try {
      t = tok.next();
    } catch {
      pageRefuse = 'malformed';
      break;
    }
    if (!t) break;
    if (++tokens > CONTENT_LIMITS.tokens) {
      pageRefuse = 'too-complex';
      break;
    }
    switch (t.type) {
      case 'number':
        push(t.value, t.start);
        if (building.length === 0) operandRanges.push([t.start, t.end]);
        continue;
      case 'string':
        push(t.value, t.start);
        if (building.length === 0) operandRanges.push([t.start, t.end]);
        continue;
      case 'name':
        if (t.cut) pageRefuse ??= 'malformed';
        push(new Name(t.value), t.start);
        if (building.length === 0) operandRanges.push([t.start, t.end]);
        continue;
      case 'bool':
        push(t.value, t.start);
        continue;
      case 'null':
        push(null, t.start);
        continue;
      case 'arrayStart':
      case 'dictStart':
        if (building.length >= CONTENT_LIMITS.nesting) {
          pageRefuse = 'too-complex';
          break;
        }
        if (building.length === 0 && stack.length === 0) opStart = t.start;
        building.push(t.type === 'arrayStart' ? [] : { dict: [] });
        continue;
      case 'arrayEnd':
      case 'dictEnd': {
        const done = building.pop();
        if (!done) continue;
        let value: Value;
        if (Array.isArray(done)) value = done as Operand[];
        else {
          const map = new Map<string, Operand>();
          for (let i = 0; i + 1 < done.dict.length; i += 2) {
            const k = done.dict[i];
            if (k instanceof Name) map.set(k.value, done.dict[i + 1] as Operand);
          }
          value = map;
        }
        if (building.length === 0) {
          const s = opStart;
          push(value, s);
          if (stack.length === 1) opStart = s;
        } else {
          push(value, t.start);
        }
        continue;
      }
      case 'inlineImage':
        if (!t.certain) pageRefuse = 'inline-image';
        paintUnitSquare();
        stack.length = 0;
        operandRanges.length = 0;
        continue;
      case 'junk':
        continue;
      case 'op':
        break;
    }
    if (pageRefuse === 'too-complex') break;
    if (t.type !== 'op') continue;
    if (building.length > 0) {
      // An operator inside an unclosed array: malformed; drop the container.
      building.length = 0;
    }
    const op = t.value;
    // Operands of the wrong kind or number: other readers may still act on them (pdf.js reads
    // --1 as -1, takes a non-string ' as a line move), so nothing after can be placed for sure.
    const sig = OPERANDS[op];
    if (sig !== undefined && !fits(sig, stack)) pageRefuse ??= 'malformed';
    const start = stack.length > 0 ? opStart : t.start;
    const end = t.end;
    const n = nums;
    switch (op) {
      case 'q':
        if (saved.length >= CONTENT_LIMITS.saveDepth) {
          pageRefuse = 'too-complex';
          break;
        }
        saved.push(gs);
        gs = { ...gs };
        break;
      case 'Q':
        gs = saved.pop() ?? gs;
        break;
      case 'cm': {
        const m = n(6);
        if (m) gs.ctm = multiply(m as Matrix, gs.ctm);
        else unread();
        break;
      }
      case 'gs': {
        const name = stack[stack.length - 1];
        const e = name instanceof Name ? res.extGState?.(name.value) : 'unreadable';
        // A font set through the graphics state is not read here: its text would be placed
        // and sized wrongly, so the page's text is not trusted.
        if (e === 'unreadable' || e?.font) unread();
        else if (e?.blends) gs.blends = true;
        break;
      }
      case 'BT':
        endChain();
        flowsOut = null;
        inText = true;
        tm = IDENTITY;
        tlm = IDENTITY;
        break;
      case 'ET': {
        const last = chain;
        endChain();
        flowsOut = last && runs[runs.length - 1] === last ? last : null;
        inText = false;
        break;
      }
      case 'Tf': {
        const size = stack[stack.length - 1];
        const name = stack[stack.length - 2];
        if (name instanceof Name) gs.font = name.value;
        else unread();
        if (typeof size === 'number' && Number.isFinite(size)) gs.size = size;
        else unread();
        break;
      }
      case 'Tc': {
        const v = n(1);
        if (v) gs.charSpacing = v[0]!;
        else unread();
        break;
      }
      case 'Tw': {
        const v = n(1);
        if (v) gs.wordSpacing = v[0]!;
        else unread();
        break;
      }
      case 'Tz': {
        const v = n(1);
        if (v) gs.scale = v[0]! / 100;
        else unread();
        break;
      }
      case 'TL': {
        const v = n(1);
        if (v) gs.leading = v[0]!;
        else unread();
        break;
      }
      case 'Ts': {
        const v = n(1);
        if (v) gs.rise = v[0]!;
        else unread();
        break;
      }
      case 'Tr': {
        const v = n(1);
        if (v) gs.render = v[0]!;
        else unread();
        break;
      }
      case 'Td':
      case 'TD': {
        const v = n(2);
        if (!v) {
          unpositioned();
          break;
        }
        endChain();
        flowsOut = null;
        if (op === 'TD') gs.leading = -v[1]!;
        tlm = multiply([1, 0, 0, 1, v[0]!, v[1]!], tlm);
        tm = tlm;
        break;
      }
      case 'Tm': {
        const v = n(6);
        if (!v) {
          unpositioned();
          break;
        }
        endChain();
        flowsOut = null;
        tlm = v as Matrix;
        tm = tlm;
        break;
      }
      case 'T*':
        endChain();
        flowsOut = null;
        tlm = multiply([1, 0, 0, 1, 0, -gs.leading], tlm);
        tm = tlm;
        break;
      case 'Tj': {
        const s = stack[stack.length - 1];
        if (s instanceof Uint8Array) showOp(start, end, '', [s], false);
        else taint('malformed');
        break;
      }
      case 'TJ': {
        const a = stack[stack.length - 1];
        if (Array.isArray(a)) {
          if (
            !a.every(
              (v) => v instanceof Uint8Array || (typeof v === 'number' && Number.isFinite(v)),
            )
          ) {
            pageRefuse ??= 'malformed';
          }
          const items = a.filter(
            (v): v is Uint8Array | number =>
              v instanceof Uint8Array || (typeof v === 'number' && Number.isFinite(v)),
          );
          showOp(start, end, '', items, false);
        } else taint('malformed');
        break;
      }
      case "'": {
        const s = stack[stack.length - 1];
        if (s instanceof Uint8Array) showOp(start, end, 'T*', [s], true);
        break;
      }
      case '"': {
        const s = stack[stack.length - 1];
        const v = stack.length >= 3 ? stack.slice(-3, -1) : [];
        if (
          s instanceof Uint8Array &&
          v.every((x) => typeof x === 'number' && Number.isFinite(x))
        ) {
          gs.wordSpacing = v[0] as number;
          gs.charSpacing = v[1] as number;
          const r = operandRanges.slice(-3);
          const keep =
            r.length === 3
              ? `${src(r[0]![0], r[0]![1])} Tw ${src(r[1]![0], r[1]![1])} Tc T*`
              : 'T*';
          showOp(start, end, keep, [s], true);
        }
        break;
      }
      case 'g':
      case 'rg':
      case 'k': {
        const count = op === 'g' ? 1 : op === 'rg' ? 3 : 4;
        const v = n(count);
        if (v) {
          gs.fillSpace = op === 'g' ? 'gray' : op === 'rg' ? 'rgb' : 'cmyk';
          gs.fill =
            op === 'g'
              ? rgbHex(v[0]!, v[0]!, v[0]!)
              : op === 'rg'
                ? rgbHex(v[0]!, v[1]!, v[2]!)
                : cmykHex(v[0]!, v[1]!, v[2]!, v[3]!);
        }
        break;
      }
      case 'cs': {
        const name = stack[stack.length - 1];
        const space = name instanceof Name ? name.value : '';
        gs.fillSpace =
          space === 'DeviceGray'
            ? 'gray'
            : space === 'DeviceRGB'
              ? 'rgb'
              : space === 'DeviceCMYK'
                ? 'cmyk'
                : 'other';
        gs.fill = gs.fillSpace === 'other' ? null : '#000000';
        break;
      }
      case 'sc':
      case 'scn': {
        const count = gs.fillSpace === 'gray' ? 1 : gs.fillSpace === 'rgb' ? 3 : 4;
        // Readers differ on which operands they use when there are more than the colour space
        // takes (pdf.js the first, we the last): only the exact count is sure.
        if (gs.fillSpace !== 'other' && stack.length !== count) unread();
        const v = gs.fillSpace === 'other' ? null : n(count);
        if (v) {
          gs.fill =
            gs.fillSpace === 'gray'
              ? rgbHex(v[0]!, v[0]!, v[0]!)
              : gs.fillSpace === 'rgb'
                ? rgbHex(v[0]!, v[1]!, v[2]!)
                : cmykHex(v[0]!, v[1]!, v[2]!, v[3]!);
        } else gs.fill = null;
        break;
      }
      case 'BMC':
        markedVersion++;
        if (marked.length >= CONTENT_LIMITS.nesting) pageRefuse = 'too-complex';
        else marked.push({ kind: 'plain', tagged: false, span: null });
        break;
      case 'BDC': {
        if (marked.length >= CONTENT_LIMITS.nesting) {
          pageRefuse = 'too-complex';
          break;
        }
        markedVersion++;
        const props = stack[stack.length - 1];
        const entry: Marked = { kind: 'plain', tagged: false, span: null };
        let mcid: number | null = null;
        if (props instanceof Map) {
          const id = props.get('MCID');
          if (typeof id === 'number' && Number.isInteger(id)) mcid = id;
          if (props.has('ActualText') || props.has('Alt') || props.has('E')) {
            entry.kind = 'inline-alt';
            entry.span = { id: spans.length, cuts: [{ start, end, keep: '' }], runs: [] };
            spans.push(entry.span);
          }
        } else if (props instanceof Name) {
          mcid = res.propertiesMcid?.(props.value) ?? null;
          if (res.propertiesReplaceText(props.value)) entry.kind = 'resource-alt';
        }
        entry.tagged = mcid !== null && !!res.mcidAltText?.(mcid);
        marked.push(entry);
        break;
      }
      case 'EMC': {
        markedVersion++;
        const m = marked.pop();
        m?.span?.cuts.push({ start, end, keep: '' });
        break;
      }
      case 'm':
      case 'l': {
        const v = n(2);
        if (v) addPoint(v[0]!, v[1]!);
        else path = EVERYWHERE;
        break;
      }
      case 'c':
      case 'v':
      case 'y': {
        // The control points bound the curve.
        const v = n(op === 'c' ? 6 : 4);
        if (v) for (let i = 0; i < v.length; i += 2) addPoint(v[i]!, v[i + 1]!);
        else path = EVERYWHERE;
        break;
      }
      case 're': {
        const v = n(4);
        if (v) {
          const [x, y, w, h] = v as [number, number, number, number];
          addPoint(x, y);
          addPoint(x + w, y);
          addPoint(x + w, y + h);
          addPoint(x, y + h);
        } else path = EVERYWHERE;
        break;
      }
      case 'w': {
        const v = n(1);
        if (v) gs.lineWidth = Math.abs(v[0]!);
        else unread();
        break;
      }
      case 'M': {
        const v = n(1);
        if (v) gs.miterLimit = Math.abs(v[0]!);
        else unread();
        break;
      }
      case 'S':
      case 's':
      case 'f':
      case 'F':
      case 'f*':
      case 'B':
      case 'B*':
      case 'b':
      case 'b*': {
        const stroke = op === 'S' || op === 's' || op.startsWith('B') || op.startsWith('b');
        // Inside marked content with replacement text (/ActualText, /Alt, /E), even a white
        // fill counts: some readers extract that text from the shape.
        const white =
          !gs.blends &&
          !marked.some((m) => m.kind !== 'plain') &&
          gs.fillSpace !== 'other' &&
          gs.fill === '#ffffff';
        if (path && (stroke || !white)) {
          let b = path;
          if (stroke) {
            // Half the line width, as far as a miter join can reach, scaled to user space.
            const scale = Math.sqrt(Math.abs(gs.ctm[0] * gs.ctm[3] - gs.ctm[1] * gs.ctm[2]));
            const pad = ((Math.max(gs.lineWidth, 1) * Math.max(gs.miterLimit, 1)) / 2) * scale + 1;
            b = [b[0] - pad, b[1] - pad, b[2] + pad, b[3] + pad];
          }
          paint(b.every(Number.isFinite) ? b : EVERYWHERE);
        }
        path = null;
        break;
      }
      case 'n':
        path = null;
        break;
      case 'sh':
        paint(EVERYWHERE);
        break;
      case 'Do': {
        const name = stack[stack.length - 1];
        const form = name instanceof Name ? res.form(name.value) : undefined;
        // An image fills the unit square; anything else not read as a form (a form whose box
        // can't be read, a PostScript or unknown XObject) may draw anywhere.
        if (!form) {
          if (name instanceof Name && res.isImage?.(name.value)) paintUnitSquare();
          else paint(EVERYWHERE);
        }
        if (form) {
          const m = multiply(form.matrix, gs.ctm);
          const [x1, y1, x2, y2] = form.bbox;
          const pts = [apply(m, x1, y1), apply(m, x2, y1), apply(m, x2, y2), apply(m, x1, y2)];
          const xs = pts.map((p) => p[0]);
          const ys = pts.map((p) => p[1]);
          const b: [number, number, number, number] = [
            Math.min(...xs),
            Math.min(...ys),
            Math.max(...xs),
            Math.max(...ys),
          ];
          // A box that overflows can't be placed: it may be anywhere.
          if (b.every(Number.isFinite)) forms.push(b);
          else paint(EVERYWHERE);
        }
        break;
      }
    }
    stack.length = 0;
    operandRanges.length = 0;
    opStart = -1;
  }
  endChain();
  // A span never closed can't be cut cleanly: its text stays.
  const byId = new Map(runs.map((r) => [r.id, r]));
  for (const m of marked) {
    for (const id of m.span?.runs ?? []) {
      const r = byId.get(id);
      if (r) r.refuse ??= 'actual-text';
    }
  }
  groupRuns(runs, spans);
  return { runs, refuse: pageRefuse, forms, paints, spans, used };
}

/**
 * Grow a chain's quad to include another op's corners. Both are expressed along the chain's
 * baseline (its starting matrix), so the result stays a rotated rectangle.
 */
function mergeQuad(a: [number, number][], b: [number, number][], m: Matrix): [number, number][] {
  const det = m[0] * m[3] - m[1] * m[2];
  if (!det || !Number.isFinite(det)) return a;
  // Inverse of the chain matrix: user space back to its text space.
  const inv: Matrix = [
    m[3] / det,
    -m[1] / det,
    -m[2] / det,
    m[0] / det,
    (m[2] * m[5] - m[3] * m[4]) / det,
    (m[1] * m[4] - m[0] * m[5]) / det,
  ];
  const pts = [...a, ...b].map(([x, y]) => apply(inv, x, y));
  const xs = pts.map((p) => p[0]);
  const ys = pts.map((p) => p[1]);
  const x1 = Math.min(...xs);
  const x2 = Math.max(...xs);
  const y1 = Math.min(...ys);
  const y2 = Math.max(...ys);
  return [apply(m, x1, y1), apply(m, x2, y1), apply(m, x2, y2), apply(m, x1, y2)];
}

/**
 * Join chains that share a span into groups (union-find), and refuse a whole group when any
 * chain in it is refused: removing only part would strand the span's replacement text.
 */
function groupRuns(runs: Run[], spans: Span[]): void {
  const parent = new Map<number, number>();
  const find = (x: number): number => {
    let r = x;
    while (parent.get(r)! !== r) r = parent.get(r)!;
    let c = x;
    while (c !== r) {
      const next = parent.get(c)!;
      parent.set(c, r);
      c = next;
    }
    return r;
  };
  for (const r of runs) parent.set(r.id, r.id);
  for (const span of spans) {
    const ids = span.runs.filter((id) => parent.has(id));
    for (let i = 1; i < ids.length; i++) {
      const a = find(ids[0]!);
      const b = find(ids[i]!);
      if (a !== b) parent.set(Math.max(a, b), Math.min(a, b));
    }
  }
  const members = new Map<number, Run[]>();
  for (const r of runs) {
    const root = find(r.id);
    const list = members.get(root);
    if (list) list.push(r);
    else members.set(root, [r]);
  }
  for (const [root, list] of members) {
    if (list.length < 2) continue;
    const refused = list.some((r) => r.refuse !== null);
    for (const r of list) {
      r.group = root;
      if (refused) r.refuse ??= 'actual-text';
    }
  }
}
