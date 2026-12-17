// Settings for a piece of text already on the page: remove it, edit it, or why it can't be.
import type { TextRun } from '@pdf-tools/core';
import { SEARCH_PAGES, type LabeledRun } from '../../lib/existingText.ts';
import { REASONS, type RemovalItem } from './model.ts';

export function RunSettings({
  choice,
  removal,
  blocked,
  onRemove,
  onKeep,
  onLine,
}: {
  choice: LabeledRun;
  removal: RemovalItem | undefined;
  /** A run that would have to go with this one but can't be removed. */
  blocked: TextRun | undefined;
  onRemove: (replace: boolean) => void;
  onKeep: (item: RemovalItem) => void;
  /** Pick the rest of the line too. */
  onLine: () => void;
}) {
  const { run } = choice;
  const line = (
    <button type="button" className="button button-quiet" onClick={onLine}>
      Whole line
    </button>
  );
  if (removal) {
    return (
      <div className="edit-fields">
        <p className="hint">This text will be taken out of the page when you save.</p>
        <div className="cluster edit-actions">
          <button type="button" className="button button-quiet" onClick={() => onKeep(removal)}>
            Keep this text
          </button>
        </div>
      </div>
    );
  }
  if (run.editable !== true) {
    return (
      <div className="edit-fields">
        <p className="hint">This text can’t be removed: {REASONS[run.editable]}</p>
        <div className="cluster edit-actions">{line}</div>
      </div>
    );
  }
  if (blocked && blocked.editable !== true) {
    return (
      <div className="edit-fields">
        <p className="hint">
          This text can’t be removed: it is drawn more than once, or shares replacement text, with
          other text that can’t be removed, because {REASONS[blocked.editable]}
        </p>
        <div className="cluster edit-actions">{line}</div>
      </div>
    );
  }
  // A replacement is drawn level, so offer it for level text only.
  const level = run.replaceable && Math.abs(run.angle) < 0.5;
  return (
    <div className="edit-fields">
      {run.hidden && (
        <p className="hint">
          This is a hidden text layer (often added by OCR so a scan can be searched). Removing it
          stops the words being found or copied; the picture of the words stays on the page.
        </p>
      )}
      {run.group !== null && (
        <p className="hint">
          This text shares replacement text with other text nearby, so they are removed together.
        </p>
      )}
      <div className="cluster edit-actions">
        <button type="button" className="button" onClick={() => onRemove(false)}>
          Remove
        </button>
        {level && (
          <button type="button" className="button" onClick={() => onRemove(true)}>
            Edit text
          </button>
        )}
        {line}
      </div>
      {level && (
        <p className="hint">
          {typeof run.inPlace === 'object'
            ? 'Edit text changes the words in this line’s own font, kept in the file, when it has every character you type; otherwise in the closest standard font.'
            : 'Edit text removes this text and adds your words in its place, in the closest standard font.'}
        </p>
      )}
    </div>
  );
}

/** What removing existing text does not reach: shown whenever “Existing text” is chosen. */
export function RemovalCaveat() {
  return (
    <p className="hint edit-caveat">
      Removing takes text out of this page only. Copies of the same words elsewhere in the file, and
      words in pictures, embedded graphics, form fields, comments, bookmarks, attachments, the
      document’s properties or hidden application data, stay; the file’s fonts may still hold the
      letter shapes. After saving, the text of the first {SEARCH_PAGES.toLocaleString('en')} pages
      is searched for other copies. It is not certified redaction.
    </p>
  );
}

/** Why a picked run can't be removed now, or null when it can. */
export type RunProblem = 'removed' | 'locked' | null;

/** Settings for several pieces of existing text picked together. */
export function RunsSettings({
  choices,
  problem,
  onRemove,
  onLine,
  onClear,
}: {
  choices: LabeledRun[];
  problem: (run: TextRun) => RunProblem;
  onRemove: (replace: boolean) => void;
  onLine: () => void;
  onClear: () => void;
}) {
  const ok = choices.filter((c) => problem(c.run) === null);
  const locked = choices.filter((c) => problem(c.run) === 'locked');
  const removed = choices.length - ok.length - locked.length;
  // One replacement is drawn level, so offer it when every piece is level.
  const level = ok.length > 0 && ok.every((c) => c.run.replaceable && Math.abs(c.run.angle) < 0.5);
  const reason = locked[0]?.run.editable;
  return (
    <div className="edit-fields">
      <p className="hint">
        {ok.length === choices.length
          ? `All ${choices.length} can be removed.`
          : `${ok.length} of ${choices.length} can be removed.`}
        {locked.length > 0 &&
          ` ${locked.length === 1 ? 'One can’t' : `${locked.length} can’t`}` +
            (reason && reason !== true
              ? `, because ${REASONS[reason]}`
              : ', because it is drawn with, or shares replacement text with, text that can’t be removed.')}
        {removed > 0 && ` ${removed === 1 ? 'One is' : `${removed} are`} already being removed.`}
      </p>
      <div className="cluster edit-actions">
        <button
          type="button"
          className="button"
          disabled={ok.length === 0}
          onClick={() => onRemove(false)}
        >
          {ok.length === choices.length ? 'Remove all' : `Remove ${ok.length}`}
        </button>
        {level && (
          <button type="button" className="button" onClick={() => onRemove(true)}>
            Replace with one text box
          </button>
        )}
        <button type="button" className="button button-quiet" onClick={onLine}>
          Whole lines
        </button>
        <button type="button" className="button button-quiet" onClick={onClear}>
          Clear
        </button>
      </div>
      {level && (
        <p className="hint">
          Replace removes them and adds one text box in their place with their words joined, in the
          closest standard font.
        </p>
      )}
    </div>
  );
}
