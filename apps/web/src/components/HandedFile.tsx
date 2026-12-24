import { useEffect, useMemo } from 'react';
import { Icon } from './Icon.tsx';

/** A result another tool handed over, still downloadable: it is only in this page's memory. */
export function HandedFile({ file }: { file: File }) {
  const url = useMemo(() => URL.createObjectURL(file), [file]);
  useEffect(() => () => URL.revokeObjectURL(url), [url]);
  return (
    <div className="cluster">
      <a className="button button-quiet" href={url} download={file.name}>
        <Icon name="download" /> Download {file.name}
      </a>
      <span className="hint">
        The file from the tool before, without anything done here. Download it if you still need it.
      </span>
    </div>
  );
}
