// The text already on the pages, as core reads it, loaded a page (or a few) at a time: only
// pages someone looks at are inspected. Each call is a stateless worker op that reads the file
// again; the file-wide checks (versions that disagree, shared content) run in every call.
import {
  toOpError,
  type InspectTextResult,
  type OpError,
  type PageTextInfo,
} from '@pdf-tools/core';
import { useCallback, useEffect, useRef, useState } from 'react';
import { pool } from '../../worker/pool.ts';

interface Pending {
  file: File | null;
  ctl: AbortController;
  done: Map<number, PageTextInfo>;
  jobs: Map<number, Promise<void>>;
}

const fresh = (file: File | null): Pending => ({
  file,
  ctl: new AbortController(),
  done: new Map(),
  jobs: new Map(),
});

export interface TextPages {
  /** Pages read so far (0-based), for the current file. */
  pages: Map<number, PageTextInfo>;
  error: OpError | undefined;
  /** Read the given pages if not read yet; resolves with those that could be read. */
  load: (pages: number[], onProgress?: (f: number) => void) => Promise<Map<number, PageTextInfo>>;
}

export function useTextPages(file: File | null, bytes: Promise<ArrayBuffer> | null): TextPages {
  const [state, setState] = useState<{
    file: File | null;
    pages: Map<number, PageTextInfo>;
    error?: OpError;
  }>({ file: null, pages: new Map() });
  const pending = useRef<Pending>(fresh(null));

  // A new file (or leaving) stops what was being read for the old one.
  useEffect(
    () => () => {
      pending.current.ctl.abort();
    },
    [file],
  );

  const load = useCallback(
    async (wanted: number[], onProgress?: (f: number) => void) => {
      if (!file || !bytes) return new Map<number, PageTextInfo>();
      if (pending.current.file !== file) {
        pending.current.ctl.abort();
        pending.current = fresh(file);
      }
      const p = pending.current;
      const missing = [...new Set(wanted)].filter((n) => !p.done.has(n) && !p.jobs.has(n));
      if (missing.length > 0) {
        const job = (async () => {
          const buf = (await bytes).slice(0);
          const out = await pool().run(
            'inspectText',
            { file: { name: file.name, bytes: buf }, pages: missing },
            { transfer: [buf], signal: p.ctl.signal, onProgress },
          );
          for (const info of (out.data as InspectTextResult).pages) p.done.set(info.index, info);
          if (pending.current === p) setState({ file, pages: new Map(p.done) });
        })();
        for (const n of missing) p.jobs.set(n, job);
        job
          .catch((err: unknown) => {
            if (pending.current === p && !p.ctl.signal.aborted) {
              setState({ file, pages: new Map(p.done), error: toOpError(err) });
            }
          })
          .finally(() => {
            for (const n of missing) if (p.jobs.get(n) === job) p.jobs.delete(n);
          });
      }
      await Promise.all(wanted.map((n) => p.jobs.get(n)?.catch(() => undefined)));
      return new Map(wanted.flatMap((n) => (p.done.has(n) ? [[n, p.done.get(n)!] as const] : [])));
    },
    [file, bytes],
  );

  const current = state.file === file ? state : null;
  return { pages: current?.pages ?? EMPTY, error: current?.error, load };
}

const EMPTY = new Map<number, PageTextInfo>();
