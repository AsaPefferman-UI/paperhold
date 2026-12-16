// Settings of a redaction box: what is under it, what saving will do about it, and the choice
// to turn its page into a picture. Never says "certified".
import { useId } from 'react';
import { annotationWords, BLOCKERS, countKinds, listOf, type Under } from './redact.ts';

export function RedactSettings({
  page,
  under,
  picture,
  onPicture,
  error,
}: {
  /** Why the page's content could not be read, if it could not. */
  error?: string | undefined;
  /** 0-based. */
  page: number;
  /** Null while the page's content is being read. */
  under: Under | null;
  picture: boolean;
  onPicture: (on: boolean) => void;
}) {
  const id = useId();
  const blocked = !!under && under.blockers.length > 0;
  const n = under?.runs.length ?? 0;
  const annots = under?.annotations ?? [];
  return (
    <div className="edit-redact-settings stack">
      {!under && error ? (
        <p className="hint hint-error" role="status">
          What is under the box could not be read ({error}), so it can’t be redacted.
        </p>
      ) : !under ? (
        <p className="hint" role="status">
          Checking what is under the box…
        </p>
      ) : picture ? (
        <p className="hint" role="status">
          Page {page + 1} will be saved as a picture of itself with every redaction box on it
          painted black. Nothing that was under the boxes stays on the page.
        </p>
      ) : blocked ? (
        <p className="hint hint-error" role="status">
          Under the box: {listOf(under.blockers.map((b) => BLOCKERS[b]))}. These can’t be taken out
          of the page one by one. To redact them, turn the page into a picture.
        </p>
      ) : (
        <p className="hint" role="status">
          {n === 0
            ? 'There is no text under the box. The area is painted black.'
            : `${n === 1 ? 'One piece of text is' : `${n} pieces of text are`} under the box. ${n === 1 ? 'It is' : 'They are'} removed from the file, whole (text that only touches the box goes too), and the area is painted black.`}
        </p>
      )}
      {under && !picture && !blocked && annots.length > 0 && (
        <p className="hint" role="status">
          Also under the box: {annotationWords(countKinds(annots))}.{' '}
          {annots.length === 1 ? 'It is' : 'They are'} taken out of the file whole, even the part
          outside the box, with any pop-up notes and replies: a link stops working, and a form field
          and its value are gone.
        </p>
      )}
      <label className="check">
        <input
          type="checkbox"
          checked={picture}
          aria-describedby={`${id}-cost`}
          onChange={(e) => onPicture(e.target.checked)}
        />
        <span>Turn page {page + 1} into a picture when saving</span>
      </label>
      <p className="hint" id={`${id}-cost`}>
        The page’s text can then no longer be selected or searched, its links, comments and form
        fields are gone, the whole document loses its accessibility tags, and the file gets larger.
      </p>
      <p className="hint">
        Redaction takes out only what is on this page. The same words elsewhere (other pages,
        bookmarks, attachments, document properties) stay; after saving, the other pages are
        searched for them. It is not certified redaction.
      </p>
    </div>
  );
}
