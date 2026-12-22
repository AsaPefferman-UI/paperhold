import { useState } from 'react';
import '../Protect.css';

/**
 * Protect's settings, shared by its page and the workspace's download: the password (typed
 * twice) and what people may do after opening. `ready` once a password is set and matches.
 */
export function useProtectOptions() {
  const [password, setPassword] = useState('');
  const [confirm, setConfirm] = useState('');
  const [show, setShow] = useState(false);
  const [allowPrinting, setAllowPrinting] = useState(true);
  const [allowCopying, setAllowCopying] = useState(true);
  const [allowEditing, setAllowEditing] = useState(false);

  const mismatch = confirm !== '' && confirm !== password;
  const fields = (
    <>
      <div className="fields">
        <label className="field field-wide">
          <span>Password</span>
          <input
            type={show ? 'text' : 'password'}
            autoComplete="new-password"
            value={password}
            maxLength={127}
            onChange={(e) => setPassword(e.target.value)}
          />
        </label>
        <label className="field field-wide">
          <span>Type it again</span>
          <input
            type={show ? 'text' : 'password'}
            autoComplete="new-password"
            value={confirm}
            maxLength={127}
            aria-invalid={mismatch}
            aria-describedby={mismatch ? 'pw-mismatch' : undefined}
            onChange={(e) => setConfirm(e.target.value)}
          />
        </label>
        <label className="check field-wide">
          <input type="checkbox" checked={show} onChange={(e) => setShow(e.target.checked)} />
          <span>Show password</span>
        </label>
      </div>
      {mismatch && (
        <p id="pw-mismatch" className="hint hint-error">
          The passwords do not match.
        </p>
      )}
      {password !== '' && password.length < 8 && (
        <p className="hint">
          Short passwords are easy to guess. Use at least 8 characters, ideally a few words.
        </p>
      )}
      <fieldset className="choices stack">
        <legend className="legend">After opening, people may</legend>
        <label className="check">
          <input
            type="checkbox"
            checked={allowPrinting}
            onChange={(e) => setAllowPrinting(e.target.checked)}
          />
          <span>Print</span>
        </label>
        <label className="check">
          <input
            type="checkbox"
            checked={allowCopying}
            onChange={(e) => setAllowCopying(e.target.checked)}
          />
          <span>Copy text and images</span>
        </label>
        <label className="check">
          <input
            type="checkbox"
            checked={allowEditing}
            onChange={(e) => setAllowEditing(e.target.checked)}
          />
          <span>Edit</span>
        </label>
      </fieldset>
      <p className="hint">
        Keep the password safe: nobody, including us, can recover it. Permission limits are honoured
        by most PDF readers but cannot stop someone who can open the file.
      </p>
    </>
  );
  return {
    fields,
    /** A password is typed and both copies match. */
    ready: password !== '' && password === confirm,
    /** Something is typed in either field. */
    started: password !== '' || confirm !== '',
    args: { userPassword: password, allowPrinting, allowCopying, allowEditing },
  };
}
