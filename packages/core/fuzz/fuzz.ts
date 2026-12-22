// Mutation fuzzer: feeds mutated corpus files through every op. The only acceptable outcomes
// are a result or a typed PdfToolsError. Anything else fails and its input is saved: an untyped
// error (TypeError, RangeError escaping), or a case that exceeds its time budget. Each case runs
// in a worker thread that is terminated on timeout, the same way the app's pool stops a runaway
// parser.
//
//   pnpm fuzz                                           short deterministic pass (CI)
//   FUZZ_ITERATIONS=3000 FUZZ_SEED=random pnpm fuzz     long pass (nightly)
//   FUZZ_SEED=1234 FUZZ_ONLY=compress pnpm fuzz         reproduce
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Worker } from 'node:worker_threads';
import { readFixture } from '../fixtures/corpus.ts';
import type { OpArgs, OpName } from '../src/protocol.ts';
import {
  annotatedPdf,
  contentPdf,
  contentPdfs,
  generateContent,
  wrongGenerations,
} from './content-corpus.ts';
import type { Auto, CaseResult } from './fuzz-worker.ts';
import { mutate, rng } from './mutate.ts';

const here = dirname(fileURLToPath(import.meta.url));

const ITERATIONS = Number(process.env.FUZZ_ITERATIONS ?? 150);
const SEED =
  process.env.FUZZ_SEED === 'random'
    ? Math.floor(Math.random() * 2 ** 31)
    : Number(process.env.FUZZ_SEED ?? 20241122);
const ONLY = process.env.FUZZ_ONLY?.split(',');
const TIME_BUDGET_MS = Number(process.env.FUZZ_TIMEOUT_MS ?? 20_000);

const PDFS = [
  'simple.pdf',
  'pdf-1.4.pdf',
  'pdf-2.0.pdf',
  'acroform.pdf',
  'annotations.pdf',
  'scanned.pdf',
  'broken-xref.pdf',
  'encrypted.pdf',
].map((name) => ({ name, bytes: readFixture(name) }));
const IMAGES = [
  'photo.jpg',
  'photo-exif-rotated.jpg',
  'graphic.png',
  'gradient.bmp',
  'pixel.gif',
].map((name) => ({ name, bytes: readFixture(name) }));
/** PDFs with uncompressed page content, so mutations hit content-stream tokens. */
const TEXT_PDFS = [...(await contentPdfs()), PDFS[0]!, PDFS[1]!, PDFS[2]!];
/** PDFs with annotations of every kind, uncompressed, for redaction over annotations. */
const ANNOTATED_PDFS = [{ name: 'annotated.pdf', bytes: await annotatedPdf() }, PDFS[4]!, PDFS[3]!];
const SIGNATURE = readFixture('graphic.png');
/** Installed fonts stand-ins (Liberation, SIL OFL, shipped with pdf.js), by file name. */
const FONT_NAMES: Record<string, string> = {
  'LiberationSans-Regular.ttf': 'LiberationSans',
  'LiberationSans-Bold.ttf': 'LiberationSans-Bold',
};
const FONTS = Object.keys(FONT_NAMES).map((name) => ({
  name,
  bytes: new Uint8Array(
    readFileSync(createRequire(import.meta.url).resolve(`pdfjs-dist/standard_fonts/${name}`)),
  ),
}));
const buf = (b: Uint8Array) => b.slice().buffer as ArrayBuffer;

type FileIn = { name: string; bytes: Uint8Array };
type Case = {
  op: OpName;
  /** 'generated': a fresh random content stream each time (see generateContent). */
  input: 'pdf' | 'image' | 'text' | 'generated' | 'font' | 'annotated' | 'generations';
  args: (f: FileIn) => OpArgs[OpName];
  /** Filled in by the worker from an inspectText of the same file (see fuzz-worker.ts). */
  auto?: Auto;
};
const one = (f: FileIn) => ({ name: f.name, bytes: buf(f.bytes) });

const CASES: Case[] = [
  { op: 'merge', input: 'pdf', args: (f) => ({ files: [one(f), one(PDFS[0]!)] }) },
  { op: 'merge', input: 'pdf', args: (f) => ({ files: [one(PDFS[0]!), one(f)], base: 1 }) },
  { op: 'split', input: 'pdf', args: (f) => ({ file: one(f), mode: { kind: 'every', every: 1 } }) },
  {
    op: 'organize',
    input: 'pdf',
    args: (f) => ({ file: one(f), pages: [{ index: 0, rotate: 90 }] }),
  },
  {
    op: 'organize',
    input: 'pdf',
    args: (f) => ({
      file: one(f),
      pages: [
        { index: 1, rotate: 0 },
        { index: 0, rotate: 0 },
        { index: 1, rotate: 180 },
      ],
    }),
  },
  {
    op: 'pageNumbers',
    input: 'pdf',
    args: (f) => ({
      file: one(f),
      position: 'bottom-center',
      format: '{n} of {total}',
      startAt: 1,
      fontSize: 10,
    }),
  },
  {
    op: 'watermark',
    input: 'pdf',
    args: (f) => ({
      file: one(f),
      text: 'DRAFT',
      fontSize: 48,
      opacity: 0.3,
      angle: 45,
      color: 'gray',
    }),
  },
  { op: 'compress', input: 'pdf', args: (f) => ({ file: one(f), preset: 'smallest' }) },
  { op: 'inspectForm', input: 'pdf', args: (f) => ({ file: one(f) }) },
  { op: 'inspectForm', input: 'pdf', args: (f) => ({ file: one(f), places: true }) },
  { op: 'fillForm', input: 'pdf', args: (f) => ({ file: one(f), values: {}, flatten: true }) },
  {
    op: 'sign',
    input: 'pdf',
    args: (f) => ({
      file: one(f),
      image: buf(SIGNATURE),
      placements: [{ page: 0, x: 0.5, y: 0.8, width: 0.3 }],
    }),
  },
  {
    op: 'edit',
    input: 'pdf',
    args: (f) => ({
      file: one(f),
      images: [buf(SIGNATURE)],
      edits: [
        {
          kind: 'text',
          page: 0,
          x: 0.1,
          y: 0.1,
          text: 'fuzz\nline',
          font: 'serif',
          bold: true,
          italic: false,
          size: 12,
          color: '#112233',
        },
        { kind: 'image', page: 0, x: 0.5, y: 0.5, width: 0.2, height: 0.1, image: 0 },
        {
          kind: 'ellipse',
          page: 0,
          x: 0.2,
          y: 0.2,
          width: 0.3,
          height: 0.1,
          stroke: '#ff0000',
          fill: null,
          strokeWidth: 2,
        },
        { kind: 'line', page: 0, x1: 0, y1: 0, x2: 1, y2: 1, stroke: '#000000', strokeWidth: 1 },
        { kind: 'highlight', page: 0, x: 0.1, y: 0.3, width: 0.5, height: 0.05, color: '#ffeb3b' },
        { kind: 'cover', page: 0, x: 0.1, y: 0.6, width: 0.5, height: 0.05, color: '#ffffff' },
        {
          kind: 'tick',
          page: 0,
          x: 0.7,
          y: 0.7,
          width: 0.05,
          height: 0.04,
          color: '#000000',
          strokeWidth: 2,
        },
        {
          kind: 'cross',
          page: 0,
          x: 0.8,
          y: 0.7,
          width: 0.05,
          height: 0.04,
          color: '#000000',
          strokeWidth: 2,
        },
      ],
    }),
  },
  {
    op: 'protect',
    input: 'pdf',
    args: (f) => ({
      file: one(f),
      userPassword: 'fuzz',
      allowPrinting: true,
      allowCopying: false,
      allowEditing: false,
    }),
  },
  { op: 'inspectText', input: 'text', args: (f) => ({ file: one(f) }) },
  // Remove some of the text inspectText offers; the op verifies its own result.
  {
    op: 'edit',
    input: 'text',
    auto: 'remove',
    args: (f) => ({ file: one(f), images: [], edits: [] }),
  },
  // Redaction: a random box, by the text-only way and by turning the page into a picture.
  {
    op: 'edit',
    input: 'text',
    auto: 'redact',
    args: (f) => ({ file: one(f), images: [], edits: [] }),
  },
  {
    op: 'edit',
    input: 'generated',
    auto: 'redact',
    args: (f) => ({ file: one(f), images: [], edits: [] }),
  },
  // Redaction over annotations (ADR 0009, amendment 1): they are taken off and verified gone.
  {
    op: 'edit',
    input: 'annotated',
    auto: 'annots',
    args: (f) => ({ file: one(f), images: [], edits: [] }),
  },
  {
    op: 'edit',
    input: 'pdf',
    auto: 'picture',
    args: (f) => ({ file: one(f), images: [], edits: [] }),
  },
  // Edit text in the line's own font (ADR 0010); the op verifies its own result.
  {
    op: 'edit',
    input: 'text',
    auto: 'rewrite',
    args: (f) => ({ file: one(f), images: [], edits: [] }),
  },
  {
    op: 'edit',
    input: 'generated',
    auto: 'rewrite',
    args: (f) => ({ file: one(f), images: [], edits: [] }),
  },
  // References with the wrong generation, read by object number as pdf.js does (refs.ts).
  { op: 'inspectText', input: 'generations', args: (f) => ({ file: one(f) }) },
  // The removal gate on its own (checkReaders): never a throw other than a typed error.
  { op: 'checkReaders', input: 'generations', args: (f) => ({ file: one(f) }) },
  { op: 'checkReaders', input: 'pdf', args: (f) => ({ file: one(f) }) },
  {
    op: 'edit',
    input: 'generations',
    auto: 'redact',
    args: (f) => ({ file: one(f), images: [], edits: [] }),
  },
  {
    op: 'edit',
    input: 'generations',
    auto: 'remove',
    args: (f) => ({ file: one(f), images: [], edits: [] }),
  },
  // A page hash that does not match must be refused with a typed error, never applied.
  {
    op: 'edit',
    input: 'text',
    auto: 'stale',
    args: (f) => ({ file: one(f), images: [], edits: [] }),
  },
  // Structured content streams: deep marked content, TJ arrays, inline images, q/Q depth.
  { op: 'inspectText', input: 'generated', args: (f) => ({ file: one(f) }) },
  {
    op: 'edit',
    input: 'generated',
    auto: 'remove',
    args: (f) => ({ file: one(f), images: [], edits: [] }),
  },
  // Installed fonts (ADR 0010, route 2) are untrusted parser input too: the sfnt reader, HarfBuzz
  // and the embedding path must refuse damaged fonts with a typed error or a refusal.
  {
    op: 'prepareFont',
    input: 'font',
    args: (f) => ({ font: one(f), postscriptName: FONT_NAMES[f.name] ?? '' }),
  },
  {
    op: 'edit',
    input: 'font',
    args: (f) => ({
      file: { name: 'simple.pdf', bytes: buf(PDFS[0]!.bytes) },
      images: [],
      fonts: [buf(f.bytes)],
      edits: [
        {
          kind: 'text',
          page: 0,
          x: 0.1,
          y: 0.1,
          text: 'Fuzz Ωé 123\nsecond',
          font: 'sans',
          bold: false,
          italic: false,
          size: 12,
          color: '#000000',
          installed: { font: 0, scale: 95 },
        },
      ],
    }),
  },
  { op: 'unlock', input: 'pdf', args: (f) => ({ file: one(f), password: 'correct horse' }) },
  {
    op: 'addTextLayer',
    input: 'pdf',
    args: (f) => ({
      file: one(f),
      pages: [
        {
          index: 0,
          imageWidth: 100,
          imageHeight: 100,
          words: [{ text: 'fuzz', left: 1, top: 1, width: 10, height: 5, confidence: 90 }],
        },
      ],
    }),
  },
  {
    op: 'imagesToPdf',
    input: 'image',
    args: (f) => ({ files: [{ ...one(f), mime: '' }], pageSize: 'a4', margin: 36 }),
  },
];

let worker: Worker | undefined;
const workerUrl = new URL('./fuzz-worker.ts', import.meta.url);

/** Run one case in the worker; terminate and replace the worker if it exceeds the budget. */
function runCase(
  op: OpName,
  args: unknown,
  auto?: Auto,
  pick = 0,
): Promise<CaseResult | { outcome: 'hang' }> {
  worker ??= new Worker(workerUrl);
  const w = worker;
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      w.removeAllListeners();
      void w.terminate();
      worker = undefined;
      resolve({ outcome: 'hang' });
    }, TIME_BUDGET_MS);
    w.once('message', (r: CaseResult) => {
      clearTimeout(timer);
      w.removeAllListeners('error');
      resolve(r);
    });
    w.once('error', (e) => {
      clearTimeout(timer);
      w.removeAllListeners('message');
      worker = undefined;
      resolve({ outcome: 'untyped', error: `worker crashed: ${String(e).slice(0, 200)}` });
    });
    w.postMessage({ op, args, auto, pick });
  });
}

const random = rng(SEED);
const failures: { op: string; file: string; mutations: string[]; error: string; saved: string }[] =
  [];
const outcomes = { ok: 0, typed: 0 };
const codes: Record<string, number> = {};
let runs = 0;
const outDir = join(here, 'crashes');
const started = Date.now();
console.info(`fuzz: seed=${SEED} iterations=${ITERATIONS} ops=${ONLY?.join(',') ?? 'all'}`);

for (let i = 0; i < ITERATIONS; i++) {
  for (const c of CASES) {
    if (ONLY && !ONLY.includes(c.op)) continue;
    let base: FileIn;
    let bytes: Uint8Array;
    let applied: string[];
    if (c.input === 'generations') {
      base = TEXT_PDFS[Math.floor(random() * TEXT_PDFS.length)]!;
      bytes = await wrongGenerations(base.bytes, random);
      applied = ['wrong generations'];
    } else if (c.input === 'generated') {
      // Used as made half the time, so well-formed streams reach removal and verification.
      base = { name: 'generated.pdf', bytes: await contentPdf(generateContent(random)) };
      ({ bytes, applied } =
        random() < 0.5
          ? { bytes: base.bytes, applied: ['generated'] }
          : mutate(base.bytes, random, base.bytes));
    } else {
      const pool =
        c.input === 'pdf'
          ? PDFS
          : c.input === 'text'
            ? TEXT_PDFS
            : c.input === 'font'
              ? FONTS
              : c.input === 'annotated'
                ? ANNOTATED_PDFS
                : IMAGES;
      base = pool[Math.floor(random() * pool.length)]!;
      const other = pool[Math.floor(random() * pool.length)]!.bytes;
      // Annotated files are used as made half the time, so whole threads and forms reach removal.
      ({ bytes, applied } =
        c.input === 'annotated' && random() < 0.5
          ? { bytes: base.bytes, applied: ['as made'] }
          : mutate(base.bytes, random, other));
    }
    runs++;
    const r = await runCase(c.op, c.args({ name: base.name, bytes }), c.auto, random());
    // In removal and rewrite cases an `internal` error means the op's own verification caught a bad
    // result: the refusal is safe, but the removal code has a bug, so it counts as a failure.
    const caught =
      (c.auto === 'remove' ||
        c.auto === 'rewrite' ||
        c.auto === 'annots' ||
        c.input === 'generations') &&
      r.outcome === 'typed' &&
      r.code === 'internal';
    if (r.outcome === 'ok') outcomes.ok++;
    else if (r.outcome === 'typed' && !caught) {
      outcomes.typed++;
      codes[`${c.op}:${r.code}`] = (codes[`${c.op}:${r.code}`] ?? 0) + 1;
    } else {
      mkdirSync(outDir, { recursive: true });
      const saved = join(outDir, `${SEED}-${i}-${c.op}${c.auto ? `-${c.auto}` : ''}-${base.name}`);
      writeFileSync(saved, bytes);
      const error =
        r.outcome === 'hang'
          ? `exceeded ${TIME_BUDGET_MS} ms`
          : r.outcome === 'typed'
            ? `verification refused a removal: ${r.message ?? r.code}`
            : r.error;
      failures.push({ op: c.op, file: base.name, mutations: applied, error, saved });
      console.error(`  FAIL ${c.op} <- ${base.name} [${applied.join(', ')}]: ${error}`);
    }
  }
}
await worker?.terminate();

const secs = ((Date.now() - started) / 1000).toFixed(1);
if (process.env.FUZZ_VERBOSE) console.info(codes);
if (failures.length) {
  console.error(
    `fuzz: ${failures.length} failure(s) in ${runs} runs (${secs}s); inputs saved in ${outDir}`,
  );
  writeFileSync(
    join(outDir, `${SEED}-report.json`),
    JSON.stringify({ seed: SEED, failures }, null, 2),
  );
  process.exitCode = 1;
} else {
  console.info(
    `fuzz: ${runs} runs (${outcomes.ok} succeeded, ${outcomes.typed} typed errors), 0 failures (${secs}s). Reproduce with FUZZ_SEED=${SEED}.`,
  );
}
