// The removal gate for every file that enters a workspace session (docs/plans/
// single-page-workspace.md, R2): may anything be removed from it at all?
import type { CheckReadersResult } from '@pdf-tools/core';
import { pool } from '../worker/pool.ts';

/** Run `checkReaders` on a copy of `bytes`: true when removal may be tried. */
export async function readersAgree(
  bytes: Uint8Array | ArrayBuffer,
  signal?: AbortSignal,
): Promise<boolean> {
  const copy = (bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes)).slice().buffer;
  const out = await pool().run(
    'checkReaders',
    { file: { name: 'check.pdf', bytes: copy } },
    { transfer: [copy], ...(signal ? { signal } : {}) },
  );
  return (out.data as CheckReadersResult).removable;
}

/** Whether a file that joined the session lets removal stay on; a check that fails says no. */
export const passes = (bytes: Uint8Array | ArrayBuffer, signal?: AbortSignal) =>
  readersAgree(bytes, signal).catch((err: unknown) => {
    if (signal?.aborted) throw err;
    return false;
  });
