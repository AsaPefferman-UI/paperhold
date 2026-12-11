// A content-stream scanner for untrusted bytes. Hand-written, iterative and linear-time: no
// regular expressions run on the input. Every token carries its byte range, so text can be
// removed by splicing bytes out and leaving every other byte exactly as it was.

export type Token =
  | { type: 'number'; start: number; end: number; value: number }
  | { type: 'name'; start: number; end: number; value: string; cut?: true }
  | { type: 'string'; start: number; end: number; value: Uint8Array; hex: boolean }
  | { type: 'bool'; start: number; end: number; value: boolean }
  | { type: 'null'; start: number; end: number }
  | { type: 'op'; start: number; end: number; value: string }
  | { type: 'arrayStart' | 'arrayEnd' | 'dictStart' | 'dictEnd'; start: number; end: number }
  /** BI ... ID <data> EI as one token. `certain` is false when its end was guessed. */
  | { type: 'inlineImage'; start: number; end: number; certain: boolean }
  /** Bytes that cannot start a token (a stray `)`, `}`, `>`): skipped, but noted. */
  | { type: 'junk'; start: number; end: number };

const WS = new Uint8Array(256);
for (const c of [0, 9, 10, 12, 13, 32]) WS[c] = 1;
const DELIM = new Uint8Array(256);
for (const c of '()<>[]{}/%') DELIM[c.charCodeAt(0)] = 1;

const isWs = (c: number) => WS[c] === 1;
const isRegular = (c: number) => WS[c] === 0 && DELIM[c] === 0;
const hexVal = (c: number) =>
  c >= 48 && c <= 57 ? c - 48 : c >= 65 && c <= 70 ? c - 55 : c >= 97 && c <= 102 ? c - 87 : -1;

/** Longest name or operator we keep; longer runs of regular bytes are still consumed. */
const MAX_WORD = 127;

export class Tokenizer {
  pos = 0;
  private readonly b: Uint8Array;
  /** Scratch space for a string's bytes, reused and grown as needed. */
  private out = new Uint8Array(256);
  private outLen = 0;
  constructor(bytes: Uint8Array) {
    this.b = bytes;
  }

  private put(v: number) {
    if (this.outLen === this.out.length) {
      const grown = new Uint8Array(this.out.length * 2);
      grown.set(this.out);
      this.out = grown;
    }
    this.out[this.outLen++] = v;
  }

  /** The scratch bytes as a new array. */
  private taken(): Uint8Array {
    return this.out.slice(0, this.outLen);
  }

  /** The next token, or null at the end of the data. */
  next(): Token | null {
    const b = this.b;
    const n = b.length;
    // Skip whitespace and comments.
    for (;;) {
      while (this.pos < n && isWs(b[this.pos]!)) this.pos++;
      if (this.pos < n && b[this.pos] === 0x25) {
        while (this.pos < n && b[this.pos] !== 10 && b[this.pos] !== 13) this.pos++;
        continue;
      }
      break;
    }
    if (this.pos >= n) return null;
    const start = this.pos;
    const c = b[start]!;
    switch (c) {
      case 0x28: // (
        return this.literal(start);
      case 0x3c: // <
        if (b[start + 1] === 0x3c) {
          this.pos += 2;
          return { type: 'dictStart', start, end: this.pos };
        }
        return this.hex(start);
      case 0x3e: // >
        if (b[start + 1] === 0x3e) {
          this.pos += 2;
          return { type: 'dictEnd', start, end: this.pos };
        }
        this.pos++;
        return { type: 'junk', start, end: this.pos };
      case 0x5b:
        this.pos++;
        return { type: 'arrayStart', start, end: this.pos };
      case 0x5d:
        this.pos++;
        return { type: 'arrayEnd', start, end: this.pos };
      case 0x2f: // /
        return this.name(start);
      case 0x29:
      case 0x7b:
      case 0x7d:
        this.pos++;
        return { type: 'junk', start, end: this.pos };
    }
    // A run of regular bytes: a number, a keyword or an operator.
    let end = start;
    while (end < n && isRegular(b[end]!)) end++;
    this.pos = end;
    const word = latin1(b, start, Math.min(end, start + MAX_WORD));
    const first = word.charCodeAt(0);
    if ((first >= 48 && first <= 57) || first === 43 || first === 45 || first === 46) {
      // A number too long to keep is not read: other readers would read all of it.
      const value = end - start > MAX_WORD ? NaN : parseNumber(word);
      return { type: 'number', start, end, value };
    }
    if (word === 'true' || word === 'false') {
      return { type: 'bool', start, end, value: word === 'true' };
    }
    if (word === 'null') return { type: 'null', start, end };
    if (word === 'BI') return this.inlineImage(start);
    return { type: 'op', start, end, value: word };
  }

  private literal(start: number): Token {
    const b = this.b;
    const n = b.length;
    this.outLen = 0;
    let depth = 1;
    let i = start + 1;
    while (i < n) {
      const c = b[i]!;
      if (c === 0x5c) {
        // Escape.
        const d = b[i + 1];
        if (d === undefined) {
          i++;
          break;
        }
        i += 2;
        switch (d) {
          case 0x6e:
            this.put(10);
            break;
          case 0x72:
            this.put(13);
            break;
          case 0x74:
            this.put(9);
            break;
          case 0x62:
            this.put(8);
            break;
          case 0x66:
            this.put(12);
            break;
          case 13: // line continuation (\ CR, \ CR LF)
            if (b[i] === 10) i++;
            break;
          case 10:
            break;
          default:
            if (d >= 0x30 && d <= 0x37) {
              let v = d - 0x30;
              for (let k = 0; k < 2 && i < n && b[i]! >= 0x30 && b[i]! <= 0x37; k++) {
                v = v * 8 + (b[i]! - 0x30);
                i++;
              }
              this.put(v & 255);
            } else {
              this.put(d);
            }
        }
        continue;
      }
      if (c === 0x28) depth++;
      else if (c === 0x29 && --depth === 0) {
        i++;
        break;
      }
      this.put(c);
      i++;
    }
    this.pos = i;
    return { type: 'string', start, end: i, value: this.taken(), hex: false };
  }

  private hex(start: number): Token {
    const b = this.b;
    const n = b.length;
    this.outLen = 0;
    let i = start + 1;
    let high = -1;
    while (i < n && b[i] !== 0x3e) {
      const v = hexVal(b[i]!);
      i++;
      if (v < 0) continue; // whitespace (and junk) inside hex strings is ignored
      if (high < 0) high = v;
      else {
        this.put(high * 16 + v);
        high = -1;
      }
    }
    if (high >= 0) this.put(high * 16);
    if (i < n) i++; // the closing >
    this.pos = i;
    return { type: 'string', start, end: i, value: this.taken(), hex: true };
  }

  private name(start: number): Token {
    const b = this.b;
    const n = b.length;
    let i = start + 1;
    let s = '';
    while (i < n && isRegular(b[i]!)) {
      const c = b[i]!;
      if (c === 0x23 && i + 2 < n && hexVal(b[i + 1]!) >= 0 && hexVal(b[i + 2]!) >= 0) {
        if (s.length < MAX_WORD)
          s += String.fromCharCode(hexVal(b[i + 1]!) * 16 + hexVal(b[i + 2]!));
        i += 3;
        continue;
      }
      if (s.length < MAX_WORD) s += String.fromCharCode(c);
      i++;
    }
    this.pos = i;
    // A name too long to keep would be looked up cut short and found missing.
    if (s.length >= MAX_WORD && i - start - 1 > MAX_WORD - 1) {
      return { type: 'name', start, end: i, value: s, cut: true };
    }
    return { type: 'name', start, end: i, value: s };
  }

  /**
   * BI <key value>* ID <one whitespace byte> <data> EI. The data's length is exact when the
   * image is unfiltered and its size is known; otherwise the end is the first `EI` that is
   * followed by plausible content-stream text (as pdf.js does), and `certain` says whether the
   * guess was confirmed.
   */
  private inlineImage(start: number): Token {
    const b = this.b;
    const n = b.length;
    const dict = new Map<string, Token>();
    let key: string | null = null;
    for (let guard = 0; guard < 1000; guard++) {
      const t = this.next();
      if (!t) return { type: 'inlineImage', start, end: n, certain: false };
      if (t.type === 'op' && t.value === 'ID') break;
      if (t.type === 'inlineImage') return { ...t, start, certain: false };
      if (key === null) {
        key = t.type === 'name' ? t.value : '';
      } else {
        if (key) dict.set(key, t);
        // Arrays (e.g. /Decode [1 0]) are skipped token by token.
        if (t.type === 'arrayStart') {
          for (let d = 0; d < 64; d++) {
            const u = this.next();
            if (!u || u.type === 'arrayEnd') break;
          }
        }
        key = null;
      }
    }
    // One whitespace byte follows ID.
    let data = this.pos;
    if (data < n && isWs(b[data]!)) data++;

    const num = (k1: string, k2: string) => {
      const t = dict.get(k1) ?? dict.get(k2);
      return t?.type === 'number' ? t.value : undefined;
    };
    const nameOf = (k1: string, k2: string) => {
      const t = dict.get(k1) ?? dict.get(k2);
      return t?.type === 'name' ? t.value : undefined;
    };
    const filtered = dict.has('F') || dict.has('Filter');
    const w = num('W', 'Width');
    const h = num('H', 'Height');
    const mask = dict.get('IM') ?? dict.get('ImageMask');
    const isMask = mask?.type === 'bool' && mask.value;
    const bpc = isMask ? 1 : num('BPC', 'BitsPerComponent');
    const cs = nameOf('CS', 'ColorSpace');
    const comps = isMask
      ? 1
      : cs === 'G' || cs === 'DeviceGray' || cs === 'I' || cs === 'Indexed'
        ? 1
        : cs === 'RGB' || cs === 'DeviceRGB'
          ? 3
          : cs === 'CMYK' || cs === 'DeviceCMYK'
            ? 4
            : undefined;
    if (!filtered && w && h && bpc && comps && w > 0 && h > 0 && w * h < 1e9) {
      const len = Math.ceil((w * comps * bpc) / 8) * h;
      const after = data + len;
      // Exact length: expect optional whitespace then EI.
      let k = after;
      while (k < n && isWs(b[k]!)) k++;
      if (b[k] === 0x45 && b[k + 1] === 0x49 && (k + 2 >= n || !isRegular(b[k + 2]!))) {
        this.pos = k + 2;
        // Readers that search for EI (pdf.js does) would end the image early at an EI inside
        // its data and read the rest as content: then the two readings differ.
        let early = false;
        for (let i = data; i + 1 < after && !early; i++) {
          early =
            b[i] === 0x45 &&
            b[i + 1] === 0x49 &&
            (i === data || isWs(b[i - 1]!)) &&
            (i + 2 >= n || !isRegular(b[i + 2]!));
        }
        return { type: 'inlineImage', start, end: this.pos, certain: !early };
      }
    }
    // Search for EI preceded by whitespace and followed by plausible text.
    for (let i = data; i + 1 < n; i++) {
      if (b[i] !== 0x45 || b[i + 1] !== 0x49) continue;
      if (i > data && !isWs(b[i - 1]!)) continue;
      if (i + 2 < n && isRegular(b[i + 2]!)) continue;
      if (plausibleAfter(b, i + 2)) {
        this.pos = i + 2;
        return { type: 'inlineImage', start, end: this.pos, certain: true };
      }
    }
    this.pos = n;
    return { type: 'inlineImage', start, end: n, certain: false };
  }
}

/** After a candidate EI: the next bytes (up to 32) are printable ASCII or whitespace. */
function plausibleAfter(b: Uint8Array, from: number): boolean {
  const end = Math.min(b.length, from + 32);
  for (let i = from; i < end; i++) {
    const c = b[i]!;
    if (!(isWs(c) || (c >= 0x20 && c < 0x7f))) return false;
  }
  return true;
}

export function latin1(b: Uint8Array, start: number, end: number): string {
  // In chunks: spreading a very long range would overflow the argument limit.
  let s = '';
  for (let i = start; i < end; i += 8192) {
    s += String.fromCharCode(...b.subarray(i, Math.min(end, i + 8192)));
  }
  return s;
}

/** PDF numbers; malformed ones (`1.2.3`, `--5`) read as NaN, which callers refuse. */
function parseNumber(s: string): number {
  let i = 0;
  let sign = 1;
  if (s[0] === '+' || s[0] === '-') {
    if (s[0] === '-') sign = -1;
    i = 1;
  }
  let v = 0;
  let digits = 0;
  while (i < s.length && s.charCodeAt(i) >= 48 && s.charCodeAt(i) <= 57) {
    v = v * 10 + (s.charCodeAt(i) - 48);
    i++;
    digits++;
  }
  if (s[i] === '.') {
    i++;
    let scale = 0.1;
    while (i < s.length && s.charCodeAt(i) >= 48 && s.charCodeAt(i) <= 57) {
      v += (s.charCodeAt(i) - 48) * scale;
      scale /= 10;
      i++;
      digits++;
    }
  }
  if (digits === 0 || i !== s.length) return NaN;
  return sign * v;
}
