// Draw, type or upload a signature (the Sign tool's maker) and add it to the page as an image.
// A signature saved in the Sign tool (opt-in, this browser only) can be used as it is; nothing
// is saved from here.
import { useEffect, useId, useRef, useState } from 'react';
import { SignatureMaker } from '../../components/SignatureMaker.tsx';
import { loadSignature } from '../../lib/signatureStore.ts';

export function SignatureDialog({
  open,
  onClose,
  onAdd,
}: {
  open: boolean;
  onClose: () => void;
  onAdd: (png: Blob) => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [made, setMade] = useState<Blob | null>(null);
  const [saved, setSaved] = useState<Blob | null>(null);
  const id = useId();

  useEffect(() => {
    const d = dialog.current;
    if (!d) return;
    if (open && !d.open) {
      // A fresh start each time: the maker below starts blank, so must the signature it made.
      setMade(null);
      d.showModal();
      void loadSignature().then(setSaved);
    } else if (!open && d.open) d.close();
  }, [open]);

  return (
    <dialog
      ref={dialog}
      className="edit-dialog"
      aria-labelledby={`${id}-title`}
      // Escape, or the close button.
      onClose={onClose}
      // Keys typed here are not the editor's shortcuts (undo, paste, next page).
      onKeyDown={(e) => e.stopPropagation()}
    >
      <h3 id={`${id}-title`}>Add a signature</h3>
      <p className="hint">
        This adds a picture of your signature to the page. It is not a certified digital signature.
      </p>
      {open && (
        <>
          {saved && (
            <div className="cluster edit-actions">
              <button type="button" className="button" onClick={() => onAdd(saved)}>
                Use my saved signature
              </button>
            </div>
          )}
          <SignatureMaker onChange={setMade} />
        </>
      )}
      <div className="cluster edit-actions">
        <button
          type="button"
          className="button button-primary"
          disabled={!made}
          onClick={() => made && onAdd(made)}
        >
          Add to page
        </button>
        <button type="button" className="button button-quiet" onClick={onClose}>
          Cancel
        </button>
      </div>
    </dialog>
  );
}
