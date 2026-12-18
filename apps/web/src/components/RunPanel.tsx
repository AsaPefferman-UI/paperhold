import { formatBytes, type ErrorCode } from '@pdf-tools/core';
import type { ReactNode } from 'react';
import type { OperationState } from '../lib/useOperation.ts';
import { Feedback } from './Feedback.tsx';
import { Icon } from './Icon.tsx';
import { OpenIn } from './OpenIn.tsx';
import './RunPanel.css';

interface Props {
  state: OperationState;
  /** Verb in progress, e.g. "Merging". */
  busyLabel: string;
  onCancel: () => void;
  onReset: () => void;
  /** Label of the button that clears the result (default “Start over”). */
  resetLabel?: string;
  /** More actions shown with the result. */
  doneActions?: ReactNode;
  /**
   * What the checks of the result found, shown straight after the stamp and before the
   * downloads, so nobody downloads without passing them.
   */
  results?: ReactNode;
  /** What to do next after an error, when the tool knows better than the default for its code. */
  errorHelp?: ReactNode;
  /** The primary action, shown when idle or after an error. */
  children: ReactNode;
}

/** A way forward for each kind of failure (PRODUCT.md: every failure gets one). */
const NEXT_STEP: Partial<Record<ErrorCode, string>> = {
  damaged: 'Try another copy of the file, or open it in a PDF reader and save it again first.',
  timeout: 'Try again with fewer pages: Split PDF can cut it into parts.',
  too_many_pages: 'Split PDF can cut it into smaller parts first.',
  internal: 'Try again. If it happens again, report it below.',
};

/** The step after options: run, watch progress, cancel, then download or recover. */
export function RunPanel({
  state,
  busyLabel,
  onCancel,
  onReset,
  resetLabel = 'Start over',
  doneActions,
  results,
  errorHelp,
  children,
}: Props) {
  // One live region, always rendered, whose text changes: a region that mounts with its text
  // already in it is often not read out. The panels below have no live role of their own, so
  // the results' alert (the copies warning in Edit PDF) is never inside another live region.
  const live =
    state.status === 'running'
      ? `${busyLabel}…`
      : state.status === 'done'
        ? 'Done. Nothing was uploaded. The download is ready below.'
        : '';
  let panel: ReactNode;
  if (state.status === 'running') {
    const pct = state.progress === null ? null : Math.round(state.progress * 100);
    panel = (
      <div className="run stack">
        <div className="run-line">
          <span>
            {busyLabel}
            {pct === null ? '…' : ` ${pct}%`}
          </span>
          <button type="button" className="button button-quiet" onClick={onCancel}>
            Cancel
          </button>
        </div>
        <progress
          className="progress"
          max={1}
          {...(state.progress === null ? {} : { value: state.progress })}
        >
          {pct === null ? '' : `${pct}%`}
        </progress>
      </div>
    );
  } else if (state.status === 'done') {
    panel = (
      <div className="run run-done stack">
        <p className="stamp stamp-done">
          <Icon name="check" /> Done on this device. Nothing was uploaded.
        </p>
        {results}
        <ul className="downloads stack">
          {state.files.map((f) => (
            <li key={f.url} className="cluster">
              <a className="button button-primary" href={f.url} download={f.name}>
                <Icon name="download" /> Download {f.name}
              </a>
              <span className="sheet-meta">{formatBytes(f.size)}</span>
            </li>
          ))}
        </ul>
        <div className="cluster">
          <button type="button" className="button button-quiet" onClick={onReset}>
            {resetLabel}
          </button>
          {doneActions}
        </div>
        <OpenIn files={state.files} />
        <Feedback />
      </div>
    );
  } else {
    panel = (
      <div className="run stack">
        {state.status === 'error' && (
          <p className="stamp stamp-error" role="alert">
            <Icon name="alert" />
            <span>
              {state.error.message} {errorHelp ?? NEXT_STEP[state.error.code]}
            </span>
          </p>
        )}
        {children}
        {state.status === 'error' && <Feedback error={state.error.code} />}
      </div>
    );
  }
  return (
    <>
      <p className="visually-hidden" role="status">
        {live}
      </p>
      {panel}
    </>
  );
}
