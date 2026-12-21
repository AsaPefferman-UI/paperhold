import type { FieldValue, FormField } from '@pdf-tools/core';
import { useEffect, useState } from 'react';
import { RunPanel } from '../components/RunPanel.tsx';
import { SingleFile } from '../components/SingleFile.tsx';
import { ToolPage } from '../components/ToolPage.tsx';
import { urlParam } from '../lib/params.ts';
import { isPdf, type PickedFile } from '../lib/files.ts';
import { useOperation } from '../lib/useOperation.ts';
import type { ToolMeta } from '../tools.ts';
import { FieldInput, isEditable, type Editable } from './options/field-input.tsx';

export default function FillForm({ tool }: { tool: ToolMeta }) {
  const [file, setFile] = useState<PickedFile | null>(null);
  // A Map, not an object: field names come from the file and may be "__proto__" or similar.
  const [values, setValues] = useState<Map<string, FieldValue>>(new Map());
  const [flatten, setFlatten] = useState(() => urlParam(tool, 'flatten') === 'yes');
  const inspect = useOperation('inspectForm');
  const fill = useOperation('fillForm');
  const { run: inspectRun } = inspect;

  useEffect(() => {
    if (!file) return;
    void inspectRun(async () => {
      const bytes = await file.file.arrayBuffer();
      return { args: { file: { name: file.file.name, bytes } }, transfer: [bytes] };
    });
  }, [file, inspectRun]);

  const fields =
    file && inspect.state.status === 'done' ? (inspect.state.data as FormField[]) : null;
  const editable = (fields ?? []).filter(isEditable);
  const valueOf = (f: Editable): FieldValue => values.get(f.name) ?? f.value;

  const save = () =>
    fill.run(async () => {
      const bytes = await file!.file.arrayBuffer();
      return {
        args: {
          file: { name: file!.file.name, bytes },
          values: Object.fromEntries(values),
          flatten,
        },
        transfer: [bytes],
      };
    });

  return (
    <ToolPage tool={tool}>
      <section className="sheet" aria-labelledby="step-fields">
        <h2 id="step-fields">1. Choose a PDF form, then fill it in</h2>
        <SingleFile
          accept={tool.accept}
          isAccepted={isPdf}
          label="Choose a PDF form or drop it here"
          hint="Works with standard PDF forms (AcroForm)."
          file={file}
          onChange={(f) => {
            setFile(f);
            setValues(new Map());
            fill.reset();
            if (!f) inspect.reset();
          }}
        />
        {inspect.state.status === 'running' && <p className="hint">Reading the form…</p>}
        {inspect.state.status === 'error' && (
          <p className="stamp stamp-error" role="alert">
            {inspect.state.error.message}
          </p>
        )}
        {fields && editable.length === 0 && (
          <p className="stamp stamp-error" role="alert">
            This PDF has no fillable fields. If it is a scan, use Sign or Watermark to add text
            instead.
          </p>
        )}
        {editable.length > 0 && (
          <div className="fields form-fields">
            {editable.map((f) => (
              <FieldInput
                key={f.name}
                field={f}
                value={valueOf(f)}
                onChange={(v) => {
                  setValues((prev) => new Map(prev).set(f.name, v));
                  if (fill.state.status !== 'running') fill.reset();
                }}
              />
            ))}
          </div>
        )}
      </section>
      <section className="sheet" aria-labelledby="step-save">
        <h2 id="step-save">2. Save</h2>
        <label className="check">
          <input
            type="checkbox"
            checked={flatten}
            onChange={(e) => {
              setFlatten(e.target.checked);
              if (fill.state.status !== 'running') fill.reset();
            }}
          />
          <span>Flatten: make the answers part of the page so they can no longer be edited</span>
        </label>
        <RunPanel state={fill.state} busyLabel="Saving" onCancel={fill.cancel} onReset={fill.reset}>
          <button
            type="button"
            className="button button-primary button-wide"
            disabled={editable.length === 0}
            onClick={save}
          >
            {flatten ? 'Save flattened PDF' : 'Save filled PDF'}
          </button>
        </RunPanel>
      </section>
    </ToolPage>
  );
}
