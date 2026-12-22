import { formatBytes } from '@pdf-tools/core';
import { useEffect, useMemo, useState } from 'react';
import { pickFiles, type PickedFile } from '../lib/files.ts';
import { takeHandoff } from '../lib/handoff.ts';
import { FileDrop } from './FileDrop.tsx';
import { Icon } from './Icon.tsx';
import './FileList.css';

interface Props {
  accept: string;
  isAccepted: (f: File) => boolean;
  label: string;
  hint: string;
  file: PickedFile | null;
  onChange: (file: PickedFile | null) => void;
}

/** An object URL for a file while it is shown, or null. */
function useFileUrl(file: File | null): string | null {
  const url = useMemo(() => (file ? URL.createObjectURL(file) : null), [file]);
  useEffect(() => () => void (url && URL.revokeObjectURL(url)), [url]);
  return url;
}

/** Pick exactly one file; once picked, show it as a tabbed sheet with a way to replace it. */
export function SingleFile({ accept, isAccepted, label, hint, file, onChange }: Props) {
  const [refused, setRefused] = useState<string[]>([]);
  // A result handed over is only in memory, and the page that made it is gone: it stays
  // downloadable here until another file takes its place, even if this tool can't use it.
  const [handed, setHanded] = useState<File | null>(null);
  const keep = handed && (!file || file.file === handed) ? handed : null;
  const keepUrl = useFileUrl(keep);
  const add = (list: File[]) => {
    const result = pickFiles(list.slice(0, 1), isAccepted);
    setRefused(result.refused);
    if (result.picked[0]) onChange(result.picked[0]);
  };
  // A result another tool handed over ("Open in another tool"), opened as if chosen here.
  // Taken only by a mount that is still there, so a remount (StrictMode) doesn't lose it.
  useEffect(() => {
    let live = true;
    queueMicrotask(() => {
      if (!live) return;
      const result = takeHandoff();
      if (!result) return;
      setHanded(result);
      add([result]);
    });
    return () => {
      live = false;
    };
    // Once, when the page opens.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  return (
    <>
      {file ? (
        <div className="sheet-row single-file">
          <span className="tab" data-tone="2" aria-hidden="true">
            1
          </span>
          <span className="sheet-name">{file.file.name}</span>
          <span className="sheet-meta">
            {formatBytes(file.file.size)}
            {file.size === 'warn' && <span className="note">Large file, may be slow</span>}
          </span>
          <span className="row-actions">
            <button
              type="button"
              className="icon-button"
              aria-label={`Remove ${file.file.name}`}
              onClick={() => onChange(null)}
            >
              <Icon name="remove" />
            </button>
          </span>
        </div>
      ) : (
        <FileDrop accept={accept} multiple={false} label={label} hint={hint} onFiles={add} />
      )}
      {keep && keepUrl && (
        <div className="cluster">
          <a className="button button-quiet" href={keepUrl} download={keep.name}>
            <Icon name="download" /> Download {keep.name}
          </a>
          <span className="hint">
            The file from the tool before, without anything done here. Download it if you still need
            it.
          </span>
        </div>
      )}
      {refused.length > 0 && (
        <ul className="refused" role="alert">
          {refused.map((r) => (
            <li key={r}>{r}</li>
          ))}
        </ul>
      )}
    </>
  );
}
