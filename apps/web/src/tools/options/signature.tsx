import { useEffect, useMemo, useState } from 'react';
import { SignatureMaker } from '../../components/SignatureMaker.tsx';
import { forgetSignature, loadSignature, saveSignature } from '../../lib/signatureStore.ts';
import '../Sign.css';

export const SIGN_NOTICE =
  'This adds a picture of your signature to the page. It is a visual signature, not a certified or cryptographic e-signature, and it does not prove who signed.';

/** Hook: an object URL for a Blob, revoked when it changes. */
function useBlobUrl(blob: Blob | null): string | null {
  const url = useMemo(() => (blob ? URL.createObjectURL(blob) : null), [blob]);
  useEffect(() => () => void (url && URL.revokeObjectURL(url)), [url]);
  return url;
}

/**
 * The signature itself, drawn, typed, uploaded or saved on this device: shared by the Sign page
 * and the workspace panel.
 */
export function useSignature() {
  const [signature, setSignature] = useState<Blob | null>(null);
  const [saved, setSaved] = useState<Blob | null>(null);
  const [useSaved, setUseSaved] = useState(false);
  const [remember, setRemember] = useState(false);

  useEffect(() => {
    void loadSignature().then((b) => {
      setSaved(b);
      setUseSaved(!!b);
    });
  }, []);

  const active = useSaved ? saved : signature;
  const url = useBlobUrl(active);

  const forget = async () => {
    await forgetSignature();
    setSaved(null);
    setUseSaved(false);
  };

  /** Keep the signature on this device, if asked to. Call when it is used. */
  const keep = async () => {
    if (remember && !useSaved && signature)
      setSaved((await saveSignature(signature)) ? signature : null);
  };

  const fields = (
    <>
      {saved && (
        <div className="saved-sig cluster">
          <label className="check">
            <input
              type="checkbox"
              checked={useSaved}
              onChange={(e) => setUseSaved(e.target.checked)}
            />
            <span>Use my saved signature</span>
          </label>
          <button type="button" className="button button-quiet" onClick={() => void forget()}>
            Forget my signature
          </button>
        </div>
      )}
      {!useSaved && (
        <>
          <SignatureMaker onChange={setSignature} />
          <label className="check">
            <input
              type="checkbox"
              checked={remember}
              onChange={(e) => setRemember(e.target.checked)}
            />
            <span>Remember this signature on this device (stored only in this browser)</span>
          </label>
        </>
      )}
    </>
  );
  return { fields, active, url, keep };
}
