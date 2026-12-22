// Core's Flate decoder (src/content/flate.ts, pdf.js 6.5.438's FlateStream with refusals) against
// pdf.js's real one (review 18 L). pdf.js exports no FlateStream, so each case is a one-stream
// PDF read through getAttachmentContent, which decodes an embedded file's stream synchronously
// with the JavaScript FlateStream, the decoder pdf.js uses for object streams, cross-reference
// streams and small content streams. pdf.js logs "Info: <reason>" (verbosity 5) when it catches
// a FormatError and keeps what it has read so far.
// The rule: core never returns bytes other than pdf.js's, and refuses whenever pdf.js stops
// early. Random and mutated deflate data, seeded, so a failure reproduces.
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { constants, deflateRawSync, deflateSync } from 'node:zlib';
import { getDocument } from 'pdfjs-dist/legacy/build/pdf.mjs';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { FlateCapError, FlateFormatError, pdfjsInflate } from '../src/content/flate.ts';
import { FlateHeaderError, inflateCapped } from '../src/content/page.ts';

const latin = (s: string) => Uint8Array.from(s, (c) => c.charCodeAt(0));

/** A one-page PDF whose embedded file "a" is `z`, a FlateDecode stream. */
function attachment(z: Uint8Array): Uint8Array {
  let out = '%PDF-1.7\n';
  const at: number[] = [];
  const objects: [number, string][] = [
    [1, '<< /Type /Catalog /Pages 2 0 R /Names << /EmbeddedFiles << /Names [(a) 4 0 R] >> >> >>'],
    [2, '<< /Type /Pages /Kids [3 0 R] /Count 1 >>'],
    [3, '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 10 10] >>'],
    [4, '<< /Type /Filespec /F (a) /UF (a) /EF << /F 5 0 R >> >>'],
    [
      5,
      `<< /Type /EmbeddedFile /Filter /FlateDecode /Length ${z.length} >>\nstream\n${String.fromCharCode(...z)}\nendstream`,
    ],
  ];
  for (const [n, body] of objects) {
    at[n] = out.length;
    out += `${n} 0 obj\n${body}\nendobj\n`;
  }
  const xref = out.length;
  const rows = at
    .slice(1)
    .map((o) => `${String(o).padStart(10, '0')} 00000 n \n`)
    .join('');
  out += `xref\n0 ${at.length}\n0000000000 65535 f \n${rows}trailer\n<< /Size ${at.length} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return latin(out);
}

const infos: string[] = [];
let spy: ReturnType<typeof vi.spyOn>;
beforeAll(() => {
  spy = vi.spyOn(console, 'info').mockImplementation((m: unknown) => void infos.push(String(m)));
});
afterAll(() => spy.mockRestore());

/** pdf.js's reading of `z`, and whether it stopped early on an error it caught. */
async function pdfjs(z: Uint8Array): Promise<{ bytes: Uint8Array; stopped: boolean }> {
  infos.length = 0;
  const task = getDocument({ data: attachment(z), verbosity: 5, useSystemFonts: false });
  const doc = await task.promise;
  const bytes = ((await doc.getAttachmentContent('a')) as Uint8Array | null) ?? new Uint8Array(0);
  await task.destroy();
  const stopped = infos.some((m) => /flate stream/i.test(m));
  return { bytes: new Uint8Array(bytes), stopped };
}

/** Core's reading: the bytes, or why it refuses. */
function core(z: Uint8Array): Uint8Array | 'refused' | 'header' {
  try {
    return inflateCapped(z, 1 << 22);
  } catch (err) {
    if (err instanceof FlateHeaderError) return 'header';
    if (err instanceof FlateFormatError) return 'refused';
    throw err;
  }
}

/** A seeded generator (mulberry32). */
function rng(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const SEED = Number(process.env.FLATE_SEED ?? 20261216);

/** Text like content streams, plus noise that zlib stores rather than compresses. */
function sample(r: () => number): Uint8Array {
  const parts: number[] = [];
  const n = 1 + Math.floor(r() * 6);
  for (let i = 0; i < n; i++) {
    if (r() < 0.35) {
      const len = Math.floor(r() * 700);
      for (let k = 0; k < len; k++) parts.push(Math.floor(r() * 256));
    } else {
      const line = `BT /F1 ${Math.floor(r() * 40)} Tf ${Math.floor(r() * 600)} ${Math.floor(r() * 800)} Td (Line ${Math.floor(r() * 1e6)}) Tj ET\n`;
      const rep = 1 + Math.floor(r() * 20);
      for (let k = 0; k < rep; k++) for (const c of line) parts.push(c.charCodeAt(0));
    }
  }
  return Uint8Array.from(parts);
}

function compress(data: Uint8Array, r: () => number): Uint8Array {
  const strategies = [
    constants.Z_DEFAULT_STRATEGY,
    constants.Z_FIXED,
    constants.Z_HUFFMAN_ONLY,
    constants.Z_RLE,
    constants.Z_FILTERED,
  ];
  const level = Math.floor(r() * 10);
  const strategy = strategies[Math.floor(r() * strategies.length)]!;
  return new Uint8Array(deflateSync(data, { level, strategy }));
}

function mutate(z: Uint8Array, r: () => number): Uint8Array {
  const m = z.slice();
  const kind = Math.floor(r() * 5);
  const at = 2 + Math.floor(r() * Math.max(1, m.length - 2));
  if (kind === 0) {
    // Flip a few bits after the header.
    for (let i = 0; i < 1 + Math.floor(r() * 3); i++) {
      const p = 2 + Math.floor(r() * Math.max(1, m.length - 2));
      if (p < m.length) m[p]! ^= 1 << Math.floor(r() * 8);
    }
    return m;
  }
  if (kind === 1) return m.subarray(0, at); // cut short
  if (kind === 2) {
    // A random byte replaced.
    if (at < m.length) m[at] = Math.floor(r() * 256);
    return m;
  }
  if (kind === 3) {
    // Random bytes inserted.
    const extra = Uint8Array.from({ length: 1 + Math.floor(r() * 8) }, () => Math.floor(r() * 256));
    const out = new Uint8Array(m.length + extra.length);
    out.set(m.subarray(0, at));
    out.set(extra, at);
    out.set(m.subarray(at), at + extra.length);
    return out;
  }
  // Random deflate data after a valid header.
  const len = 1 + Math.floor(r() * 64);
  const out = new Uint8Array(len + 2);
  out.set([0x78, 0x9c]);
  for (let i = 2; i < out.length; i++) out[i] = Math.floor(r() * 256);
  return out;
}

describe('core inflates exactly what pdf.js inflates, or refuses', () => {
  it('pins the pdf.js version the decoder was ported from', () => {
    const require = createRequire(import.meta.url);
    const pkg = JSON.parse(readFileSync(require.resolve('pdfjs-dist/package.json'), 'utf8')) as {
      version: string;
    };
    // A new pdf.js may change FlateStream: compare src/core/flate_stream.js with flate.ts,
    // then update this version.
    expect(pkg.version).toBe('6.5.438');
  });

  it(`random and mutated deflate streams (FLATE_SEED=${SEED})`, async () => {
    const r = rng(SEED);
    const tally = { same: 0, refused: 0, header: 0, valid: 0 };
    for (let i = 0; i < 400; i++) {
      const z = compress(sample(r), r);
      const input = i % 4 === 0 ? z : mutate(z, r);
      const mine = core(input);
      const theirs = await pdfjs(input);
      const at = `case ${i}, seed ${SEED}: ${Buffer.from(input).toString('hex').slice(0, 80)}`;
      if (mine === 'header') {
        // pdf.js reads nothing there.
        expect(theirs.bytes.length, at).toBe(0);
        tally.header++;
      } else if (mine === 'refused') {
        tally.refused++;
      } else {
        // Never more, never other bytes, and never when pdf.js stopped early.
        expect(theirs.stopped, at).toBe(false);
        expect(Buffer.from(mine).equals(Buffer.from(theirs.bytes)), at).toBe(true);
        tally.same++;
      }
      if (theirs.stopped) expect(mine, at).not.toBeInstanceOf(Uint8Array);
      if (i % 4 === 0) {
        // Valid zlib data is always read, and as zlib reads it.
        expect(mine, at).toBeInstanceOf(Uint8Array);
        tally.valid++;
      }
    }
    // The run covers every outcome.
    expect(tally.same).toBeGreaterThan(100);
    expect(tally.refused).toBeGreaterThan(50);
  }, 120_000);
});

/** Bits, least significant first, as deflate writes them. */
class Bits {
  bytes: number[] = [];
  private cur = 0;
  private n = 0;
  put(value: number, count: number) {
    for (let i = 0; i < count; i++) {
      this.cur |= ((value >> i) & 1) << this.n;
      if (++this.n === 8) this.flush();
    }
  }
  /** A Huffman code, most significant bit first. */
  code(value: number, count: number) {
    for (let i = count - 1; i >= 0; i--) this.put((value >> i) & 1, 1);
  }
  flush() {
    if (this.n > 0) this.bytes.push(this.cur);
    this.cur = 0;
    this.n = 0;
  }
}

describe('cases the random run may miss', () => {
  const text = latin('BT /F1 24 Tf 72 700 Td (Visible line) Tj ET\n');

  it('a stored block with a wrong NLEN: pdf.js stops, core refuses', async () => {
    const head = deflateRawSync(text, { finishFlush: constants.Z_SYNC_FLUSH });
    const z = new Uint8Array([0x78, 0x9c, ...head, 0x01, 5, 0, 0, 0, ...latin('HELLO')]);
    expect((await pdfjs(z)).stopped).toBe(true);
    expect(core(z)).toBe('refused');
  });

  it('a distance before the start: pdf.js reads bytes nobody wrote, core refuses', async () => {
    // A fixed-Huffman final block: one match of length 3 at distance 1, then end of block.
    const b = new Bits();
    b.put(1, 1);
    b.put(1, 2);
    b.code(0b0000001, 7); // length code 257: 3
    b.code(0, 5); // distance code 0: 1
    b.code(0, 7); // end of block
    b.flush();
    const z = new Uint8Array([0x78, 0x9c, ...b.bytes]);
    expect(() => pdfjsInflate(z, 100)).toThrow(FlateFormatError);
    const theirs = await pdfjs(z);
    expect(theirs.stopped).toBe(false); // no error in pdf.js: three bytes from before the start
    expect(theirs.bytes).toHaveLength(3);
  });

  it('a stored block after a Huffman block whose length pdf.js reads elsewhere: core refuses', async () => {
    // A dynamic block whose end-of-block code is 1 bit and whose longest code is 15 bits:
    // after it, pdf.js holds whole input bytes in its bit buffer and drops them before
    // reading the stored block's length, which zlib reads from those bytes. (The literal code
    // here is incomplete, which zlib refuses; the bit buffer is what matters.)
    const b = new Bits();
    b.put(0, 1); // not final
    b.put(2, 2); // dynamic
    b.put(0, 5); // 257 literal/length codes
    b.put(0, 5); // 1 distance code
    b.put(15, 4); // 19 code-length codes
    // Code-length code lengths, in codeLenCodeMap order (16 17 18 0 8 7 9 6 10 5 11 4 12 3 13 2
    // 14 1 15): lengths 1, 15 and 0 get codes.
    const cl = new Map([
      [0, 2],
      [1, 2],
      [15, 2],
      [18, 2],
    ]);
    for (const sym of [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15]) {
      b.put(cl.get(sym) ?? 0, 3);
    }
    // Canonical codes for lengths 2: 0 -> 00, 1 -> 01, 15 -> 10, 18 -> 11.
    const put = (sym: number) =>
      b.code(({ 0: 0, 1: 1, 15: 2, 18: 3 } as Record<number, number>)[sym]!, 2);
    // Literal 'A' (65) length 15, literals 0..64 none, 66..255 none, 256 length 1.
    put(18);
    b.put(65 - 11, 7); // 65 zeros
    put(15); // 'A'
    put(18);
    b.put(127, 7); // 138 zeros
    put(18);
    b.put(52 - 11, 7); // 52 zeros: up to 255
    put(1); // 256
    put(0); // the one distance code: unused
    // Data: 'A' (15-bit code), end of block (1-bit code 0).
    b.code(0b100000000000000, 15);
    b.code(0, 1);
    // A final stored block.
    b.put(1, 1);
    b.put(0, 2);
    b.flush();
    const stored = [5, 0, 0xfa, 0xff, ...latin('HELLO')];
    const z = new Uint8Array([0x78, 0x9c, ...b.bytes, ...stored]);
    expect(() => pdfjsInflate(z, 100)).toThrow('stored block length read two ways');
  });

  it('a valid header with a missing or wrong checksum reads as pdf.js reads it', async () => {
    const z = new Uint8Array(deflateSync(text));
    for (const input of [z.subarray(0, z.length - 4), z.subarray(0, z.length - 1)]) {
      const mine = core(input);
      expect(mine).toBeInstanceOf(Uint8Array);
      expect(Buffer.from(mine as Uint8Array).equals(Buffer.from((await pdfjs(input)).bytes))).toBe(
        true,
      );
    }
  });

  it('gives the same bytes in pieces, however far back they copy from', () => {
    const r = rng(SEED);
    // Noise (stored blocks), text, and a repeat from as far back as deflate reaches.
    const parts: Buffer[] = [];
    for (let i = 0; i < 60; i++) {
      const noise = Buffer.from(Uint8Array.from({ length: 32_500 }, () => Math.floor(r() * 256)));
      parts.push(
        noise,
        noise,
        Buffer.from(sample(r)),
        Buffer.alloc(Math.floor(r() * 99_000), 'ab'),
      );
    }
    const all = Buffer.concat(parts);
    for (const level of [0, 1, 9]) {
      const z = new Uint8Array(deflateSync(all, { level }));
      const pieces: Buffer[] = [];
      let largest = 0;
      const rest = pdfjsInflate(z, Infinity, (p) => {
        largest = Math.max(largest, p.length);
        pieces.push(Buffer.from(p));
      });
      expect(rest).toHaveLength(0);
      expect(pieces.length).toBeGreaterThan(3);
      expect(largest).toBeLessThanOrEqual(2 << 20);
      expect(Buffer.concat(pieces).equals(all)).toBe(true);
      expect(() => pdfjsInflate(z, all.length - 1, () => {})).toThrow(FlateCapError);
      expect(() => pdfjsInflate(z.subarray(0, z.length >> 1), Infinity, () => {})).toThrow(
        FlateFormatError,
      );
    }
  });

  it('caps output', () => {
    const z = new Uint8Array(deflateSync(new Uint8Array(1 << 20)));
    expect(() => pdfjsInflate(z, 1000)).toThrow(FlateCapError);
    expect(pdfjsInflate(z, 1 << 20)).toHaveLength(1 << 20);
  });
});
