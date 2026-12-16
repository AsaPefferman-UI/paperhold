// Runs one fuzz case per message in a worker thread, so the parent can terminate a case that
// hangs (a synchronous loop cannot be interrupted from the same thread).
import { parentPort } from 'node:worker_threads';
import { runOp } from '../src/dispatch.ts';
import { PdfToolsError } from '../src/errors.ts';
import type { EditArgs } from '../src/ops/edit.ts';
import type { InspectTextResult, TextRun } from '../src/ops/inspect-text.ts';
import type { OpContext, OpName } from '../src/protocol.ts';
import { nodeServices } from '../test/services.ts';
import { rng } from './mutate.ts';
import { encodePng } from './png.ts';
import { loadPdf } from '../src/pdf.ts';
import { visualPage } from '../src/stamp.ts';

/**
 * 'remove': before the edit, inspect the file and add a removeText item for a random choice of
 * the page's removable runs (whole groups). 'stale': the same with a wrong page hash, which
 * must fail with invalid_input. 'redact': a redaction box at a random place on the first page
 * (refused with a typed error, or applied and verified). 'picture': the first page turned into
 * a white picture of the right shape, black under a random box. 'rewrite': a line that can take
 * new words in its own font gets random characters that font can show (sometimes squeezed).
 * 'annots': a redaction box over a random annotation of the first page (and around it), so
 * the annotations under it are taken off the page and the op verifies they are gone.
 */
export type Auto = 'remove' | 'stale' | 'redact' | 'picture' | 'rewrite' | 'annots';

export type CaseResult =
  | { outcome: 'ok' }
  | { outcome: 'typed'; code: string; message?: string }
  | { outcome: 'untyped'; error: string };

const ctx: OpContext = { progress: () => {}, services: nodeServices };
// Parsers warn loudly on broken input; keep the fuzz log readable.
// eslint-disable-next-line no-console -- silencing third-party parser warnings in this thread
console.log = () => {};
console.warn = () => {};

/** Seeded choice of removable runs, keeping /ActualText groups whole. */
function choose(runs: TextRun[], pick: number): number[] {
  const editable = runs.filter((r) => r.editable === true);
  const random = rng(Math.floor(pick * 2 ** 31));
  const chosen = editable.filter((_, i) => i === 0 || random() < 0.5);
  const groups = new Set(chosen.flatMap((r) => (r.group === null ? [] : [r.group])));
  return editable
    .filter((r) => chosen.includes(r) || (r.group !== null && groups.has(r.group)))
    .map((r) => r.id);
}

async function prepare(args: EditArgs, auto: Auto, pick: number): Promise<EditArgs | null> {
  const out = await runOp('inspectText', { file: args.file, pages: [0] }, ctx);
  const pages = (out.data as InspectTextResult).pages;
  if (auto === 'annots') {
    const first = pages[0];
    if (!first || first.annotations.length === 0) return null;
    const random = rng(Math.floor(pick * 2 ** 31));
    const a = first.annotations[Math.floor(random() * first.annotations.length)]!;
    const grow = () => random() * 0.05;
    const x = Math.max(0, a.x - grow());
    const y = Math.max(0, a.y - grow());
    const width = Math.min(1 - x, a.x + a.width + grow() - x);
    const height = Math.min(1 - y, a.y + a.height + grow() - y);
    if (!(width > 0 && height > 0)) return null;
    return {
      ...args,
      edits: [{ kind: 'redact', page: 0, hash: first.hash, x, y, width, height }],
    };
  }
  if (auto === 'redact' || auto === 'picture') {
    const first = pages[0];
    if (!first) return null;
    const random = rng(Math.floor(pick * 2 ** 31));
    const w = 0.05 + random() * 0.4;
    const h = 0.02 + random() * 0.2;
    const box = { x: random() * (1 - w), y: random() * (1 - h), width: w, height: h };
    if (auto === 'redact') {
      return { ...args, edits: [{ kind: 'redact', page: 0, hash: first.hash, ...box }] };
    }
    // The harness's own read of the page size must not count as the op's failure: a mutated
    // page may have no usable MediaBox (pdf-lib then throws a plain Error). Use a stand-in size;
    // the op still gets the case, and must refuse it with a typed error.
    let W = 612;
    let H = 792;
    try {
      ({ width: W, height: H } = visualPage((await loadPdf(args.file.bytes.slice(0))).getPage(0)));
    } catch {
      // keep the stand-in size
    }
    const pw = Math.max(1, Math.round((W / 72) * 100));
    const ph = Math.max(1, Math.round((H / 72) * 100));
    if (pw * ph > 36_000_000) return null;
    const rgb = new Uint8Array(pw * ph * 3).fill(255);
    for (let y = Math.floor(box.y * ph); y < Math.ceil((box.y + h) * ph); y++) {
      for (let x = Math.floor(box.x * pw); x < Math.ceil((box.x + w) * pw); x++) {
        rgb.fill(0, (y * pw + x) * 3, (y * pw + x) * 3 + 3);
      }
    }
    const png = encodePng(pw, ph, rgb);
    return {
      ...args,
      images: [png.buffer as ArrayBuffer],
      edits: [{ kind: 'redactPage', page: 0, hash: first.hash, image: 0, boxes: [box] }],
    };
  }
  {
    const all = await runOp('inspectText', { file: args.file }, ctx);
    pages.splice(0, pages.length, ...(all.data as InspectTextResult).pages);
  }
  if (auto === 'rewrite') {
    const random = rng(Math.floor(pick * 2 ** 31));
    const target = pages.find((p) => p.runs.some((r) => typeof r.inPlace === 'object'));
    if (!target) return null;
    const lines = target.runs.filter((r) => typeof r.inPlace === 'object');
    const run = lines[Math.floor(random() * lines.length)]!;
    const key = (run.inPlace as { font: string }).font;
    const chars = [...(target.fonts.find((f) => f.key === key)?.chars ?? '')];
    if (chars.length === 0) return null;
    const text = Array.from(
      { length: 1 + Math.floor(random() * 24) },
      () => chars[Math.floor(random() * chars.length)]!,
    ).join('');
    const squeeze = random() < 0.3 ? 90 + Math.floor(random() * 11) : undefined;
    return {
      ...args,
      edits: [
        {
          kind: 'rewriteText',
          page: target.index,
          hash: target.hash,
          run: run.id,
          text,
          ...(squeeze !== undefined ? { squeeze } : {}),
        },
      ],
    };
  }
  const page = pages.find((p) => p.runs.some((r) => r.editable === true));
  if (!page) return null;
  const hash = auto === 'stale' ? (page.hash[0] === '0' ? '1' : '0').repeat(64) : page.hash;
  const runs = choose(page.runs, pick);
  return { ...args, edits: [{ kind: 'removeText', page: page.index, hash, runs }] };
}

/**
 * The page list the editor sends with an edit (required for removals), taken from pdf-lib:
 * fuzzing is about robustness, not reader agreement, which the tests cover.
 */
async function withPages(args: EditArgs): Promise<EditArgs> {
  if (args.pages !== undefined || !args.file?.bytes) return args;
  try {
    // Through core's loader: its preflight refuses inputs pdf-lib would spin on.
    const doc = await loadPdf(new Uint8Array(args.file.bytes).slice());
    const refs = doc
      .getPages()
      .map((p, i) => [i, p.ref.objectNumber, p.ref.generationNumber] as [number, number, number]);
    return { ...args, pages: { count: refs.length, refs } };
  } catch {
    return args;
  }
}

parentPort!.on('message', async (msg: { op: OpName; args: never; auto?: Auto; pick: number }) => {
  const { op, auto, pick } = msg;
  let args: never = msg.args;
  let result: CaseResult;
  try {
    if (auto) {
      const ready = await prepare(args as EditArgs, auto, pick);
      if (!ready) {
        parentPort!.postMessage({ outcome: 'ok' } satisfies CaseResult);
        return;
      }
      args = ready as never;
    }
    if (op === 'edit') args = (await withPages(args as EditArgs)) as never;
    await runOp(op, args, ctx);
    result =
      auto === 'stale'
        ? { outcome: 'untyped', error: 'a removal with a stale page hash was applied' }
        : { outcome: 'ok' };
  } catch (err) {
    result =
      err instanceof PdfToolsError
        ? { outcome: 'typed', code: err.code, message: err.message.slice(0, 200) }
        : {
            outcome: 'untyped',
            error: err instanceof Error ? `${err.name}: ${err.message}`.slice(0, 300) : String(err),
          };
  }
  parentPort!.postMessage(result);
});
