import type { ErrorCode } from '@pdf-tools/core';
import { useState } from 'react';
import { PageGrid } from '../components/PageGrid.tsx';
import { RunPanel } from '../components/RunPanel.tsx';
import { SingleFile } from '../components/SingleFile.tsx';
import { ToolPage } from '../components/ToolPage.tsx';
import { isPdf, type PickedFile } from '../lib/files.ts';
import { useOperation } from '../lib/useOperation.ts';
import { useThumbnails } from '../lib/useThumbnails.ts';
import type { ToolMeta } from '../tools.ts';
import { useSplitOptions } from './options/split.tsx';
import './Split.css';

/** The general advice for these codes points to Split PDF, which is this page. */
const SPLIT_HELP: Partial<Record<ErrorCode, string>> = {
  timeout: 'Try again, or split it into fewer parts at a time.',
  too_many_pages:
    'A file this size is past what the browser can open; a desktop PDF app can split it.',
};

export default function Split({ tool }: { tool: ToolMeta }) {
  const [file, setFile] = useState<PickedFile | null>(null);
  const thumbs = useThumbnails(file?.file ?? null);
  const options = useSplitOptions(tool, thumbs.pageCount);
  const { state, run, cancel, reset } = useOperation('split');

  const pageItems = Array.from({ length: thumbs.pageCount ?? 0 }, (_, i) => ({
    key: String(i),
    index: i,
    rotate: 0 as const,
  }));
  const ready = !!file && options.ready;

  const go = () =>
    run(async () => {
      const bytes = await file!.file.arrayBuffer();
      return {
        args: { file: { name: file!.file.name, bytes }, mode: options.mode },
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
        {thumbs.error && (
          <p className="stamp stamp-error" role="alert">
            {thumbs.error.message}
          </p>
        )}
        {thumbs.pageCount !== null && (
          <>
            <p className="hint page-count">{thumbs.pageCount} pages</p>
            <PageGrid items={pageItems} urls={thumbs.urls} label="Pages in this PDF" />
          </>
        )}
      </section>
      <section className="sheet" aria-labelledby="step-options">
        <h2 id="step-options">2. How to split</h2>
        {options.fields}
        <RunPanel
          state={state}
          busyLabel="Splitting"
          onCancel={cancel}
          onReset={reset}
          errorHelp={state.status === 'error' ? SPLIT_HELP[state.error.code] : undefined}
        >
          <button
            type="button"
            className="button button-primary button-wide"
            disabled={!ready}
            onClick={go}
          >
            Split PDF
          </button>
        </RunPanel>
      </section>
    </ToolPage>
  );
}
