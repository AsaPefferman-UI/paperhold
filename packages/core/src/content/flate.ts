/* Copyright 2012 Mozilla Foundation
 *
 * Licensed under the Apache License, Version 2.0 (the "License");
 * you may not use this file except in compliance with the License.
 * You may obtain a copy of the License at
 *
 *     http://www.apache.org/licenses/LICENSE-2.0
 *
 * Unless required by applicable law or agreed to in writing, software
 * distributed under the License is distributed on an "AS IS" BASIS,
 * WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
 * See the License for the specific language governing permissions and
 * limitations under the License.
 */
//
// Paperhold's Flate decoder: pdf.js 6.5.438's FlateStream (src/core/flate_stream.js, with the
// DecodeStream buffer logic it relies on), ported to TypeScript and changed to REFUSE where
// pdf.js would quietly stop or read garbage (PR #61 review 18). pdf.js reads page content,
// object streams, cross-reference streams, font files and CMaps with this JavaScript decoder,
// or with the browser's DecompressionStream, which only succeeds on a valid zlib stream (on
// which the two agree) and otherwise falls back to this decoder. So core reads exactly the
// bytes pdf.js reads, or nothing:
// - every FormatError pdf.js catches in readBlock (and then keeps what it has) throws here;
// - a stored block cut short, a distance of 0 or before the start of the output, which pdf.js
//   reads without an error into bytes nobody wrote, throw here;
// - a stored block whose length pdf.js reads from the wrong place throws: after a Huffman block
//   pdf.js may hold whole bytes of input in its bit buffer, which it drops before reading the
//   length from the input, where zlib reads them as the length. On 1 KB or more of compressed
//   data pdf.js reads page content, font files and CMaps with the browser's zlib (falling back
//   to this decoder when zlib fails), and object streams and cross-reference streams with this
//   decoder, so it would read the stream two ways;
// - output past `cap` throws.
// What is not an error in pdf.js is kept as it is: the header check, the checksum never read,
// data after the final block ignored, Huffman tables built as pdf.js builds them (incomplete or
// over-subscribed ones included), and an empty stored block at the very end taken as the end.

/** A reason pdf.js would read this Flate data differently, or read only part of it. */
export class FlateFormatError extends Error {}
/** Output past the caller's cap. */
export class FlateCapError extends Error {}

const codeLenCodeMap = new Uint8Array([
  16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15,
]);

const lengthDecode = new Int32Array([
  0x00003, 0x00004, 0x00005, 0x00006, 0x00007, 0x00008, 0x00009, 0x0000a, 0x1000b, 0x1000d, 0x1000f,
  0x10011, 0x20013, 0x20017, 0x2001b, 0x2001f, 0x30023, 0x3002b, 0x30033, 0x3003b, 0x40043, 0x40053,
  0x40063, 0x40073, 0x50083, 0x500a3, 0x500c3, 0x500e3, 0x00102, 0x00102, 0x00102,
]);

const distDecode = new Int32Array([
  0x00001, 0x00002, 0x00003, 0x00004, 0x10005, 0x10007, 0x20009, 0x2000d, 0x30011, 0x30019, 0x40021,
  0x40031, 0x50041, 0x50061, 0x60081, 0x600c1, 0x70101, 0x70181, 0x80201, 0x80301, 0x90401, 0x90601,
  0xa0801, 0xa0c01, 0xb1001, 0xb1801, 0xc2001, 0xc3001, 0xd4001, 0xd6001,
]);

type Table = [codes: Int32Array, maxLen: number];

/** pdf.js's generateHuffmanTable, unchanged. */
function huffmanTable(lengths: Uint8Array): Table {
  const n = lengths.length;
  let maxLen = 0;
  for (let i = 0; i < n; ++i) if (lengths[i]! > maxLen) maxLen = lengths[i]!;
  const size = 1 << maxLen;
  const codes = new Int32Array(size);
  for (let len = 1, code = 0, skip = 2; len <= maxLen; ++len, code <<= 1, skip <<= 1) {
    for (let val = 0; val < n; ++val) {
      if (lengths[val] === len) {
        let code2 = 0;
        let t = code;
        for (let i = 0; i < len; ++i) {
          code2 = (code2 << 1) | (t & 1);
          t >>= 1;
        }
        const entry = (len << 16) | val;
        for (let i = code2; i < size; i += skip) codes[i] = entry;
        ++code;
      }
    }
  }
  return [codes, maxLen];
}

// The fixed tables, built as pdf.js's fixedLitCodeTab and fixedDistCodeTab are.
const fixedLit = (() => {
  const l = new Uint8Array(288);
  l.fill(8, 0, 144);
  l.fill(9, 144, 256);
  l.fill(7, 256, 280);
  l.fill(8, 280, 288);
  return huffmanTable(l);
})();
// pdf.js's distance table has 32 entries, codes 30 and 31 empty (0): the same as built here.
const fixedDist = huffmanTable(new Uint8Array(30).fill(5));

/** Whether data starts with a zlib header pdf.js's FlateStream accepts (deflate, no dictionary). */
export const zlibHeader = (d: Uint8Array) =>
  d.length >= 2 && (d[0]! & 0x0f) === 8 && ((d[0]! << 8) | d[1]!) % 31 === 0 && !(d[1]! & 0x20);

/** How far back deflate data can copy from: the most output `pdfjsInflate` must hold on to. */
const WINDOW = 32768;
/** Output held at a time when it is handed on in pieces; a stored block (64 KB) fits. */
const PIECE = 1024 * 1024;

/**
 * Inflate `data` (zlib, header included) exactly as pdf.js's FlateStream does, or throw
 * `FlateFormatError` where pdf.js would stop early or read bytes the data doesn't define, and
 * `FlateCapError` past `cap` bytes. The caller checks the header (`zlibHeader`).
 *
 * With `sink`, the output goes there in pieces, each valid only during the call, and little of it
 * is held at a time; the result is empty. What the sink got before an error must not be used.
 */
export function pdfjsInflate(
  data: Uint8Array,
  cap: number,
  sink?: (piece: Uint8Array) => void,
): Uint8Array {
  if (!zlibHeader(data)) throw new FlateFormatError('no zlib header pdf.js accepts');
  let pos = 2; // the input position (pdf.js's Stream.pos)
  let codeBuf = 0;
  let codeSize = 0;
  const most = sink ? WINDOW + PIECE : cap + 1;
  let out = new Uint8Array(Math.min(Math.max(1024, data.length * 4), most));
  let outLen = 0;
  /** With `sink`: output no longer in `out`, and how much at the start of `out` was handed on. */
  let gone = 0;
  let handed = 0;
  let eof = false;

  const ensure = (requested: number) => {
    if (gone + requested > cap) throw new FlateCapError();
    if (requested <= out.length) return;
    if (sink && requested > most) {
      // Callers ask for at most 64 KB more, which fits once all but the window is let go.
      sink(out.subarray(handed, outLen));
      out.copyWithin(0, outLen - WINDOW, outLen);
      requested -= outLen - WINDOW;
      gone += outLen - WINDOW;
      outLen = handed = WINDOW;
      if (requested <= out.length) return;
    }
    let size = out.length;
    while (size < requested) size *= 2;
    const next = new Uint8Array(Math.min(size, most));
    next.set(out.subarray(0, outLen));
    out = next;
  };
  const getByte = () => (pos < data.length ? data[pos++]! : -1);
  const getBits = (bits: number) => {
    let b: number;
    while (codeSize < bits) {
      if ((b = getByte()) === -1) throw new FlateFormatError('Bad encoding in flate stream');
      codeBuf |= b << codeSize;
      codeSize += 8;
    }
    b = codeBuf & ((1 << bits) - 1);
    codeBuf >>= bits;
    codeSize -= bits;
    return b;
  };
  const getCode = (table: Table) => {
    const [codes, maxLen] = table;
    let b: number;
    while (codeSize < maxLen) {
      if ((b = getByte()) === -1) break;
      codeBuf |= b << codeSize;
      codeSize += 8;
    }
    const code = codes[codeBuf & ((1 << maxLen) - 1)]!;
    const codeLen = code >> 16;
    const codeVal = code & 0xffff;
    if (codeLen < 1 || codeSize < codeLen) {
      throw new FlateFormatError('Bad encoding in flate stream');
    }
    codeBuf >>= codeLen;
    codeSize -= codeLen;
    return codeVal;
  };

  const readBlock = () => {
    let hdr = getBits(3);
    if (hdr & 1) eof = true;
    hdr >>= 1;
    if (hdr === 0) {
      // A stored block: its header is read from the input position, as pdf.js does, after
      // dropping the bit buffer. Whole bytes in it are bytes zlib reads as the length.
      if (codeSize >= 8) throw new FlateFormatError('stored block length read two ways');
      if (pos + 4 > data.length) throw new FlateFormatError('Bad block header in flate stream');
      const blockLen = data[pos]! | (data[pos + 1]! << 8);
      const check = data[pos + 2]! | (data[pos + 3]! << 8);
      pos += 4;
      if (check !== (~blockLen & 0xffff) && (blockLen !== 0 || check !== 0)) {
        throw new FlateFormatError('Bad uncompressed block length in flate stream');
      }
      codeBuf = 0;
      codeSize = 0;
      if (blockLen === 0) {
        if (pos >= data.length) eof = true;
      } else {
        // pdf.js keeps a block cut short and stops; refuse instead.
        if (pos + blockLen > data.length) throw new FlateFormatError('stored block cut short');
        ensure(outLen + blockLen);
        out.set(data.subarray(pos, pos + blockLen), outLen);
        outLen += blockLen;
        pos += blockLen;
      }
      return;
    }
    let lit: Table;
    let dist: Table;
    if (hdr === 1) {
      lit = fixedLit;
      dist = fixedDist;
    } else if (hdr === 2) {
      const numLitCodes = getBits(5) + 257;
      const numDistCodes = getBits(5) + 1;
      const numCodeLenCodes = getBits(4) + 4;
      const codeLenCodeLengths = new Uint8Array(codeLenCodeMap.length);
      for (let i = 0; i < numCodeLenCodes; ++i) {
        codeLenCodeLengths[codeLenCodeMap[i]!] = getBits(3);
      }
      const codeLenCodeTab = huffmanTable(codeLenCodeLengths);
      let len = 0;
      let i = 0;
      const codes = numLitCodes + numDistCodes;
      const codeLengths = new Uint8Array(codes);
      while (i < codes) {
        const code = getCode(codeLenCodeTab);
        let bitsLength: number;
        let bitsOffset: number;
        let what: number;
        if (code === 16) {
          bitsLength = 2;
          bitsOffset = 3;
          what = len;
        } else if (code === 17) {
          bitsLength = 3;
          bitsOffset = 3;
          what = len = 0;
        } else if (code === 18) {
          bitsLength = 7;
          bitsOffset = 11;
          what = len = 0;
        } else {
          codeLengths[i++] = len = code;
          continue;
        }
        const repeatLen = getBits(bitsLength) + bitsOffset;
        if (repeatLen > 0) {
          codeLengths.fill(what, i, i + repeatLen);
          i += repeatLen;
        }
      }
      lit = huffmanTable(codeLengths.subarray(0, numLitCodes));
      dist = huffmanTable(codeLengths.subarray(numLitCodes, codes));
    } else {
      throw new FlateFormatError('Unknown block type in flate stream');
    }
    while (true) {
      let code1 = getCode(lit);
      if (code1 < 256) {
        ensure(outLen + 1);
        out[outLen++] = code1;
        continue;
      }
      if (code1 === 256) return;
      code1 = lengthDecode[code1 - 257] ?? 0;
      let code2 = code1 >> 16;
      if (code2 > 0) code2 = getBits(code2);
      const len = (code1 & 0xffff) + code2;
      const d = getCode(dist);
      // Distance codes 30 and 31 are undefined: pdf.js reads a distance of 0.
      if (d >= distDecode.length) throw new FlateFormatError('undefined distance code');
      code1 = distDecode[d]!;
      code2 = code1 >> 16;
      if (code2 > 0) code2 = getBits(code2);
      const distance = (code1 & 0xffff) + code2;
      // Before the start of the output, pdf.js copies from wherever its buffer points.
      if (distance > outLen) throw new FlateFormatError('distance before the start');
      ensure(outLen + len);
      if (len <= distance) {
        out.copyWithin(outLen, outLen - distance, outLen - distance + len);
        outLen += len;
      } else {
        for (let k = 0; k < len; ++k, ++outLen) out[outLen] = out[outLen - distance]!;
      }
    }
  };

  while (!eof) readBlock();
  if (sink) {
    sink(out.subarray(handed, outLen));
    return new Uint8Array(0);
  }
  return out.subarray(0, outLen);
}
