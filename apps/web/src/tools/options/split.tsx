import type { SplitMode } from '@pdf-tools/core';
import { useState } from 'react';
import { urlParam } from '../../lib/params.ts';
import type { ToolMeta } from '../../tools.ts';

type Kind = SplitMode['kind'];

const KINDS: { kind: Kind; label: string; hint: string }[] = [
  { kind: 'extract', label: 'Extract pages into one PDF', hint: 'For example 1-3, 7, 10-' },
  {
    kind: 'ranges',
    label: 'Split into one PDF per range',
    hint: 'Each comma-separated range becomes a file',
  },
  { kind: 'every', label: 'Split every N pages', hint: 'Consecutive files of the same length' },
];

/** Split's settings, shared by its page and the workspace panel. */
export function useSplitOptions(tool: ToolMeta, pageCount: number | null) {
  const [kind, setKind] = useState<Kind>(
    () => (urlParam(tool, 'mode') as Kind | undefined) ?? 'extract',
  );
  const [ranges, setRanges] = useState(() => urlParam(tool, 'pages') ?? '');
  const [every, setEvery] = useState(() => Number(urlParam(tool, 'every') ?? 1));

  const fields = (
    <>
      <fieldset className="choices stack">
        <legend className="visually-hidden">Split mode</legend>
        {KINDS.map((k) => (
          <label key={k.kind} className="choice">
            <input
              type="radio"
              name="split-kind"
              value={k.kind}
              checked={kind === k.kind}
              onChange={() => setKind(k.kind)}
            />
            <span>
              <span className="choice-label">{k.label}</span>
              <span className="choice-hint">{k.hint}</span>
            </span>
          </label>
        ))}
      </fieldset>
      {kind === 'every' ? (
        <label className="field">
          <span>Pages per file</span>
          <input
            type="number"
            min={1}
            max={pageCount ?? undefined}
            value={every}
            onChange={(e) => setEvery(Number(e.target.value))}
          />
        </label>
      ) : (
        <label className="field">
          <span>Pages</span>
          <input
            type="text"
            inputMode="numeric"
            placeholder="1-3, 7, 10-"
            value={ranges}
            onChange={(e) => setRanges(e.target.value)}
          />
        </label>
      )}
    </>
  );

  const mode: SplitMode = kind === 'every' ? { kind, every } : { kind, ranges };
  return {
    fields,
    ready: kind === 'every' ? every >= 1 : ranges.trim() !== '',
    mode,
  };
}
