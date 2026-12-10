// Find text across the PDF, list where it is, and remove every removable match in one step.
// The search reads the pages with pdf.js; core then says, for the pages that matched, which runs
// hold the words and whether they can be removed. A match removes the whole piece of text it is
// in, so the list shows that text in full before anything is removed. Nothing is removed until
// the user asks.
import { toOpError, type OpError, type PageTextInfo, type TextRun } from '@pdf-tools/core';
import { useRef, useState, type FormEvent } from 'react';
import {
  findText,
  labelRuns,
  matchedRuns,
  owners,
  removalSet,
  SEARCH_PAGES,
} from '../../lib/existingText.ts';
import { REASONS } from './model.ts';

export interface Match {
  page: number;
  info: PageTextInfo;
  run: TextRun;
  label: string;
}

type Status =
  | { kind: 'idle' }
  | { kind: 'running'; done: number; total: number }
  | {
      kind: 'done';
      query: string;
      matches: Match[];
      /** Pages (0-based) where words were found outside any text Paperhold can remove. */
      outside: number[];
      truncated: boolean;
    }
  | { kind: 'error'; error: OpError };

/** Why a match can't be removed now, or null when it can. */
export function matchProblem(m: Match, removed: Set<number> | undefined): string | null {
  if (removed?.has(m.run.id)) return 'already being removed';
  if (m.run.editable !== true) return `can’t be removed: ${REASONS[m.run.editable]}`;
  const blocked = removalSet(m.info.runs, m.run).blocked;
  if (blocked && blocked.editable !== true) {
    return `can’t be removed: it goes with text that can’t be, because ${REASONS[blocked.editable]}`;
  }
  return null;
}

export function FindPanel({
  bytes,
  loadText,
  removed,
  onShow,
  onRemove,
}: {
  bytes: Promise<ArrayBuffer> | null;
  loadText: (pages: number[]) => Promise<Map<number, PageTextInfo>>;
  /** Run ids already marked for removal, by page. */
  removed: Map<number, Set<number>>;
  onShow: (m: Match) => void;
  /** Remove these matches (all removable); returns how many pieces were marked. */
  onRemove: (matches: Match[]) => void;
}) {
  const [query, setQuery] = useState('');
  const [status, setStatus] = useState<Status>({ kind: 'idle' });
  const ctl = useRef<AbortController | null>(null);

  const search = async (e: FormEvent) => {
    e.preventDefault();
    const q = query.trim();
    if (!q || !bytes) return;
    ctl.current?.abort();
    const c = new AbortController();
    ctl.current = c;
    setStatus({ kind: 'running', done: 0, total: 0 });
    try {
      const found = await findText((await bytes).slice(0), q, {
        signal: c.signal,
        onProgress: (done, total) => {
          if (!c.signal.aborted) setStatus({ kind: 'running', done, total });
        },
      });
      const infos = await loadText(found.pages.map((p) => p.page));
      if (c.signal.aborted) return;
      const matches: Match[] = [];
      const outside: number[] = [];
      for (const pm of found.pages) {
        const info = infos.get(pm.page);
        // A page whose text couldn't be read: the words are there, but nothing can be removed.
        if (!info) {
          outside.push(pm.page);
          continue;
        }
        const labels = new Map(labelRuns(info.runs, pm.seen).map((l) => [l.run.id, l.label]));
        const own = owners(info.runs, pm.seen);
        // Words pdf.js reads that are in no run core reported (text inside embedded graphics):
        // they are in the file and can't be removed, so they must not go unmentioned.
        if (pm.hits.some((i) => own[i]! < 0 || !labels.has(info.runs[own[i]!]!.id))) {
          outside.push(pm.page);
        }
        for (const run of matchedRuns(info.runs, pm)) {
          const label = labels.get(run.id);
          if (label) matches.push({ page: pm.page, info, run, label });
        }
      }
      setStatus({ kind: 'done', query: q, matches, outside, truncated: found.truncated });
    } catch (err) {
      const error = toOpError(err);
      if (!c.signal.aborted) {
        setStatus(error.code === 'cancelled' ? { kind: 'idle' } : { kind: 'error', error });
      }
    }
  };

  const matches = status.kind === 'done' ? status.matches : [];
  const outside = status.kind === 'done' ? status.outside : [];
  const ok = matches.filter((m) => matchProblem(m, removed.get(m.page)) === null);
  const pages = new Set(matches.map((m) => m.page)).size;

  return (
    <div className="edit-panel edit-find">
      <h3 id="edit-find">Find in this PDF</h3>
      <form className="cluster edit-find-form" role="search" onSubmit={(e) => void search(e)}>
        <label className="field">
          <span>Words to find</span>
          <input
            type="search"
            value={query}
            maxLength={200}
            onChange={(e) => setQuery(e.target.value)}
          />
        </label>
        <button type="submit" className="button" disabled={status.kind === 'running'}>
          Find
        </button>
        {status.kind === 'running' && (
          <button
            type="button"
            className="button button-quiet"
            onClick={() => {
              ctl.current?.abort();
              setStatus({ kind: 'idle' });
            }}
          >
            Cancel
          </button>
        )}
      </form>
      <p className="hint" role="status">
        {status.kind === 'running'
          ? status.total > 0
            ? `Searching page ${status.done} of ${status.total}…`
            : 'Searching…'
          : status.kind === 'error'
            ? `The search could not finish: ${status.error.message}`
            : status.kind === 'done'
              ? matches.length === 0 && outside.length === 0
                ? `“${status.query}” was not found in the text of this PDF.`
                : matches.length === 0
                  ? `“${status.query}” is in this PDF, but not in text Paperhold can remove.`
                  : `Found in ${matches.length} ${matches.length === 1 ? 'piece' : 'pieces'} of text on ${pages} ${pages === 1 ? 'page' : 'pages'}.`
              : ''}
      </p>
      {outside.length > 0 && (
        <p className="hint">
          Found on {outside.length === 1 ? 'page' : 'pages'} {outside.map((p) => p + 1).join(', ')}{' '}
          where it can’t be removed: inside embedded graphics, or on a page whose text couldn’t be
          read. It stays in the saved file.
        </p>
      )}
      {status.kind === 'done' && status.truncated && (
        <p className="hint">Only the first {SEARCH_PAGES} pages were searched.</p>
      )}
      {matches.length > 0 && (
        <>
          <ul className="edit-items edit-find-list" aria-labelledby="edit-find">
            {matches.map((m) => {
              const problem = matchProblem(m, removed.get(m.page));
              return (
                <li key={`${m.page}-${m.run.id}`}>
                  <button type="button" className="edit-item-name" onClick={() => onShow(m)}>
                    “{m.label}”, page {m.page + 1}
                    {m.run.hidden && ', hidden text layer'}
                    {problem && <span className="visually-hidden">, {problem}</span>}
                  </button>
                  {problem && (
                    <span className="hint" aria-hidden="true">
                      {problem === 'already being removed' ? 'Removing' : 'Can’t remove'}
                    </span>
                  )}
                </li>
              );
            })}
          </ul>
          <p className="hint">
            Removing a match takes out the whole piece of text it is in, as listed.
          </p>
          <button
            type="button"
            className="button"
            disabled={ok.length === 0}
            onClick={() => onRemove(ok)}
          >
            {ok.length === 0 ? 'Nothing left to remove' : `Remove all ${ok.length}`}
          </button>
        </>
      )}
    </div>
  );
}
