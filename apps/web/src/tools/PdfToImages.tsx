import { useState } from 'react';
import { RunPanel } from '../components/RunPanel.tsx';
import { SingleFile } from '../components/SingleFile.tsx';
import { ToolPage } from '../components/ToolPage.tsx';
import { isPdf, type PickedFile } from '../lib/files.ts';
import { useOperation } from '../lib/useOperation.ts';
import type { ToolMeta } from '../tools.ts';
import { useImageOptions } from './options/pdf-to-images.tsx';

export default function PdfToImages({ tool }: { tool: ToolMeta }) {
  const [file, setFile] = useState<PickedFile | null>(null);
  const options = useImageOptions(tool);
  // The result is produced on this page (pdf.js needs a canvas); the hook still gives progress and cancel.
  const { state, runLocal, cancel, reset } = useOperation();

  const go = () =>
    runLocal(async (signal, onProgress) =>
      options.convert(file!.file.name, await file!.file.arrayBuffer(), signal, onProgress),
    );

  return (
    <ToolPage tool={tool}>
      <section className="sheet" aria-labelledby="step-file">
        <h2 id="step-file">1. Choose a PDF</h2>
        <SingleFile
          accept={tool.accept}
          isAccepted={isPdf}
          label="Choose a PDF or drop it here"
          hint="One file at a time. Several pages download as a zip."
          file={file}
          onChange={(f) => {
            setFile(f);
            reset();
          }}
        />
      </section>
      <section className="sheet" aria-labelledby="step-options">
        <h2 id="step-options">2. Image settings</h2>
        {options.fields}
        <RunPanel state={state} busyLabel="Rendering pages" onCancel={cancel} onReset={reset}>
          <button
            type="button"
            className="button button-primary button-wide"
            disabled={!file}
            onClick={go}
          >
            Convert to images
          </button>
        </RunPanel>
      </section>
    </ToolPage>
  );
}
