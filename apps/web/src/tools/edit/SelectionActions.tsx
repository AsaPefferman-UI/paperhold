// Duplicate the selected items, or repeat them on other pages ("2-5, 8, 10-", as Split takes).
import { EDIT_LIMITS, parsePageRanges, rangeIndices, toOpError } from '@pdf-tools/core';
import { useId, useState } from 'react';

export function SelectionActions({
  count,
  page,
  pageCount,
  total,
  onDuplicate,
  onRepeat,
  onDelete,
}: {
  /** Items selected. */
  count: number;
  /** The current page (0-based); copies are not made on it. */
  page: number;
  pageCount: number;
  /** Items in the edit now, towards EDIT_LIMITS.edits. */
  total: number;
  onDuplicate: () => void;
  onRepeat: (pages: number[]) => void;
  /** Shown when several items are selected. */
  onDelete?: () => void;
}) {
  const [pages, setPages] = useState('');
  const [error, setError] = useState('');
  const id = useId();
  const repeat = () => {
    try {
      const list = [...new Set(rangeIndices(parsePageRanges(pages, pageCount)))].filter(
        (p) => p !== page,
      );
      if (list.length === 0) {
        setError('Choose pages other than this one.');
        return;
      }
      const after = total + list.length * count;
      if (after > EDIT_LIMITS.edits) {
        setError(
          `That would make ${after} items, and an edit can have up to ${EDIT_LIMITS.edits}. Choose fewer pages.`,
        );
        return;
      }
      setError('');
      onRepeat(list);
    } catch (err) {
      setError(toOpError(err).message);
    }
  };
  return (
    <div className="edit-fields edit-selection">
      <div className="cluster edit-actions">
        <button type="button" className="button button-quiet" onClick={onDuplicate}>
          Duplicate
        </button>
        {onDelete && (
          <button type="button" className="button button-quiet" onClick={onDelete}>
            Delete {count}
          </button>
        )}
      </div>
      {pageCount > 1 && (
        <div className="cluster edit-repeat">
          <label className="field">
            <span>Repeat on pages</span>
            <input
              type="text"
              inputMode="numeric"
              placeholder={`e.g. 2-${pageCount}`}
              value={pages}
              aria-invalid={error ? true : undefined}
              aria-describedby={`${id}-help${error ? ` ${id}-error` : ''}`}
              onChange={(e) => setPages(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') {
                  e.preventDefault();
                  repeat();
                }
              }}
            />
          </label>
          <button type="button" className="button button-quiet" onClick={repeat}>
            Repeat
          </button>
          <p className="hint field-wide" id={`${id}-help`}>
            Pages or ranges, such as 2-4, 7, 9-. {count === 1 ? 'A copy' : 'Copies'} go in the same
            place on each page.
          </p>
          {error && (
            <p className="hint hint-error field-wide" id={`${id}-error`} role="status">
              {error}
            </p>
          )}
        </div>
      )}
    </div>
  );
}
