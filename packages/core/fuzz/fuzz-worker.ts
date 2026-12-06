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

/**
 * 'remove': before the edit, inspect the file and add a removeText item for a random choice of
 * the page's removable runs (whole groups). 'stale': the same with a wrong page hash, which
 * must fail with invalid_input.
 */
export type Auto = 'remove' | 'stale';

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
  const out = await runOp('inspectText', { file: args.file }, ctx);
  const pages = (out.data as InspectTextResult).pages;
  const page = pages.find((p) => p.runs.some((r) => r.editable === true));
  if (!page) return null;
  const hash = auto === 'stale' ? (page.hash[0] === '0' ? '1' : '0').repeat(64) : page.hash;
  const runs = choose(page.runs, pick);
  return { ...args, edits: [{ kind: 'removeText', page: page.index, hash, runs }] };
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
