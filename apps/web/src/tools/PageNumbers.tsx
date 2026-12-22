import { useState } from 'react';
import { RunPanel } from '../components/RunPanel.tsx';
import { SingleFile } from '../components/SingleFile.tsx';
import { ToolPage } from '../components/ToolPage.tsx';
import { isPdf, type PickedFile } from '../lib/files.ts';
import { useOperation } from '../lib/useOperation.ts';
import type { ToolMeta } from '../tools.ts';
import { usePageNumberOptions } from './options/page-numbers.tsx';

export default function PageNumbers({ tool }: { tool: ToolMeta }) {
  const [file, setFile] = useState<PickedFile | null>(null);
  const options = usePageNumberOptions(tool);
  const { state, run, cancel, reset } = useOperation('pageNumbers');

  const go = () =>
    run(async () => {
      const bytes = await file!.file.arrayBuffer();
      return {
        args: {
          file: { name: file!.file.name, bytes },
          ...options.args,
        },
        transfer: [bytes],
      };
    });

  return (
    <ToolPage tool={tool}>
      <section className="sheet" aria-labelledby="step-file">
        <h2 id="step-file">1. Choose a PDF</h2>
        <SingleFile
          accept={tool.accept}
          isAccepted={isPdf}
          label="Choose a PDF or drop it here"
          hint="One file at a time."
          file={file}
          onChange={(f) => {
            setFile(f);
            reset();
          }}
        />
      </section>
      <section className="sheet" aria-labelledby="step-options">
        <h2 id="step-options">2. Numbering</h2>
        {options.fields}
        <RunPanel state={state} busyLabel="Numbering" onCancel={cancel} onReset={reset}>
          <button
            type="button"
            className="button button-primary button-wide"
            disabled={!file}
            onClick={go}
          >
            Add page numbers
          </button>
        </RunPanel>
      </section>
    </ToolPage>
  );
}
