// Settings for a piece of text already on the page: remove it, replace it, or why it can't be.
import type { TextRun } from '@pdf-tools/core';
import type { LabeledRun } from '../../lib/existingText.ts';
import { REASONS, type RemovalItem } from './model.ts';

export function RunSettings({
  choice,
  removal,
  blocked,
  onRemove,
  onKeep,
}: {
  choice: LabeledRun;
  removal: RemovalItem | undefined;
  /** A run that would have to go with this one but can't be removed. */
  blocked: TextRun | undefined;
  onRemove: (replace: boolean) => void;
  onKeep: (item: RemovalItem) => void;
}) {
  const { run } = choice;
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
    return <p className="hint">This text can’t be removed: {REASONS[run.editable]}</p>;
  }
  if (blocked && blocked.editable !== true) {
    return (
      <p className="hint">
        This text can’t be removed: it is drawn more than once, or shares replacement text, with
        other text that can’t be removed, because {REASONS[blocked.editable]}
      </p>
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
            Replace
          </button>
        )}
      </div>
      {level && (
        <p className="hint">
          Replace removes this text and adds new text in its place, in the closest standard font.
        </p>
      )}
    </div>
  );
}
