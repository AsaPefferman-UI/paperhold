// How pdf.js reads one object's source: a mirror of pdf.js 6.5's `Lexer` and `Parser.getObj`
// (pdf.worker.mjs), for object syntax only (no streams' data, inline images or encryption).
//
// pdf-lib re-serializes every object it doesn't copy, in its own spelling. Reading the original
// source and pdf-lib's serialization of it with this mirror shows whether pdf.js will read the
// download's object as it read the original's (`syntaxProblem`, versions.ts). Kept close to
// pdf.js line by line so a review can diff it; when pdfjs-dist is upgraded, check it again.

/** pdf.js's `specialChars`: 1 for whitespace, 2 for delimiters. */
function special(ch: number): 0 | 1 | 2 {
  if (ch === 0 || ch === 9 || ch === 10 || ch === 12 || ch === 13 || ch === 32) return 1;
  // ( ) < > [ ] { } / %
  if (
    ch === 0x28 ||
    ch === 0x29 ||
    ch === 0x3c ||
    ch === 0x3e ||
    ch === 0x5b ||
    ch === 0x5d ||
    ch === 0x7b ||
    ch === 0x7d ||
    ch === 0x2f ||
    ch === 0x25
  ) {
    return 2;
  }
  return 0;
}

/** pdf.js's `isWhiteSpace` (core_utils.js): fewer characters than `specialChars` 1. */
const isWhiteSpace = (ch: number) => ch === 0x20 || ch === 0x09 || ch === 0x0d || ch === 0x0a;

function toHexDigit(ch: number): number {
  if (ch >= 0x30 && ch <= 0x39) return ch & 0x0f;
  if ((ch >= 0x41 && ch <= 0x46) || (ch >= 0x61 && ch <= 0x66)) return (ch & 0x0f) + 9;
  return -1;
}

// No parameter properties: core runs under Node's type stripping (fuzz), which rejects them.
class Cmd {
  readonly cmd: string;
  constructor(cmd: string) {
    this.cmd = cmd;
  }
}
class Name {
  readonly name: string;
  constructor(name: string) {
    this.name = name;
  }
}
const EOF = Symbol('EOF');
type Token = number | string | boolean | null | Cmd | Name | typeof EOF;

/** A value as pdf.js's parser returns it, as canonical JSON-able data. */
export type PdfjsValue =
  | number
  | boolean
  | null
  | { s: string }
  | { name: string }
  | { cmd: string }
  | { ref: string }
  | PdfjsValue[]
  | { dict: [string, PdfjsValue][] };

class FormatError extends Error {}

class Lexer {
  private readonly bytes: Uint8Array;
  private pos: number;
  currentChar: number;
  /** Where the last token returned by getObj began. */
  tokenStart = 0;
  constructor(bytes: Uint8Array, start: number) {
    this.bytes = bytes;
    this.pos = start;
    this.currentChar = this.nextChar();
  }
  nextChar(): number {
    this.currentChar = this.pos < this.bytes.length ? this.bytes[this.pos++]! : -1;
    return this.currentChar;
  }
  /** The offset of the next byte the lexer will read. */
  here(): number {
    return this.currentChar < 0 ? this.bytes.length : this.pos - 1;
  }
  peekChar(): number {
    return this.pos < this.bytes.length ? this.bytes[this.pos]! : -1;
  }
  getNumber(): number {
    let ch = this.currentChar;
    let divideBy = 0;
    let sign = 1;
    if (ch === 0x2d) {
      sign = -1;
      ch = this.nextChar();
      if (ch === 0x2d) ch = this.nextChar();
    } else if (ch === 0x2b) {
      ch = this.nextChar();
    }
    if (ch === 0x0a || ch === 0x0d) {
      do {
        ch = this.nextChar();
      } while (ch === 0x0a || ch === 0x0d);
    }
    if (ch === 0x2e) {
      divideBy = 10;
      ch = this.nextChar();
    }
    if (ch < 0x30 || ch > 0x39) {
      if (isWhiteSpace(ch) || ch === 0x28 || ch === 0x3c || ch === -1) return 0;
      throw new FormatError(`Invalid number: ${ch}`);
    }
    let baseValue = ch - 0x30;
    while ((ch = this.nextChar()) >= 0) {
      if (ch >= 0x30 && ch <= 0x39) {
        if (divideBy !== 0) divideBy *= 10;
        baseValue = baseValue * 10 + (ch - 0x30);
      } else if (ch === 0x2e) {
        if (divideBy === 0) divideBy = 1;
        else break;
      } else if (ch === 0x2d) {
        // "minus sign in the middle": ignored
      } else {
        break;
      }
    }
    if (divideBy !== 0) baseValue /= divideBy;
    return sign * baseValue;
  }
  getString(): string {
    let numParen = 1;
    let done = false;
    const out: string[] = [];
    let ch = this.nextChar();
    while (true) {
      let charBuffered = false;
      switch (ch | 0) {
        case -1:
          done = true;
          break;
        case 0x28:
          ++numParen;
          out.push('(');
          break;
        case 0x29:
          if (--numParen === 0) {
            this.nextChar();
            done = true;
          } else {
            out.push(')');
          }
          break;
        case 0x5c:
          ch = this.nextChar();
          switch (ch) {
            case -1:
              done = true;
              break;
            case 0x6e:
              out.push('\n');
              break;
            case 0x72:
              out.push('\r');
              break;
            case 0x74:
              out.push('\t');
              break;
            case 0x62:
              out.push('\b');
              break;
            case 0x66:
              out.push('\f');
              break;
            case 0x5c:
              out.push('\\');
              break;
            case 0x28:
              out.push('(');
              break;
            case 0x29:
              out.push(')');
              break;
            case 0x30:
            case 0x31:
            case 0x32:
            case 0x33:
            case 0x34:
            case 0x35:
            case 0x36:
            case 0x37: {
              let x = ch & 0x0f;
              ch = this.nextChar();
              charBuffered = true;
              if (ch >= 0x30 && ch <= 0x37) {
                x = (x << 3) + (ch & 0x0f);
                ch = this.nextChar();
                if (ch >= 0x30 && ch <= 0x37) {
                  charBuffered = false;
                  x = (x << 3) + (ch & 0x0f);
                }
              }
              out.push(String.fromCharCode(x));
              break;
            }
            case 0x0d:
              if (this.peekChar() === 0x0a) this.nextChar();
              break;
            case 0x0a:
              break;
            default:
              out.push(String.fromCharCode(ch));
              break;
          }
          break;
        default:
          out.push(String.fromCharCode(ch));
          break;
      }
      if (done) break;
      if (!charBuffered) ch = this.nextChar();
    }
    return out.join('');
  }
  getName(): Name {
    let ch: number;
    let previousCh: number;
    const out: string[] = [];
    while ((ch = this.nextChar()) >= 0 && !special(ch)) {
      if (ch === 0x23) {
        ch = this.nextChar();
        if (special(ch)) {
          out.push('#');
          break;
        }
        const x = toHexDigit(ch);
        if (x !== -1) {
          previousCh = ch;
          ch = this.nextChar();
          const x2 = toHexDigit(ch);
          if (x2 === -1) {
            out.push('#', String.fromCharCode(previousCh));
            if (special(ch)) break;
            out.push(String.fromCharCode(ch));
            continue;
          }
          out.push(String.fromCharCode((x << 4) | x2));
        } else {
          out.push('#', String.fromCharCode(ch));
        }
      } else {
        out.push(String.fromCharCode(ch));
      }
    }
    return new Name(out.join(''));
  }
  getHexString(): string {
    const out: string[] = [];
    let ch = this.currentChar;
    let firstDigit = -1;
    while (true) {
      if (ch < 0) break;
      if (ch === 0x3e) {
        this.nextChar();
        break;
      }
      if (special(ch) === 1) {
        ch = this.nextChar();
        continue;
      }
      const digit = toHexDigit(ch);
      if (digit !== -1) {
        if (firstDigit === -1) firstDigit = digit;
        else {
          out.push(String.fromCharCode((firstDigit << 4) | digit));
          firstDigit = -1;
        }
      }
      ch = this.nextChar();
    }
    if (firstDigit !== -1) out.push(String.fromCharCode(firstDigit << 4));
    return out.join('');
  }
  getObj(): Token {
    let comment = false;
    let ch = this.currentChar;
    while (true) {
      if (ch < 0) return EOF;
      if (comment) {
        if (ch === 0x0a || ch === 0x0d) comment = false;
      } else if (ch === 0x25) {
        comment = true;
      } else if (special(ch) !== 1) {
        break;
      }
      ch = this.nextChar();
    }
    this.tokenStart = this.pos - 1;
    switch (ch | 0) {
      case 0x30:
      case 0x31:
      case 0x32:
      case 0x33:
      case 0x34:
      case 0x35:
      case 0x36:
      case 0x37:
      case 0x38:
      case 0x39:
      case 0x2b:
      case 0x2d:
      case 0x2e:
        return this.getNumber();
      case 0x28:
        // A string is tagged so it is never mistaken for a keyword.
        return `(${this.getString()}`;
      case 0x2f:
        return this.getName();
      case 0x5b:
        this.nextChar();
        return new Cmd('[');
      case 0x5d:
        this.nextChar();
        return new Cmd(']');
      case 0x3c:
        ch = this.nextChar();
        if (ch === 0x3c) {
          this.nextChar();
          return new Cmd('<<');
        }
        return `(${this.getHexString()}`;
      case 0x3e:
        ch = this.nextChar();
        if (ch === 0x3e) {
          this.nextChar();
          return new Cmd('>>');
        }
        return new Cmd('>');
      case 0x7b:
        this.nextChar();
        return new Cmd('{');
      case 0x7d:
        this.nextChar();
        return new Cmd('}');
      case 0x29:
        this.nextChar();
        throw new FormatError('Illegal character: )');
    }
    let str = String.fromCharCode(ch);
    if (ch < 0x20 || ch > 0x7f) {
      const nextCh = this.peekChar();
      if (nextCh >= 0x20 && nextCh <= 0x7f) {
        this.nextChar();
        return new Cmd(str);
      }
    }
    while ((ch = this.nextChar()) >= 0 && !special(ch)) {
      if (str.length === 128) throw new FormatError('Command token too long');
      str += String.fromCharCode(ch);
    }
    if (str === 'true') return true;
    if (str === 'false') return false;
    if (str === 'null') return null;
    return new Cmd(str);
  }
}

/** pdf.js's `Parser.getObj` without streams, inline images or encryption. */
class Parser {
  private buf1: Token;
  private buf2: Token;
  /** Where buf2 began in the source. */
  buf2Start = 0;
  private readonly lexer: Lexer;
  constructor(lexer: Lexer) {
    this.lexer = lexer;
    this.buf1 = lexer.getObj();
    this.buf2 = lexer.getObj();
    this.buf2Start = lexer.tokenStart;
  }
  private shift(): void {
    if (this.buf2 instanceof Cmd && this.buf2.cmd === 'ID') {
      this.buf1 = this.buf2;
      this.buf2 = null;
    } else {
      this.buf1 = this.buf2;
      this.buf2 = this.lexer.getObj();
      this.buf2Start = this.lexer.tokenStart;
    }
  }
  /** Whether a stream's data follows the object just read (pdf.js's `isCmd(buf2, "stream")`). */
  get streamFollows(): boolean {
    return this.isCmd(this.buf2, 'stream');
  }
  private isCmd(t: Token, cmd: string): boolean {
    return t instanceof Cmd && t.cmd === cmd;
  }
  getObj(): PdfjsValue {
    const buf1 = this.buf1;
    this.shift();
    if (buf1 instanceof Cmd) {
      switch (buf1.cmd) {
        case 'BI':
          throw new FormatError('inline image in an object');
        case '[': {
          const array: PdfjsValue[] = [];
          while (!this.isCmd(this.buf1, ']') && this.buf1 !== EOF) array.push(this.getObj());
          if (this.buf1 === EOF) throw new FormatError('End of file inside array.');
          this.shift();
          return array;
        }
        case '<<': {
          const dict = new Map<string, PdfjsValue>();
          while (!this.isCmd(this.buf1, '>>') && this.buf1 !== EOF) {
            if (!(this.buf1 instanceof Name)) {
              this.shift(); // "Malformed dictionary: key must be a name object"
              continue;
            }
            const key = this.buf1.name;
            this.shift();
            if ((this.buf1 as Token) === EOF) break;
            dict.set(key, this.getObj());
          }
          if (this.buf1 === EOF) throw new FormatError('End of file inside dictionary.');
          // A stream's dictionary ends here; its data is not read.
          if (!this.isCmd(this.buf2, 'stream')) this.shift();
          return { dict: [...dict].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)) };
        }
        default:
          return { cmd: buf1.cmd };
      }
    }
    if (typeof buf1 === 'number' && Number.isInteger(buf1)) {
      if (
        typeof this.buf1 === 'number' &&
        Number.isInteger(this.buf1) &&
        this.isCmd(this.buf2, 'R')
      ) {
        const ref = { ref: `${buf1} ${this.buf1}` };
        this.shift();
        this.shift();
        return ref;
      }
      return buf1;
    }
    if (typeof buf1 === 'string') return { s: buf1.slice(1) };
    if (buf1 instanceof Name) return { name: buf1.name };
    if (buf1 === EOF) throw new FormatError('End of file');
    return buf1;
  }
}

/**
 * The object pdf.js reads at `start` of `bytes`, as canonical data, or undefined when pdf.js
 * can't read one there. For a stream, only its dictionary, and `streamAt`: where the keyword
 * `stream` begins.
 */
export function pdfjsObject(
  bytes: Uint8Array,
  start: number,
): { value: PdfjsValue; streamAt?: number } | undefined {
  try {
    const parser = new Parser(new Lexer(bytes, start));
    const value = parser.getObj();
    const isDict = typeof value === 'object' && value !== null && 'dict' in value;
    return isDict && parser.streamFollows ? { value, streamAt: parser.buf2Start } : { value };
  } catch {
    return undefined;
  }
}

const isInt = (v: unknown): v is number => typeof v === 'number' && Number.isInteger(v);
const isCmdValue = (v: PdfjsValue, cmd: string) =>
  typeof v === 'object' && v !== null && 'cmd' in v && v.cmd === cmd;

/**
 * The object header "num gen obj" pdf.js reads at `offset` (XRef.fetchUncompressed), and where
 * the object's body starts, or undefined. pdf.js takes "objN" as the number N and throws on
 * any other word starting "obj" (such as "obj.5"); both are refused here, as is anything but
 * two integers and "obj".
 */
export function pdfjsHeader(
  bytes: Uint8Array,
  offset: number,
): { num: number; gen: number; body: number } | undefined {
  try {
    const lexer = new Lexer(bytes, offset);
    const num = lexer.getObj();
    const gen = lexer.getObj();
    const obj = lexer.getObj();
    if (!isInt(num) || !isInt(gen) || !(obj instanceof Cmd) || obj.cmd !== 'obj') return undefined;
    return { num, gen, body: lexer.here() };
  } catch {
    return undefined;
  }
}

/** One entry of a classic cross-reference table, as pdf.js reads it. */
export interface PdfjsTableEntry {
  num: number;
  free: boolean;
  offset: number;
  gen: number;
}

/**
 * A classic "xref" table at `offset` and its trailer dictionary, read as pdf.js 6.5 reads them
 * (XRef.readXRef, processXRefTable, readXRefTable), or undefined where pdf.js throws. Entries
 * are in file order; pdf.js keeps the first one it reads for each number.
 */
export function pdfjsXrefTable(
  bytes: Uint8Array,
  offset: number,
): { entries: PdfjsTableEntry[]; trailer: Map<string, PdfjsValue> } | undefined {
  try {
    const parser = new Parser(new Lexer(bytes, offset));
    if (!isCmdValue(parser.getObj(), 'xref')) return undefined;
    const entries: PdfjsTableEntry[] = [];
    for (;;) {
      const head = parser.getObj();
      if (isCmdValue(head, 'trailer')) break;
      let first = head;
      const count = parser.getObj();
      if (!isInt(first) || !isInt(count)) return undefined;
      for (let i = 0; i < count; i++) {
        const at = parser.getObj();
        const gen = parser.getObj();
        const type = parser.getObj();
        const free = isCmdValue(type, 'f');
        if (!isInt(at) || !isInt(gen) || !(free || isCmdValue(type, 'n'))) return undefined;
        // pdf.js: a subsection "1 n" whose first entry is free starts at object 0.
        if (i === 0 && free && first === 1) first = 0;
        entries.push({ num: first + i, free, offset: at, gen });
      }
    }
    const trailer = parser.getObj();
    if (typeof trailer !== 'object' || trailer === null || !('dict' in trailer)) return undefined;
    return { entries, trailer: new Map(trailer.dict) };
  } catch {
    return undefined;
  }
}

/**
 * The header of an object stream's decoded data, as pdf.js reads it (XRef.fetchCompressed):
 * `n` pairs of object number and offset, all integers, or undefined where pdf.js throws.
 */
export function pdfjsObjStmHeader(
  data: Uint8Array,
  n: number,
): { nums: number[]; offsets: number[] } | undefined {
  try {
    const parser = new Parser(new Lexer(data, 0));
    const nums: number[] = [];
    const offsets: number[] = [];
    for (let i = 0; i < n; i++) {
      const num = parser.getObj();
      const at = parser.getObj();
      if (!isInt(num) || !isInt(at)) return undefined;
      nums.push(num);
      offsets.push(at);
    }
    return { nums, offsets };
  } catch {
    return undefined;
  }
}

/**
 * Where a stream's data starts in `bytes`, given where its keyword `stream` starts: pdf.js
 * (Parser.makeStream) skips to the next line (`Lexer.skipToNextLine`: past the first CR, LF or
 * CR LF).
 */
export function pdfjsStreamData(bytes: Uint8Array, streamAt: number): number {
  let p = streamAt + 6;
  while (p < bytes.length) {
    const ch = bytes[p]!;
    if (ch === 0x0d) {
      p++;
      if (bytes[p] === 0x0a) p++;
      return p;
    }
    p++;
    if (ch === 0x0a) return p;
  }
  return p;
}

/**
 * A hex string's characters as pdf.js's lexer reads them, given the text between `<` and `>`:
 * white space skipped, other non-hex characters ignored, digits paired in order, and an odd
 * last digit padded with 0 (`Lexer.getHexString`). pdf-lib pairs the raw characters instead.
 */
export function pdfjsHexString(text: string): string {
  const bytes = new Uint8Array(text.length + 2);
  bytes[0] = 0x3c;
  for (let i = 0; i < text.length; i++) bytes[i + 1] = text.charCodeAt(i) & 0xff;
  bytes[text.length + 1] = 0x3e;
  const lexer = new Lexer(bytes, 1);
  return lexer.getHexString();
}

/**
 * Where pdf-lib 1.17 starts a stream's data, given where its keyword `stream` starts:
 * right after `stream` followed by SP CR LF, CR LF, CR or LF (PDFObjectParser's streamEOF1-4),
 * else right after `stream` itself. pdf.js skips to the next line instead (`pdfjsStreamData`),
 * so the two agree only when one of those line ends follows the keyword.
 */
export function pdfLibStreamData(bytes: Uint8Array, streamAt: number): number {
  const p = streamAt + 6;
  const at = (k: number, ...b: number[]) => b.every((c, i) => bytes[k + i] === c);
  if (at(p, 0x20, 0x0d, 0x0a)) return p + 3;
  if (at(p, 0x0d, 0x0a)) return p + 2;
  if (at(p, 0x0d) || at(p, 0x0a)) return p + 1;
  return p;
}

/**
 * Whether the next token pdf.js reads at `pos` is `endstream` (Parser.makeStream checks this
 * after /Length bytes of data, and otherwise searches for the keyword itself).
 */
export function pdfjsEndstreamAt(bytes: Uint8Array, pos: number): boolean {
  try {
    const token = new Lexer(bytes, pos).getObj();
    return token instanceof Cmd && token.cmd === 'endstream';
  } catch {
    return false;
  }
}
