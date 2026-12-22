import type { CompressPreset } from '@pdf-tools/core';
import { useState } from 'react';
import { urlParam } from '../../lib/params.ts';
import type { ToolMeta } from '../../tools.ts';

const PRESETS: { value: CompressPreset; label: string; hint: string }[] = [
  { value: 'high', label: 'High quality', hint: 'Light compression, images stay sharp' },
  { value: 'balanced', label: 'Balanced', hint: 'Good for email and sharing' },
  { value: 'smallest', label: 'Smallest file', hint: 'Strong compression, images get softer' },
];

/** Compress's settings, shared by its page and the workspace panel. */
export function useCompressOptions(tool: ToolMeta, onChange?: () => void) {
  const [preset, setPreset] = useState<CompressPreset>(
    () => (urlParam(tool, 'level') as CompressPreset | undefined) ?? 'balanced',
  );
  const fields = (
    <fieldset className="choices stack">
      <legend className="visually-hidden">Compression level</legend>
      {PRESETS.map((p) => (
        <label key={p.value} className="choice">
          <input
            type="radio"
            name="preset"
            value={p.value}
            checked={preset === p.value}
            onChange={() => {
              setPreset(p.value);
              onChange?.();
            }}
          />
          <span>
            <span className="choice-label">{p.label}</span>
            <span className="choice-hint">{p.hint}</span>
          </span>
        </label>
      ))}
    </fieldset>
  );
  const label = PRESETS.find((p) => p.value === preset)!.label.toLowerCase();
  return { fields, ready: true, args: { preset }, summary: `Compressed, ${label}` };
}
