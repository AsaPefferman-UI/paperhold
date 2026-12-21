import { formatBytes, OCR_LANGUAGES, type OcrLanguage } from '@pdf-tools/core';
import { useState } from 'react';
import { downloadSize } from '../../lib/ocr.ts';
import { urlParam } from '../../lib/params.ts';
import type { ToolMeta } from '../../tools.ts';
import '../Ocr.css';

/** OCR's settings (the languages of the text), shared by its page and the workspace panel. */
export function useOcrOptions(tool: ToolMeta, disabled = false) {
  const [languages, setLanguages] = useState<OcrLanguage[]>(
    () => (urlParam(tool, 'lang')?.split(',') as OcrLanguage[] | undefined) ?? ['eng'],
  );
  const toggle = (code: OcrLanguage, on: boolean) =>
    setLanguages((prev) => (on ? [...prev, code] : prev.filter((l) => l !== code)));
  const fields = (
    <>
      <fieldset className="choices lang-choices stack" disabled={disabled}>
        <legend className="visually-hidden">Languages</legend>
        {(Object.keys(OCR_LANGUAGES) as OcrLanguage[]).map((code) => (
          <label key={code} className="check">
            <input
              type="checkbox"
              checked={languages.includes(code)}
              onChange={(e) => toggle(code, e.target.checked)}
            />
            <span>{OCR_LANGUAGES[code]}</span>
          </label>
        ))}
      </fieldset>
      <p className="hint">
        The first run downloads the OCR engine and language data from this site (about{' '}
        {formatBytes(downloadSize(languages))}). Pages are read on your device.
      </p>
    </>
  );
  return {
    fields,
    languages,
    ready: languages.length > 0,
    summary: `Made searchable (${languages.map((l) => OCR_LANGUAGES[l]).join(', ')})`,
  };
}
