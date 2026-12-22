import type { OpOutput, PageSizeChoice } from '@pdf-tools/core';
import { useState, type ReactNode } from 'react';
import { FileDrop } from '../components/FileDrop.tsx';
import { FileList } from '../components/FileList.tsx';
import { isImage, isPdf, pickFiles, type PickedFile } from '../lib/files.ts';
import { pool } from '../worker/pool.ts';
import type { Version } from './history.ts';
import { readersAgree } from './readers.ts';

type Task = (signal: AbortSignal, onProgress: (f: number) => void) => Promise<OpOutput>;

interface Refused {
  file: string;
  unchecked: boolean;
}

interface Options {
  /** Pages from other PDFs (Merge), or pictures made into pages (Images to PDF). */
  kind: 'pdfs' | 'images';
  open: boolean;
  version: Version;
  name: string;
  fresh: boolean;
  busy: boolean;
  /** Apply `task` as one change. `onDone` gets its data, once it is in the document. */
  apply: (summary: string, task: Task, onDone: (data: unknown) => void) => void;
  /**
   * A PDF added that fails the readers' check, or can't be checked: removal goes off for the
   * session (R2). Only for files that did join the document.
   */
  onRefused: (file: string, unchecked: boolean) => void;
  applyButton: (props: { disabled: boolean; onClick: () => void }) => ReactNode;
}

const SIZES: { value: PageSizeChoice; label: string }[] = [
  { value: 'fit', label: 'Same as each image' },
  { value: 'a4', label: 'A4' },
  { value: 'letter', label: 'US Letter' },
];

/** Merge and Images to PDF in the workspace: add pages to the open PDF, at its start or end. */
export function useInsertTool({
  kind,
  open,
  version,
  name,
  fresh,
  busy,
  apply,
  onRefused,
  applyButton,
}: Options) {
  const pdfs = kind === 'pdfs';
  const [files, setFiles] = useState<PickedFile[]>([]);
  const [refused, setRefused] = useState<string[]>([]);
  const [where, setWhere] = useState<'end' | 'start'>('end');
  const [pageSize, setPageSize] = useState<PageSizeChoice>('fit');
  const [margin, setMargin] = useState(true);

  const add = (list: File[]) => {
    const result = pickFiles(list, pdfs ? isPdf : isImage);
    setFiles((prev) => [...prev, ...result.picked]);
    setRefused(result.refused);
  };

  const what = pdfs
    ? files.length === 1
      ? files[0]!.file.name
      : `${files.length} PDFs`
    : `${files.length} ${files.length === 1 ? 'image' : 'images'}`;
  const summary = `Added ${what}${pdfs ? '' : ' as pages'}, ${where === 'end' ? 'at the end' : 'at the start'}`;

  const task: Task = async (signal, onProgress) => {
    const refused: Refused[] = [];
    const buffers = await Promise.all(files.map((f) => f.file.arrayBuffer()));
    let added: { name: string; bytes: ArrayBuffer }[];
    if (pdfs) {
      // Each PDF enters the session: one that readers disagree on, or that can't be checked,
      // turns removal off (R2). Said once the merge is in the document, in the same step.
      for (const [i, f] of files.entries()) {
        try {
          if (!(await readersAgree(buffers[i]!, signal)))
            refused.push({ file: f.file.name, unchecked: false });
        } catch (err) {
          if (signal.aborted) throw err;
          refused.push({ file: f.file.name, unchecked: true });
        }
      }
      added = files.map((f, i) => ({ name: f.file.name, bytes: buffers[i]! }));
    } else {
      const made = await pool().run(
        'imagesToPdf',
        {
          files: files.map((f, i) => ({
            name: f.file.name,
            bytes: buffers[i]!,
            mime: f.file.type,
          })),
          pageSize,
          margin: margin ? 36 : 0,
        },
        { transfer: buffers, signal, onProgress: (f) => onProgress(f / 2) },
      );
      added = [{ name: 'images.pdf', bytes: made.files[0]!.bytes.slice().buffer }];
    }
    const open = { name, bytes: version.bytes.slice().buffer };
    const list = where === 'end' ? [open, ...added] : [...added, open];
    const out = await pool().run(
      'merge',
      { files: list, outputName: name, base: list.indexOf(open) },
      {
        transfer: list.map((f) => f.bytes),
        signal,
        onProgress: (f) => onProgress(pdfs ? f : 0.5 + f / 2),
      },
    );
    return { ...out, data: { refused } };
  };

  const panel = open && (
    <>
      <p className="hint">
        {pdfs
          ? 'The open PDF keeps its form fields, bookmarks, attachments and properties. From the added PDFs only the pages are kept.'
          : 'The open PDF keeps its form fields, bookmarks, attachments and properties.'}
      </p>
      {/* Nothing changes while a change is being made: what is added now would be lost. */}
      <div className="stack" inert={busy}>
        <FileDrop
          accept={pdfs ? 'application/pdf,.pdf' : 'image/*,.heic,.heif,.avif'}
          label={pdfs ? 'Choose PDFs or drop them here' : 'Choose images or drop them here'}
          hint={
            pdfs
              ? 'Their pages are added to the open PDF.'
              : 'JPG, PNG, HEIC (iPhone), WebP, GIF or BMP. Each image becomes a page.'
          }
          onFiles={add}
        />
        {refused.length > 0 && (
          <ul className="refused" role="alert">
            {refused.map((r) => (
              <li key={r}>{r}</li>
            ))}
          </ul>
        )}
        {files.length > 0 && (
          <FileList
            files={files}
            label={pdfs ? 'PDFs to add, in order' : 'Images to add, in page order'}
            onChange={setFiles}
          />
        )}
      </div>
      <fieldset className="fields">
        <legend>Where</legend>
        {(['end', 'start'] as const).map((w) => (
          <label key={w} className="check">
            <input
              type="radio"
              name={`ws-where-${kind}`}
              checked={where === w}
              onChange={() => setWhere(w)}
            />
            <span>{w === 'end' ? 'After the last page' : 'Before the first page'}</span>
          </label>
        ))}
      </fieldset>
      {!pdfs && (
        <div className="fields">
          <label className="field">
            <span>Page size</span>
            <select
              value={pageSize}
              onChange={(e) => setPageSize(e.target.value as PageSizeChoice)}
            >
              {SIZES.map((s) => (
                <option key={s.value} value={s.value}>
                  {s.label}
                </option>
              ))}
            </select>
          </label>
          {pageSize !== 'fit' && (
            <label className="check">
              <input
                type="checkbox"
                checked={margin}
                onChange={(e) => setMargin(e.target.checked)}
              />
              <span>Half-inch margin</span>
            </label>
          )}
        </div>
      )}
      {applyButton({
        disabled: busy || !fresh || files.length === 0,
        onClick: () => {
          const used = new Set(files.map((f) => f.id));
          apply(summary, task, (data) => {
            setFiles((list) => list.filter((f) => !used.has(f.id)));
            for (const r of (data as { refused?: Refused[] } | undefined)?.refused ?? [])
              onRefused(r.file, r.unchecked);
          });
        },
      })}
    </>
  );

  return { panel, pending: files.length > 0 };
}
