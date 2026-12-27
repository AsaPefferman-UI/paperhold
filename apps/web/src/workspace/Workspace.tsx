import {
  formatBytes,
  PdfToolsError,
  toOpError,
  type EditResult,
  type OpArgs,
  type OpError,
  type OpName,
  type OpOutput,
  type OutputFile,
} from '@pdf-tools/core';
import {
  lazy,
  useCallback,
  Suspense,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import { ErrorBoundary } from '../components/ErrorBoundary.tsx';
import { Icon } from '../components/Icon.tsx';
import { OpenPdfDrop } from '../components/OpenPdfDrop.tsx';
import { PageGrid, type PageItem } from '../components/PageGrid.tsx';
import { ToolIcon } from '../components/ToolIcon.tsx';
import { HandedFile } from '../components/HandedFile.tsx';
import { startBusy } from '../lib/busy.ts';
import { isImage, isPdf, pickFiles, shortName } from '../lib/files.ts';
import { useMarkFileOpen } from '../lib/fileOpen.ts';
import { takeForWorkspace } from '../lib/handoff.ts';
import { useThumbnails } from '../lib/useThumbnails.ts';
import { setLeaveGuard } from '../router.tsx';
import { SITE } from '../site.ts';
import { makeSearchable } from '../lib/ocr.ts';
import { SEARCH_PAGES, type RemovalCheck } from '../lib/existingText.ts';
import type { EditActions, EditState } from '../tools/Edit.tsx';
import { useCompressOptions } from '../tools/options/compress.tsx';
import { useOcrOptions } from '../tools/options/ocr.tsx';
import { usePageNumberOptions } from '../tools/options/page-numbers.tsx';
import { useImageOptions } from '../tools/options/pdf-to-images.tsx';
import { useProtectOptions } from '../tools/options/protect.tsx';
import { useSplitOptions } from '../tools/options/split.tsx';
import { useWatermarkOptions } from '../tools/options/watermark.tsx';
import { TOOLS, type ToolMeta } from '../tools.ts';
import { pool } from '../worker/pool.ts';
import {
  canRedo,
  canUndo,
  current,
  downloadName,
  goTo,
  push,
  redo,
  removedAfter,
  start,
  undo,
  type History,
  type Version,
} from './history.ts';
import { readersAgree } from './readers.ts';
import { mentionsEncrypt, unlockFile } from './unlock.ts';
import { useFormTool } from './useFormTool.tsx';
import { useInsertTool } from './useInsertTool.tsx';
import { useSignTool } from './useSignTool.tsx';
// The notices' own styles: without this they had none until Edit was opened.
import '../components/ToolPage.css';
import './Workspace.css';

// Its own chunk, loaded when Edit is first opened.
const Editor = lazy(() => import('../tools/Edit.tsx'));

const meta = (path: string): ToolMeta => TOOLS.find((t) => t.path === path)!;

/**
 * The tools with a panel here, grouped by what they are for, and named by what they do to the open
 * PDF (on their own pages some do another job: Merge starts from several files). Sign is last in
 * its group, as it is the last change.
 */
const TOOL_SECTIONS = [
  {
    title: 'Edit and sign',
    tools: [
      { path: '/edit', label: 'Edit' },
      { path: '/fill-form', label: 'Fill form' },
      { path: '/page-numbers', label: 'Page numbers' },
      { path: '/watermark', label: 'Watermark' },
      { path: '/ocr', label: 'Make searchable' },
      { path: '/sign', label: 'Sign' },
    ],
  },
  {
    title: 'Pages',
    tools: [
      { path: '/organize', label: 'Organize' },
      { path: '/merge', label: 'Add PDFs' },
      { path: '/images-to-pdf', label: 'Add images' },
    ],
  },
  {
    title: 'Export',
    tools: [
      { path: '/compress', label: 'Compress' },
      { path: '/protect', label: 'Add password' },
      { path: '/split', label: 'Split into files' },
      { path: '/pdf-to-images', label: 'Save as images' },
    ],
  },
] as const;
type PanelTool = (typeof TOOL_SECTIONS)[number]['tools'][number]['path'];
const labelOf = (path: PanelTool): string =>
  TOOL_SECTIONS.flatMap((s) => [...s.tools]).find((t) => t.path === path)!.label;

/** Tools that still work once the document is signed: signing is the last change to it. */
const AFTER_SIGNING: readonly string[] = ['/sign', '/protect', '/split', '/pdf-to-images'];

/** Tools that don't change the PDF, so edits not applied yet can wait while they are used. */
const WITH_EDITS: readonly string[] = ['/edit', '/protect', '/split', '/pdf-to-images'];

/** Tools that leave the pages alone, so a new page order can wait while they are used. */
const WITH_ORDER: readonly string[] = ['/organize', '/protect', '/split', '/pdf-to-images'];

const NO_EDITS: EditState = { count: 0, canUndo: false, canRedo: false, ready: false };

const PAGE_WIDTH = 640;

type Task = (signal: AbortSignal, onProgress: (f: number) => void) => Promise<OpOutput>;

/** What the search before a download found: pages, in a file of a split if `file` is set. */
interface Found {
  remaining: (RemovalCheck['remaining'][number] & { file?: string })[];
  truncated: boolean;
}

/** A file made but not saved, because removed words can still be read in it. */
interface Held {
  version: Version;
  /** Protect's settings the file was made with ('' for none). */
  lock: string;
  /** Split's or PDF to images' settings it was made with. */
  settings: string;
  /** Where the warning shows: by the Download button, or in the open tool's panel. */
  where: 'download' | 'panel';
  tool: string | null;
  result: OutputFile;
  found: Found;
}

const naturalOrder = (count: number): PageItem[] =>
  Array.from({ length: count }, (_, i) => ({ key: `p${i}`, index: i, rotate: 0 }));

const LEAVE_MESSAGE =
  'Leave the workspace? Your changes are kept only on this page and will be lost unless you download the PDF first.';
/** Nothing to lose but the place: the file is still on the device. */
const LEAVE_UNCHANGED =
  'Leave the workspace? The open file will close, and you would have to open it again.';
/** Unchanged, but made here or by another tool, so there is no copy on the device. */
const LEAVE_ONLY_COPY =
  'Leave the workspace? This PDF is kept only on this page and will be lost unless you download it first.';
const SIGNED_LOCK = 'Signing is the last change. Undo the signature to change the document again.';
/** The same words again still change the live region, so they are read out again. */
const again = (said: string) => (was: string) => (was === said ? `${said}\u00a0` : said);
const EDITS_LOCK = 'Apply your edits first. This tool changes the pages they are on.';
const ORDER_LOCK =
  'Apply or reset the new page order first. This tool works on the pages as they are.';
/** A change finished after the version it was made from had stopped being the current one. */
const STALE_RESULT =
  'The document changed while this was being made, so it was not applied. Try again.';
/** R2's refusal, said when the file opens and on Edit's removal tools. */
const REMOVAL_OFF =
  'This file can be read in more than one way, so Paperhold can’t remove text from it. Adding text, pages and stamps still works. Save it again in another PDF app and open that copy to remove text.';
/** R2's refusal for a file that joined the session with others, or later. */
const removalOffFor = (file: string) =>
  `${file} can be read in more than one way, so Paperhold can’t remove text from this document any more. Adding text, pages and stamps still works. Save ${file} again in another PDF app and use that copy to remove text.`;
/** Under the download, while the first version is Unlock's output. */
const PASSWORD_OFF = 'This copy has no password. To download it with one, use Add password.';
const RESTRICTIONS_OFF =
  'This copy has no restrictions on printing, copying or changes. To download it with a password, use Add password.';
const REMOVAL_UNCHECKED =
  'This file couldn’t be checked, so Paperhold can’t remove text from it. Adding text, pages and stamps still works.';
const uncheckedFor = (file: string) =>
  `${file} couldn’t be checked, so Paperhold can’t remove text from this document any more. Adding text, pages and stamps still works.`;
/** Why removal went off for a file that joined: refused by the check, or not checked at all. */
export const refusalFor = (file: string, unchecked: boolean) =>
  unchecked ? uncheckedFor(file) : removalOffFor(file);
/** At download (R4): a file made from a removal that no longer passes the readers' check. */
const EXPORT_TWO_WAYS =
  'The file to download can be read in more than one way, so it isn’t offered: text you removed could still be read in another PDF app. Undo the last change, or save the original again in another PDF app and start from that copy.';

/** A line about files that didn't open, and how many it is about. */
interface LeftOut {
  said: string;
  files: number;
}
/** Images chosen together with a PDF, in one line however many: only the PDFs open. */
const imagesLeftOut = (images: File[]) =>
  `${images.length === 1 ? `${shortName(images[0]!.name)} was` : `${images.length} images were`} left out: images and PDFs don’t open together. Once a PDF is open, the Add images tool adds pictures to it.`;
/** The most lines about left-out files above an open document, so they never crowd it out. */
const LEFT_OUT_LINES = 3;

/** Whether text may be removed from the session's file (R2): null while it is checked. */
export interface Removability {
  ok: boolean | null;
  reason: string;
}

export default function Workspace() {
  useEffect(() => {
    document.title = `Workspace | ${SITE.name}`;
  }, []);

  const [name, setName] = useState('');
  const [history, setHistory] = useState<History | null>(null);
  const [refused, setRefused] = useState<LeftOut[]>([]);
  // Decided once, on the file as it was opened, for the whole session (R2): otherwise a change
  // that saves the file again could launder one that readers disagree on.
  const [removable, setRemovable] = useState<Removability>({ ok: null, reason: '' });
  const opened = useRef(0);
  // Another tool's result, only in memory: downloadable from here until another file's pages show.
  const [handed, setHanded] = useState<File | null>(null);
  const handedIsOpen = useRef(false);
  // The file open is not one on the device: a result handed over, or made from several files.
  const [onlyCopy, setOnlyCopy] = useState(false);

  const [opening, setOpening] = useState(false);
  const [openError, setOpenError] = useState('');
  // A protected PDF waits here for its password (Unlock is the way in).
  const [locked, setLocked] = useState<{ n: number; name: string; bytes: Uint8Array } | null>(null);
  const [password, setPassword] = useState('');
  const passwordField = useRef<HTMLInputElement>(null);
  const drop = useRef<HTMLDivElement>(null);
  const [wrongPassword, setWrongPassword] = useState(false);

  /**
   * Open one PDF; several PDFs, combined into one first; or images, made into a PDF first. Each
   * PDF that enters the session is checked for removal (R2). `from` is a result handed over.
   */
  const open = async (list: File[], from: File | null = null) => {
    // Something dragged that isn't a file.
    if (list.length === 0) return;
    // Before anything can refuse it: the page that made it is gone.
    if (from) setHanded(from);
    const asPdfs = list.some(isPdf);
    const images = asPdfs ? list.filter((f) => !isPdf(f) && isImage(f)) : [];
    const { picked, refused } = pickFiles(
      list.filter((f) => !images.includes(f)),
      asPdfs ? isPdf : isImage,
      shortName,
    );
    const said: LeftOut[] = refused.map((r) => ({ said: r, files: 1 }));
    if (images.length > 0) said.unshift({ said: imagesLeftOut(images), files: images.length });
    // With nothing to open, a file on its way in keeps what was said about the ones beside it.
    const adds = picked.length === 0 && (opening || locked !== null);
    setRefused((prev) => (adds ? [...prev, ...said] : said));
    setOpenError('');
    if (picked.length === 0) return;
    const n = ++opened.current;
    handedIsOpen.current = from !== null;
    setOnlyCopy(from !== null || !asPdfs || picked.length > 1);
    setLocked(null);
    setPassword('');
    setOpening(true);
    try {
      const buffers = await Promise.all(picked.map((p) => p.file.arrayBuffer()));
      const names = picked.map((p) => p.file.name);
      let bytes: Uint8Array;
      let fileName: string;
      let summary: string;
      if (asPdfs && picked.length === 1) {
        bytes = new Uint8Array(buffers[0]!);
        fileName = names[0]!;
        summary = `Opened ${fileName}`;
        if (mentionsEncrypt(bytes)) {
          // Limits on printing or copying need no password; a password to open does.
          const unlocked = await unlockFile(fileName, bytes, '');
          if (n !== opened.current) return;
          if (unlocked === 'password') {
            setPassword('');
            setWrongPassword(false);
            setLocked({ n, name: fileName, bytes });
            return;
          }
          if (unlocked) {
            bytes = unlocked;
            summary = `Opened ${fileName} and removed its restrictions`;
            await begin(n, bytes, fileName, summary, [{ name: fileName, bytes }], RESTRICTIONS_OFF);
            return;
          }
        }
        await begin(n, bytes, fileName, summary, [{ name: fileName, bytes }]);
        return;
      } else if (asPdfs) {
        const files = names.map((name, i) => ({ name, bytes: buffers[i]!.slice(0) }));
        const protectedOne = files.find((f) => mentionsEncrypt(new Uint8Array(f.bytes)));
        if (protectedOne) {
          // Possibly protected: one at a time, so it can be unlocked as the way in.
          throw new PdfToolsError(
            'invalid_input',
            `${protectedOne.name} may have a password. Open it on its own first, then add the others with Add PDFs.`,
          );
        }
        const out = await pool().run(
          'merge',
          { files, outputName: 'merged.pdf' },
          { transfer: files.map((f) => f.bytes) },
        );
        bytes = out.files[0]!.bytes;
        fileName = 'merged.pdf';
        summary = `Opened ${names.join(', ')} as one PDF`;
      } else {
        const files = picked.map((p, i) => ({
          name: names[i]!,
          bytes: buffers[i]!,
          mime: p.file.type,
        }));
        const out = await pool().run(
          'imagesToPdf',
          { files, pageSize: 'fit', margin: 0 },
          { transfer: buffers },
        );
        bytes = out.files[0]!.bytes;
        fileName = 'images.pdf';
        summary = `Opened ${picked.length} ${picked.length === 1 ? 'image' : 'images'} as a PDF`;
      }
      const sources = asPdfs
        ? names.map((name, i) => ({ name, bytes: buffers[i]! }))
        : [{ name: fileName, bytes }];
      await begin(n, bytes, fileName, summary, sources);
    } catch (err) {
      if (n === opened.current) setOpenError(toOpError(err).message);
    } finally {
      if (n === opened.current) setOpening(false);
    }
  };

  /** The protected PDF waiting, opened with the password typed: its unlocked copy is version 1. */
  const unlock = async () => {
    if (!locked || opening) return;
    const { n, name: fileName, bytes } = locked;
    setOpenError('');
    setWrongPassword(false);
    setOpening(true);
    try {
      const unlocked = await unlockFile(fileName, bytes, password);
      if (n !== opened.current) return;
      if (unlocked === 'password') {
        setWrongPassword(true);
        // Back to the field, its text selected, for another try.
        setOpening(false);
        requestAnimationFrame(() => passwordField.current?.select());
        return;
      }
      setLocked(null);
      setPassword('');
      const made = unlocked ?? bytes;
      await begin(
        n,
        made,
        fileName,
        `Opened ${fileName} and removed its password`,
        [{ name: fileName, bytes: made }],
        unlocked ? PASSWORD_OFF : undefined,
      );
    } catch (err) {
      if (n === opened.current) setOpenError(toOpError(err).message);
    } finally {
      if (n === opened.current) setOpening(false);
    }
  };

  /**
   * Show the file as version 1, then check each PDF that made it (R2). `sources` are what entered
   * the session: the files opened, or Unlock's output for a protected one.
   */
  const begin = async (
    n: number,
    bytes: Uint8Array,
    fileName: string,
    summary: string,
    sources: { name: string; bytes: Uint8Array | ArrayBuffer }[],
    unlocked?: string,
  ) => {
    if (n !== opened.current) return;
    setName(fileName);
    setRemovable({ ok: null, reason: '' });
    setHistory(start(bytes, fileName, summary, unlocked));
    setOpening(false);
    {
      let next: Removability = { ok: true, reason: '' };
      for (const src of sources) {
        let ok: boolean;
        try {
          ok = await readersAgree(src.bytes);
        } catch {
          next = {
            ok: false,
            reason: sources.length > 1 ? uncheckedFor(src.name) : REMOVAL_UNCHECKED,
          };
          break;
        }
        if (!ok) {
          next = { ok: false, reason: sources.length > 1 ? removalOffFor(src.name) : REMOVAL_OFF };
          break;
        }
      }
      // A file added meanwhile may already have turned removal off: that stays.
      if (n === opened.current) setRemovable((prev) => (prev.ok === false ? prev : next));
    }
  };

  /** The open file can be read. One that couldn't be must not cost the result handed over. */
  const onReadable = useCallback(() => {
    if (!handedIsOpen.current) setHanded(null);
  }, []);

  // Files picked on the home page, or another tool's result, open straight away. In a microtask,
  // so StrictMode's first, discarded mount doesn't take it.
  useEffect(() => {
    let live = true;
    queueMicrotask(() => {
      if (!live) return;
      const given = takeForWorkspace();
      if (given) void open(given.files, given.result);
    });
    return () => {
      live = false;
    };
    // Once, when the page opens.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  return (
    <ErrorBoundary>
      {history ? (
        <Desk
          name={name}
          history={history}
          setHistory={setHistory}
          removable={removable}
          onRefused={(reason) => setRemovable({ ok: false, reason })}
          leftOut={refused}
          onLeftOutSeen={() => setRefused([])}
          onlyCopy={onlyCopy}
          onReadable={onReadable}
          onClose={() => {
            opened.current++;
            setRefused([]);
            setHistory(null);
          }}
        />
      ) : (
        <div className="workspace-empty">
          <h1>Workspace</h1>
          <p className="lede">
            Open one PDF and keep it open while you use several tools on it. Undo any step, then
            download once at the end.
          </p>
          <p className="privacy-note">
            <Icon name="lock" size={18} /> Your files stay on this device. Nothing is uploaded.
          </p>
          <section className="sheet" ref={drop}>
            <OpenPdfDrop onFiles={(files) => void open(files)} />
            {locked && (
              <form
                className="stack ws-unlock"
                aria-labelledby="ws-unlock-title"
                onSubmit={(e) => {
                  e.preventDefault();
                  void unlock();
                }}
              >
                <h2 id="ws-unlock-title">{locked.name} has a password</h2>
                <p className="hint">
                  Enter it to open the PDF here. The copy you work on has no password; to keep one,
                  use Add password before you download. Paperhold can’t crack passwords.
                </p>
                <label className="field">
                  <span>Password</span>
                  <input
                    ref={passwordField}
                    type="password"
                    // The PDF's password, not one for this site: no offer to save it.
                    autoComplete="off"
                    value={password}
                    // Read-only rather than disabled while checking, so focus stays here.
                    readOnly={opening}
                    aria-invalid={wrongPassword || undefined}
                    aria-describedby={wrongPassword ? 'ws-unlock-wrong' : undefined}
                    onChange={(e) => {
                      setPassword(e.target.value);
                      setWrongPassword(false);
                    }}
                    // The form appears after a file is chosen: the password is what comes next.
                    autoFocus
                  />
                </label>
                {wrongPassword && (
                  <p id="ws-unlock-wrong" className="stamp stamp-error" role="alert">
                    <Icon name="alert" />
                    <span>That password is not correct for this PDF.</span>
                  </p>
                )}
                <div className="row">
                  <button type="submit" className="button button-primary" disabled={opening}>
                    Open
                  </button>
                  <button
                    type="button"
                    className="button"
                    disabled={opening}
                    onClick={() => {
                      opened.current++;
                      setLocked(null);
                      setPassword('');
                      setRefused([]);
                      setOpening(false);
                      requestAnimationFrame(() =>
                        drop.current?.querySelector<HTMLElement>('input, button')?.focus(),
                      );
                    }}
                  >
                    Choose another file
                  </button>
                </div>
              </form>
            )}
            {handed && !opening && <HandedFile file={handed} />}
            {/* Mounted before it says anything, so the words are read out. */}
            <p className="hint" role="status">
              {opening ? 'Opening…' : ''}
            </p>
            {openError && (
              <p className="stamp stamp-error" role="alert">
                <Icon name="alert" />
                <span>{openError}</span>
              </p>
            )}
            {refused.length > 0 && (
              <ul className="refused" role="alert">
                {refused.map((r, i) => (
                  <li key={i}>{r.said}</li>
                ))}
              </ul>
            )}
          </section>
        </div>
      )}
    </ErrorBoundary>
  );
}

interface DeskProps {
  name: string;
  history: History;
  setHistory: (update: (h: History | null) => History | null) => void;
  removable: Removability;
  /** A PDF added to the open one fails the readers' check (R2). */
  onRefused: (reason: string) => void;
  /** Files chosen with the open one that didn't open, each with the reason. */
  leftOut: LeftOut[];
  onLeftOutSeen: () => void;
  /** The file as opened is nowhere on the device. */
  onlyCopy: boolean;
  /** Its pages are shown, so it opened. Must be stable. */
  onReadable: () => void;
  onClose: () => void;
}

/** The workspace with a file open: pages on the left, tools and download on the right. */
function Desk({
  name,
  history,
  setHistory,
  removable,
  onRefused,
  leftOut,
  onLeftOutSeen,
  onlyCopy,
  onReadable,
  onClose,
}: DeskProps) {
  useMarkFileOpen();
  const version = current(history);
  const file = useMemo(
    () => new File([version.bytes as Uint8Array<ArrayBuffer>], name, { type: 'application/pdf' }),
    [version, name],
  );
  const thumbs = useThumbnails(file, PAGE_WIDTH, true);
  const readable = thumbs.pageCount !== null;
  useEffect(() => {
    if (readable) onReadable();
  }, [readable, onReadable]);
  // The pages shown are an earlier version's while the new one draws.
  const fresh = thumbs.current === true;
  const [chosen, setChosen] = useState<PanelTool | null>(null);
  // The person signing saw the final document, so nothing changes it afterwards.
  const closedBySignature = !!version.signed && !!chosen && !AFTER_SIGNING.includes(chosen);
  // The editor is for one version. After a change it stays, locked, until the new version is
  // drawn, so what was added doesn't blink off the page; then a new one takes its place.
  const [editorFor, setEditorFor] = useState<{ version: typeof version | null; n: number }>({
    version,
    n: 0,
  });
  if (fresh && editorFor.version !== version) setEditorFor({ version, n: editorFor.n + 1 });
  // Tagged with the editor that reported it: a new editor starts with none, not the last one's.
  const [editState, setEditState] = useState({ n: 0, state: NO_EDITS });
  // Stable for one editor, so its report effect doesn't run on every render; and a report that
  // changes nothing keeps the same state, so nothing renders again.
  const editorN = editorFor.n;
  const onEditState = useCallback(
    (state: EditState) =>
      setEditState((prev) =>
        prev.n === editorN &&
        prev.state.count === state.count &&
        prev.state.canUndo === state.canUndo &&
        prev.state.canRedo === state.canRedo &&
        prev.state.ready === state.ready
          ? prev
          : { n: editorN, state },
      ),
    [editorN],
  );
  const editActions = useRef<EditActions>(null);
  const [editSlot, setEditSlot] = useState<HTMLDivElement | null>(null);
  /** Edits not applied yet, on this version. */
  const edits =
    editorFor.version === version && editState.n === editorFor.n ? editState.state : NO_EDITS;
  // They sit at places on these pages, so nothing may change the pages under them.
  const closedByEdits = edits.count > 0 && !!chosen && !WITH_EDITS.includes(chosen);

  // Organize's arrangement belongs to the version it was made on.
  const [arranged, setArranged] = useState<{ version: typeof version; items: PageItem[] } | null>(
    null,
  );
  const items =
    arranged?.version === version ? arranged.items : naturalOrder(thumbs.pageCount ?? 0);
  const arrange = (next: PageItem[]) => setArranged({ version, items: next });
  const rearranged =
    thumbs.pageCount !== null &&
    (items.length !== thumbs.pageCount || items.some((it, i) => it.index !== i || it.rotate));
  // A change to these pages would leave the new order behind: it is applied or reset first.
  const closedByOrder = rearranged && !!chosen && !WITH_ORDER.includes(chosen);

  const tool = closedBySignature || closedByEdits || closedByOrder ? null : chosen;
  /** Nothing moves to another version while something made on this one waits. */
  const pinned = edits.count > 0 || rearranged;
  const editorOpen = tool === '/edit' || edits.count > 0;
  const [job, setJob] = useState<{ label: string; progress: number | null } | null>(null);
  const [error, setError] = useState<OpError | null>(null);
  const [announce, setAnnounce] = useState('');
  // The last file Split or PDF to images made, said in its panel.
  const [exported, setExported] = useState<{
    version: typeof version;
    tool: PanelTool | null;
    name: string;
    size: number;
  } | null>(null);
  const controller = useRef<AbortController | null>(null);

  const watermark = useWatermarkOptions(meta('/watermark'));
  const numbers = usePageNumberOptions(meta('/page-numbers'));
  const compress = useCompressOptions(meta('/compress'));
  const ocr = useOcrOptions(meta('/ocr'), job !== null);
  const protect = useProtectOptions();
  /** Protect's settings as they are: a file made with others is not the download asked for. */
  const lockKey = protect.ready
    ? JSON.stringify(protect.args)
    : protect.started
      ? 'unfinished'
      : '';
  const splitting = useSplitOptions(meta('/split'), thumbs.pageCount);
  const images = useImageOptions(meta('/pdf-to-images'));
  /** The settings a file made in the open panel has. */
  const settingsKey =
    tool === '/split'
      ? JSON.stringify(splitting.mode)
      : tool === '/pdf-to-images'
        ? JSON.stringify(images.settings)
        : '';

  // The history as it is now, for work that finishes later.
  const latest = useRef(history);
  useLayoutEffect(() => {
    latest.current = history;
  }, [history]);

  useEffect(() => () => controller.current?.abort(), []);

  // Applying edits takes the focused button away with the old editor: carry on from the panel.
  const panelSection = useRef<HTMLElement>(null);
  const editorTurn = editorFor.n;
  useEffect(() => {
    if (editorTurn > 0 && document.activeElement === document.body)
      panelSection.current?.focus({ preventScroll: true });
  }, [editorTurn]);

  // Where the desk starts on the page, so it can fill the window below that.
  const desk = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const el = desk.current;
    if (!el) return;
    let last = '';
    const measure = () => {
      const top = `${el.getBoundingClientRect().top + window.scrollY}px`;
      if (top !== last) el.style.setProperty('--ws-top', (last = top));
    };
    measure();
    window.addEventListener('resize', measure);
    // Something new above it, like the update banner, makes the page or its main part another
    // size. In the next frame, as the desk's own height follows.
    let frame = 0;
    const above = new ResizeObserver(() => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(measure);
    });
    above.observe(document.body);
    const main = el.closest('main');
    if (main) above.observe(main);
    return () => {
      window.removeEventListener('resize', measure);
      above.disconnect();
      cancelAnimationFrame(frame);
    };
  }, []);

  /** Run one op on the worker pool against the current version. */
  const apply = <K extends OpName>(
    op: K,
    args: Omit<OpArgs[K], 'file'>,
    summary: string,
    onDone?: () => void,
  ) =>
    applyWith(
      summary,
      (signal, onProgress) => {
        // The worker takes the buffer it is given: send a copy and keep the version.
        const bytes = version.bytes.slice().buffer;
        return pool().run(op, { ...args, file: { name, bytes } } as OpArgs[K], {
          transfer: [bytes],
          signal,
          onProgress,
        });
      },
      { onDone },
    );

  /** Run a change and keep its result as the new version. */
  const applyWith = (
    summary: string,
    task: Task,
    {
      signed = false,
      covers = false,
      removes = false,
      inserts = false,
      onDone,
    }: {
      signed?: boolean;
      covers?: boolean;
      removes?: boolean;
      /** Pages from elsewhere are added. */
      inserts?: boolean;
      onDone?: ((data: unknown) => void) | undefined;
    } = {},
  ) =>
    runJob(summary, task, (result, data) => {
      // Nothing can change the version while a job runs. If something did, these bytes don't
      // follow from it, and its history (what was removed, signed) wouldn't be theirs.
      if (current(latest.current) !== version) throw new PdfToolsError('internal', STALE_RESULT);
      const before = version.bytes.byteLength;
      const saved = data as (Partial<EditResult> & { check?: RemovalCheck }) | undefined;
      const notes = [
        coverNote(saved?.coveredAnnotations ?? 0),
        removes && saved?.check ? removalNote(saved.check) : undefined,
      ].filter((n) => n !== undefined);
      setHistory(
        (h) =>
          h &&
          push(h, version, {
            bytes: result.bytes,
            summary,
            signed: signed || !!version.signed,
            covers: covers || !!version.covers,
            addedPages: (inserts && !!version.removed) || !!version.addedPages,
            note: notes.length > 0 ? notes.join(' ') : undefined,
            removed: removedAfter(version.removed, removes ? (saved?.check?.phrases ?? []) : null),
          }),
      );
      setArranged(null);
      setAnnounce(
        `${summary}: applied. ${formatBytes(before)} to ${formatBytes(result.bytes.byteLength)}.`,
      );
      // After the announcement, so what it adds is read out with it.
      onDone?.(data);
    });

  /**
   * Make a file from the current version and save it. The open document stays as it is. When
   * the checks before a download (`checked`) found removed words, the file waits for a second
   * choice instead.
   */
  const exportWith = (label: string, task: Task, where: Held['where'] = 'panel') =>
    runJob(label, task, (result, data) => {
      const found = (data as { found?: Found } | undefined)?.found;
      if (found && (found.remaining.length > 0 || found.truncated)) {
        setHeld({ version, where, tool, result, found, lock: lockKey, settings: settingsKey });
        setAnnounce(
          again(
            found.remaining.length > 0
              ? 'The same words can still be read in the file. Read the warning first.'
              : `Only the first ${SEARCH_PAGES} pages were searched. Read the warning first.`,
          ),
        );
        return;
      }
      deliver(result);
    });
  const deliver = (result: OutputFile) => {
    save(new Blob([result.bytes as Uint8Array<ArrayBuffer>], { type: result.mime }), result.name);
    setExported({ version, tool, name: result.name, size: result.bytes.byteLength });
    setHeld(null);
    setAnnounce(`Downloaded ${result.name}.`);
  };
  /** A file found to hold removed words, waiting for "Download anyway". */
  const [held, setHeld] = useState<Held | null>(null);
  // The held file was made with the password, ranges or format set then: once they change, it is
  // not the file asked for any more.
  const holding =
    held?.version === version &&
    held.lock === lockKey &&
    (held.where === 'download' || (held.tool === tool && held.settings === settingsKey))
      ? held
      : null;

  /**
   * The checks before any download once a removal is in the history (R4), on exactly the bytes
   * to be offered: they must pass the readers' check, and are searched for the removed phrases.
   */
  const checked = async (
    parts: { name: string; bytes: Uint8Array }[],
    signal: AbortSignal,
    onProgress: (f: number) => void,
  ): Promise<Found | undefined> => {
    const removed = version.removed;
    if (!removed) return undefined;
    const { findCopies } = await import('../lib/existingText.ts');
    const found: Found = { remaining: [], truncated: false };
    for (const [i, part] of parts.entries()) {
      if (!(await readersAgree(part.bytes, signal)))
        throw new PdfToolsError('internal', EXPORT_TWO_WAYS);
      const check = await findCopies(part.bytes, removed, {
        signal,
        onProgress: (f) => onProgress((i + f) / parts.length),
      });
      found.truncated ||= check.truncated;
      // Pages are counted in the part; with several parts, say which.
      for (const r of check.remaining) {
        found.remaining.push(parts.length > 1 ? { ...r, file: part.name } : r);
      }
    }
    return found;
  };

  /** One job at a time, with progress and Cancel. `finish` gets the one file it made. */
  async function runJob(
    label: string,
    task: Task,
    finish: (result: OutputFile, data: unknown) => void,
  ) {
    if (controller.current) return;
    const ctl = new AbortController();
    controller.current = ctl;
    setError(null);
    setExported(null);
    setHeld(null);
    setJob({ label, progress: null });
    const endBusy = startBusy();
    try {
      const out = await task(ctl.signal, (progress) => {
        if (!ctl.signal.aborted) setJob({ label, progress });
      });
      if (ctl.signal.aborted) throw new PdfToolsError('cancelled');
      const [result] = out.files;
      if (!result || out.files.length !== 1) throw new PdfToolsError('internal');
      finish(result, out.data);
    } catch (err) {
      const e = toOpError(err);
      // Once cancelled, whatever went wrong after that is about work nobody is waiting for.
      if (!ctl.signal.aborted && e.code !== 'cancelled') setError(e);
    } finally {
      endBusy();
      if (controller.current === ctl) controller.current = null;
      setJob(null);
    }
  }

  const busy = job !== null;
  const applyButton = (props: { disabled: boolean; onClick: () => void }) => (
    <ApplyButton busy={busy} {...props} />
  );
  const signing = useSignTool({
    open: tool === '/sign',
    version,
    pageCount: thumbs.pageCount ?? 0,
    fresh,
    busy,
    apply: (image, placements, summary) =>
      void applyWith(
        summary,
        async (signal, onProgress) => {
          const picture = await image.arrayBuffer();
          const bytes = version.bytes.slice().buffer;
          return pool().run(
            'sign',
            { file: { name, bytes }, image: picture, placements },
            { transfer: [bytes, picture], signal, onProgress },
          );
        },
        { signed: true },
      ),
    applyButton,
  });
  const insert = (summary: string, task: Task, onDone: (data: unknown) => void) =>
    void applyWith(summary, task, { inserts: true, onDone });
  /** Removal goes off for a file that joined (R2): said at once, and shown in the panel. */
  const refuse = (file: string, unchecked: boolean) => {
    const reason = refusalFor(file, unchecked);
    onRefused(reason);
    setAnnounce((was) => `${was} ${reason}`);
  };
  const merging = useInsertTool({
    kind: 'pdfs',
    open: tool === '/merge',
    version,
    name,
    fresh,
    busy,
    apply: insert,
    onRefused: refuse,
    applyButton,
  });
  const pictures = useInsertTool({
    kind: 'images',
    open: tool === '/images-to-pdf',
    version,
    name,
    fresh,
    busy,
    apply: insert,
    onRefused: refuse,
    applyButton,
  });
  const form = useFormTool({
    open: tool === '/fill-form',
    version,
    name,
    fresh,
    busy,
    apply: (values, flatten, summary, onDone) =>
      void apply('fillForm', { values, flatten }, summary, onDone),
    applyButton,
  });

  // What was started but is not in the document, and so not in the download.
  const unapplied = [
    edits.count > 0 && 'the new edits',
    form.pending && (form.stranded ? 'form answers whose fields are gone' : 'form answers'),
    merging.pending && 'the PDFs to add',
    pictures.pending && 'the images to add',
    signing.pending && 'the signature',
    rearranged && 'the new page order',
  ].filter((x) => x !== false);

  // Leaving closes the file, and loses the versions and anything not applied: ask first.
  const pending =
    form.pending ||
    signing.pending ||
    merging.pending ||
    pictures.pending ||
    rearranged ||
    edits.count > 0;
  const unsaved = history.versions.length > 1 || pending;
  const leaveMessage = unsaved ? LEAVE_MESSAGE : onlyCopy ? LEAVE_ONLY_COPY : LEAVE_UNCHANGED;
  useEffect(() => setLeaveGuard(() => leaveMessage), [leaveMessage]);
  // Closing or reloading the tab asks only when there are changes.
  useEffect(() => {
    if (!unsaved) return;
    const onBeforeUnload = (e: BeforeUnloadEvent) => {
      e.preventDefault();
      e.returnValue = ''; // older browsers prompt only when this is set
    };
    window.addEventListener('beforeunload', onBeforeUnload);
    return () => window.removeEventListener('beforeunload', onBeforeUnload);
  }, [unsaved]);
  const close = () => {
    const question = LEAVE_MESSAGE.replace('Leave the workspace', 'Close this file');
    if (!unsaved || window.confirm(question)) onClose();
  };

  const move = (update: (h: History) => History, said: string) => {
    setError(null);
    setHistory((h) => h && update(h));
    setAnnounce(said);
  };

  // One Undo for both: the edits not applied yet, one by one, then the applied changes.
  const editUndo = tool === '/edit' && edits.canUndo;
  const editRedo = tool === '/edit' && edits.canRedo;

  const save = (blob: Blob, as = downloadName(name, history)) => {
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = as;
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 60_000);
  };

  // A password is added to the download only, never to a version: the preview can't open an
  // encrypted file, and nothing after it could change the document.
  const [locking, setLocking] = useState(false);
  const download = async () => {
    if (version.removed) {
      void exportWith(
        'Checking the file',
        async (signal, onProgress) => {
          const found = await checked([{ name, bytes: version.bytes }], signal, (f) =>
            onProgress(protect.ready ? f * 0.8 : f),
          );
          // The password goes on last: the checks need to read the file (plan 4.5).
          let bytes = version.bytes;
          if (protect.ready) {
            const copy = version.bytes.slice().buffer;
            const out = await pool().run(
              'protect',
              { ...protect.args, file: { name, bytes: copy } },
              { transfer: [copy], signal },
            );
            bytes = out.files[0]!.bytes;
          }
          return {
            files: [{ name: downloadName(name, history), mime: 'application/pdf', bytes }],
            data: { found },
          };
        },
        'download',
      );
      return;
    }
    if (!protect.ready) return save(file);
    setLocking(true);
    setError(null);
    const endBusy = startBusy();
    try {
      const bytes = version.bytes.slice().buffer;
      const out = await pool().run(
        'protect',
        { ...protect.args, file: { name, bytes } },
        { transfer: [bytes] },
      );
      const [result] = out.files;
      if (!result) throw new PdfToolsError('internal');
      save(new Blob([result.bytes as Uint8Array<ArrayBuffer>], { type: 'application/pdf' }));
      setAnnounce('Download ready, with a password.');
    } catch (err) {
      setError(toOpError(err));
    } finally {
      endBusy();
      setLocking(false);
    }
  };
  const passwordBlocks = protect.started && !protect.ready;

  const canApplyOrder = !busy && fresh && rearranged && items.length > 0;
  const applyOrder = () =>
    void apply(
      'organize',
      { pages: items.map(({ index, rotate }) => ({ index, rotate })) },
      describeArrangement(items, thumbs.pageCount ?? 0),
    );

  /** Why a tool can't be used now, or null. The first reason is the one its panel gives. */
  const lockOn = (path: PanelTool): string | null =>
    version.signed && !AFTER_SIGNING.includes(path)
      ? SIGNED_LOCK
      : edits.count > 0 && !WITH_EDITS.includes(path)
        ? EDITS_LOCK
        : rearranged && !WITH_ORDER.includes(path)
          ? ORDER_LOCK
          : null;
  // The same for every closed tool: edits and a new order can't both wait.
  const lock = version.signed ? SIGNED_LOCK : edits.count > 0 ? EDITS_LOCK : ORDER_LOCK;

  // Narrow or short screens: the list of tools is open again, with a tool chosen.
  const [choosing, setChoosing] = useState(false);
  const toolsNav = useRef<HTMLElement>(null);
  const choose = (path: PanelTool, button: HTMLElement) => {
    setError(null);
    // Chosen again it closes, except from the list opened by Change tool: there it is kept.
    const next = chosen === path && !choosing ? null : path;
    setChosen(next);
    setChoosing(false);
    // The panel says why a tool is closed; say it out loud too.
    const why = next && lockOn(next);
    if (why) setAnnounce(again(why));
    // Not when Sign was open already: its signature may have been put on another page.
    if (path === '/sign' && chosen !== '/sign') signing.toPageInView();
    requestAnimationFrame(() => {
      // Still shown: a screen with room for the list, where nothing moved.
      if (button.offsetParent !== null) return;
      panelSection.current?.focus({ preventScroll: true });
      if ((toolsNav.current?.getBoundingClientRect().top ?? 0) < 0)
        toolsNav.current?.scrollIntoView({ block: 'start' });
    });
  };

  let panel: ReactNode = null;
  if (tool === '/organize') {
    panel = (
      <>
        <p className="hint">
          Drag the pages on the left, or use the buttons under each page. {items.length} of{' '}
          {thumbs.pageCount ?? '…'} pages kept.
        </p>
        <div className="cluster">
          <button
            type="button"
            className="button button-quiet"
            disabled={busy || !fresh || thumbs.pageCount === null}
            onClick={() =>
              arrange(
                items.map((it) => ({
                  ...it,
                  rotate: ((it.rotate + 90) % 360) as PageItem['rotate'],
                })),
              )
            }
          >
            Rotate all right
          </button>
          <button
            type="button"
            className="button button-quiet"
            disabled={busy || !rearranged}
            onClick={() => setArranged(null)}
          >
            Reset
          </button>
        </div>
        <ApplyButton busy={busy} disabled={!canApplyOrder} onClick={applyOrder} />
      </>
    );
  } else if (tool === '/page-numbers') {
    panel = (
      <>
        {numbers.fields}
        <ApplyButton
          busy={busy}
          disabled={!numbers.ready}
          onClick={() => void apply('pageNumbers', numbers.args, numbers.summary)}
        />
      </>
    );
  } else if (tool === '/watermark') {
    panel = (
      <>
        {watermark.fields}
        <ApplyButton
          busy={busy}
          disabled={!watermark.ready}
          onClick={() => void apply('watermark', watermark.args, watermark.summary)}
        />
      </>
    );
  } else if (tool === '/ocr') {
    panel = (
      <>
        <p className="hint">
          Reads the words in scanned pages and adds them as invisible text, so the PDF can be
          searched and copied from. The pages look the same.
        </p>
        {ocr.fields}
        <ApplyButton
          busy={busy}
          disabled={!ocr.ready}
          onClick={() =>
            void applyWith(ocr.summary, (signal, onProgress) =>
              makeSearchable(file, ocr.languages, signal, (p) => onProgress(p.fraction)),
            )
          }
        />
      </>
    );
  } else if (tool === '/protect') {
    panel = (
      <>
        <p className="hint">
          The password is added when you download. Until then the PDF here stays open, so you can
          keep changing it.
        </p>
        {/* A download being made has the password as it was: no changing it meanwhile. */}
        <div inert={busy}>{protect.fields}</div>
      </>
    );
  } else if (tool === '/compress') {
    panel = (
      <>
        {compress.fields}
        <ApplyButton
          busy={busy}
          disabled={!compress.ready}
          onClick={() => void apply('compress', compress.args, compress.summary)}
        />
      </>
    );
  }

  if (tool === '/split' || tool === '/pdf-to-images') {
    const isSplit = tool === '/split';
    // Named after the download, so files made from an edited PDF say so.
    const from = downloadName(name, history);
    panel = (
      <>
        <p className="hint">
          {isSplit
            ? 'Makes new PDFs from the one open here, with the changes you applied.'
            : 'Saves pages as pictures, with the changes you applied.'}{' '}
          Several files download as one zip. The open PDF stays as it is.
        </p>
        {/* As in Protect: a file being made has the settings as they were. */}
        <div className="ws-panel-part" inert={busy}>
          {isSplit ? splitting.fields : images.fields}
        </div>
        {unapplied.length > 0 && (
          <p className="hint">These files won’t have {unapplied.join(' or ')} until you Apply.</p>
        )}
        {protect.started && (
          <p className="hint">The password you set isn’t added to these files.</p>
        )}
        {isSplit && version.covers && (
          <p className="hint">
            A cover box only hides what is under it. The text stays in these files too.
          </p>
        )}
        {version.removed && (
          <p className="hint">
            Before they download, the files are searched again for the words you removed.
          </p>
        )}
        <ApplyButton
          busy={busy}
          disabled={!fresh || thumbs.pageCount === null || (isSplit && !splitting.ready)}
          label={isSplit ? 'Split and download' : 'Download images'}
          onClick={() =>
            void exportWith(
              isSplit ? 'Splitting' : 'Drawing the pages',
              async (signal, onProgress) => {
                const bytes = version.bytes.slice().buffer;
                const share = version.removed ? 0.5 : 1;
                const made = (f: number) => onProgress(f * share);
                const rest = (f: number) => onProgress(share + f * (1 - share));
                if (!isSplit) {
                  // Pictures have no text to search: the PDF they are drawn from is checked.
                  const found = await checked([{ name, bytes: version.bytes }], signal, made);
                  const out = await images.convert(from, bytes, signal, rest);
                  return { ...out, data: { found } };
                }
                const out = await pool().run(
                  'split',
                  { file: { name: from, bytes }, mode: splitting.mode },
                  { transfer: [bytes], signal, onProgress: made },
                );
                if (!version.removed) return out;
                const [zip] = out.files;
                const parts =
                  zip?.mime === 'application/zip'
                    ? Object.entries((await import('fflate')).unzipSync(zip.bytes)).map(
                        ([name, bytes]) => ({ name, bytes }),
                      )
                    : out.files;
                return { ...out, data: { found: await checked(parts, signal, rest) } };
              },
            )
          }
        />
        {holding?.where === 'panel' && (
          <CopiesWarning held={holding} onSave={() => deliver(holding.result)} />
        )}
        {exported?.version === version && exported.tool === tool && (
          <p className="stamp stamp-done">
            <Icon name="check" />
            <span>
              Downloaded {exported.name} ({formatBytes(exported.size)}).
            </span>
          </p>
        )}
      </>
    );
  }

  const pagesList = (
    <ol className="ws-pages" aria-label="Pages">
      {Array.from({ length: thumbs.pageCount ?? 0 }, (_, i) => (
        <li key={i} className="ws-page">
          {thumbs.urls[i] ? (
            <img
              src={thumbs.urls[i]}
              alt={`Page ${i + 1}`}
              style={{ aspectRatio: thumbs.infos[i]?.aspect }}
            />
          ) : (
            <span className="ws-page-placeholder" role="img" aria-label={`Page ${i + 1}`} />
          )}
          {signing.overlay(i)}
          {form.overlay(i)}
          <span className="ws-page-number" aria-hidden="true">
            {i + 1}
          </span>
        </li>
      ))}
    </ol>
  );
  return (
    <div className="workspace" ref={desk}>
      <h1 className="visually-hidden">Workspace: {name}</h1>
      <p className="visually-hidden" role="status">
        {announce}
      </p>

      {leftOut.length > 0 && (
        <div className="notice ws-left-out">
          <div role="alert" aria-label="Files left out">
            <ul>
              {leftOut
                .slice(0, leftOut.length > LEFT_OUT_LINES + 1 ? LEFT_OUT_LINES : undefined)
                .map((line, i) => (
                  <li key={i}>{line.said}</li>
                ))}
              {leftOut.length > LEFT_OUT_LINES + 1 && (
                <li>
                  {leftOut.slice(LEFT_OUT_LINES).reduce((sum, line) => sum + line.files, 0)} more
                  files were left out.
                </li>
              )}
            </ul>
          </div>
          <button
            type="button"
            className="button button-quiet"
            onClick={() => {
              onLeftOutSeen();
              // The button goes with the notice: carry on from the panel.
              panelSection.current?.focus({ preventScroll: true });
            }}
          >
            Dismiss
          </button>
        </div>
      )}

      <section className="ws-doc" aria-label="Document">
        <div className="ws-file">
          <span className="sheet-name">{name}</span>
          <span className="sheet-meta">
            {thumbs.pageCount === null
              ? ''
              : `${thumbs.pageCount} ${thumbs.pageCount === 1 ? 'page' : 'pages'} · `}
            {formatBytes(version.bytes.byteLength)}
            {!fresh && thumbs.pageCount !== null && ' · Updating pages…'}
          </span>
          <span className="ws-file-actions">
            <button
              type="button"
              className="button button-quiet"
              disabled={busy || !(editUndo || (!pinned && canUndo(history)))}
              onClick={() =>
                editUndo ? editActions.current?.undo() : move(undo, `Undone: ${version.summary}.`)
              }
            >
              Undo
            </button>
            <button
              type="button"
              className="button button-quiet"
              disabled={busy || !(editRedo || (!pinned && canRedo(history)))}
              onClick={() =>
                editRedo
                  ? editActions.current?.redo()
                  : move(redo, `Redone: ${history.versions[history.at + 1]?.summary ?? ''}.`)
              }
            >
              Redo
            </button>
            <button type="button" className="button button-quiet" disabled={busy} onClick={close}>
              Close file
            </button>
          </span>
        </div>
        {thumbs.error && (
          <p className="stamp stamp-error" role="alert">
            {thumbs.error.message}
          </p>
        )}
        {tool === '/organize' && thumbs.pageCount !== null ? (
          <PageGrid
            items={items}
            urls={thumbs.urls}
            label="Pages, in the new order"
            onChange={busy || !fresh ? undefined : arrange}
          />
        ) : (
          <>
            {tool !== '/edit' && pagesList}
            {editorOpen && (
              <Suspense fallback={tool === '/edit' && pagesList}>
                <Editor
                  key={editorFor.n}
                  tool={meta('/edit')}
                  embed={{
                    file,
                    thumbs,
                    shown: tool === '/edit',
                    locked: busy || !fresh || editorFor.version !== version,
                    panel: editSlot,
                    actions: editActions,
                    onState: onEditState,
                    apply: (summary, made, task) =>
                      void applyWith(summary, task, {
                        ...made,
                        // Its edits are in the document: this editor is done, even if Undo
                        // comes back to its version before the pages are drawn.
                        onDone: () => setEditorFor((e) => ({ ...e, version: null })),
                      }),
                    ApplyButton,
                    removable: removable.ok,
                    refusal: removable.reason,
                  }}
                />
              </Suspense>
            )}
          </>
        )}
      </section>

      <aside className="ws-side" aria-label="Tools">
        <nav
          className="ws-tools"
          aria-label="Choose a tool"
          ref={toolsNav}
          data-collapsed={(chosen !== null && !choosing) || undefined}
        >
          {/* Narrow or short screens only: with a tool open, the list would push the pages far down,
              or leave its settings no room. */}
          {chosen && (
            <button
              type="button"
              className="button button-quiet ws-change-tool"
              aria-expanded={choosing}
              disabled={busy}
              onClick={() => setChoosing(!choosing)}
            >
              Change tool <Icon name="chevronDown" size={16} />
            </button>
          )}
          <div className="ws-sections">
            {TOOL_SECTIONS.map(({ title, tools }, i) => (
              <div key={title} className="ws-section">
                <h2 id={`ws-section-${i}`}>{title}</h2>
                <ul aria-labelledby={`ws-section-${i}`}>
                  {tools.map(({ path, label }) => (
                    <li key={path}>
                      <button
                        type="button"
                        className="ws-tool"
                        aria-pressed={chosen === path}
                        // Closed for now, but it still opens, to say why and what to do.
                        data-closed={lockOn(path) !== null || undefined}
                        aria-describedby={lockOn(path) ? 'ws-lock' : undefined}
                        disabled={busy}
                        onClick={(e) => choose(path, e.currentTarget)}
                      >
                        <ToolIcon path={path} />
                        <span>{label}</span>
                      </button>
                    </li>
                  ))}
                </ul>
              </div>
            ))}
          </div>
          <p id="ws-lock" hidden>
            {lock}
          </p>
        </nav>

        <section
          className="ws-panel"
          ref={panelSection}
          tabIndex={-1}
          aria-label={chosen ? labelOf(chosen) : 'Tool'}
        >
          {chosen && <h2>{labelOf(chosen)}</h2>}
          {closedBySignature && <p>{SIGNED_LOCK}</p>}
          {closedByEdits && (
            <>
              <p>{EDITS_LOCK}</p>
              <div className="cluster">
                <button
                  type="button"
                  className="button button-primary"
                  disabled={busy || !edits.ready}
                  onClick={() => editActions.current?.apply()}
                >
                  Apply edits
                </button>
                <button
                  type="button"
                  className="button button-quiet"
                  disabled={busy}
                  onClick={() => setChosen('/edit')}
                >
                  Back to Edit
                </button>
              </div>
            </>
          )}
          {closedByOrder && (
            <>
              <p>{ORDER_LOCK}</p>
              <div className="cluster">
                <button
                  type="button"
                  className="button button-primary"
                  disabled={!canApplyOrder}
                  onClick={applyOrder}
                >
                  Apply page order
                </button>
                <button
                  type="button"
                  className="button button-quiet"
                  disabled={busy}
                  onClick={() => setChosen('/organize')}
                >
                  Back to Organize
                </button>
              </div>
            </>
          )}
          {tool === '/edit' && version.note && (
            <p className="notice" role="note">
              {version.note}
            </p>
          )}
          <div className="ws-edit-slot" ref={setEditSlot} />
          {panel}
          {signing.panel}
          {form.panel}
          {merging.panel}
          {pictures.panel}
          {!chosen && <p className="hint">Choose a tool above. Its settings open here.</p>}
          {(!chosen || chosen === '/merge') && removable.ok === false && (
            <p className="notice" role="note">
              {removable.reason}
            </p>
          )}
          {job && (
            <div className="run stack">
              <div className="run-line">
                <span>
                  {job.label}
                  {job.progress === null ? '…' : ` ${Math.round(job.progress * 100)}%`}
                </span>
                <button
                  type="button"
                  className="button button-quiet"
                  onClick={() => controller.current?.abort()}
                >
                  Cancel
                </button>
              </div>
              <progress
                className="progress"
                max={1}
                {...(job.progress === null ? {} : { value: job.progress })}
              />
            </div>
          )}
          {error && (
            <p className="stamp stamp-error" role="alert">
              <Icon name="alert" />
              <span>{error.message}</span>
            </p>
          )}
        </section>

        {/* Nothing to list before the first change: the open tool gets the room. */}
        {history.versions.length > 1 && (
          <details className="ws-changes">
            <summary>
              Changes <span className="sheet-meta">({history.at})</span>
            </summary>
            <ol>
              {history.versions.map((v, i) => (
                <li key={i} data-undone={i > history.at || undefined}>
                  <button
                    type="button"
                    className="ws-change"
                    aria-current={i === history.at ? 'step' : undefined}
                    disabled={busy || pinned}
                    onClick={() => move((h) => goTo(h, i), `Back to: ${v.summary}.`)}
                  >
                    {v.summary}
                    {i > history.at && <span className="visually-hidden"> (undone)</span>}
                  </button>
                </li>
              ))}
            </ol>
            {history.dropped > 0 && (
              <p className="hint">
                {history.dropped} earlier {history.dropped === 1 ? 'change' : 'changes'} can’t be
                undone separately any more, to save memory.
              </p>
            )}
          </details>
        )}

        <div className="ws-download">
          <button
            type="button"
            className="button button-primary button-wide"
            disabled={busy || locking || passwordBlocks}
            onClick={() => void download()}
          >
            <Icon name="download" />{' '}
            {locking
              ? 'Adding the password…'
              : protect.ready
                ? 'Download with password'
                : 'Download PDF'}
          </button>
          {unapplied.length > 0 && (
            <p className="hint ws-unapplied">
              Not in the download yet: {unapplied.join(', ')}. Choose Apply first.
            </p>
          )}
          {version.covers && !version.removed && (
            <p className="hint ws-unapplied">
              A cover box only hides what is under it. The text stays in the file.
            </p>
          )}
          {version.removed && (
            // Plan 4.6: the short line, its disclosure and the redaction's scope go with the
            // download too.
            <div className="hint ws-unapplied">
              <p>
                Removing text takes it out of the page itself, only on the pages it was removed
                from: not other pages{version.addedPages ? ' (or pages added after it)' : ''},
                copies elsewhere in the file, form fields, comments, bookmarks, attachments or
                document properties. A cover box only hides what is under it. Neither is certified
                redaction.
              </p>
              <details className="notice-more">
                <summary>What removal does and does not reach</summary>
                <p>
                  Each removal was read back to check the text is gone from where it was, and the
                  file is searched again for the removed words before it downloads. That search can
                  miss very short or common words. Removal does not reach words in pictures (such as
                  scans), embedded graphics, form fields, comments, bookmarks, attachments, the
                  document’s properties or hidden application data, and the file’s fonts may still
                  hold the letter shapes they used. Text under a cover box can still be selected,
                  copied or found by search.
                </p>
              </details>
            </div>
          )}
          {holding?.where === 'download' && (
            <CopiesWarning held={holding} onSave={() => deliver(holding.result)} />
          )}
          {passwordBlocks && (
            <p className="hint">
              In Add password, type the same password twice or clear both fields.
            </p>
          )}
          {history.versions[0]!.unlocked && !protect.ready && (
            <p className="hint">{history.versions[0]!.unlocked}</p>
          )}
          <span className="sheet-meta">
            {downloadName(name, history)} · {formatBytes(version.bytes.byteLength)}
          </span>
        </div>
      </aside>
    </div>
  );
}

function ApplyButton({
  busy,
  disabled,
  label = 'Apply',
  onClick,
}: {
  busy: boolean;
  disabled: boolean;
  label?: string;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      className="button button-primary button-wide ws-apply"
      disabled={busy || disabled}
      onClick={onClick}
    >
      {label}
    </button>
  );
}

/** Form fields, comments and links show on top of a cover (the same words as Edit PDF). */
function coverNote(count: number): string | undefined {
  if (count === 0) return undefined;
  return count === 1
    ? 'A form field, comment or link overlaps a cover box. It still shows on top of the cover.'
    : `${count} form fields, comments or links overlap cover boxes. They still show on top of the covers.`;
}

/**
 * What the checks of a removal found, worded within ADR 0009's limit: only what the readers read
 * is checked, so it never says "gone" or "removed for certain".
 */
function removalNote(check: RemovalCheck): string {
  const checked =
    'The changed pages were read back by Paperhold and by a second PDF reader: the removed text can’t be read where it was.';
  const pages = check.remaining.map((r) => r.page);
  const searched = check.truncated
    ? ` Only the first ${SEARCH_PAGES} pages were searched for other copies of the removed words.`
    : '';
  if (pages.length === 0) return checked + searched;
  return `${checked}${searched} The same words can still be read on ${pages.length === 1 ? 'page' : 'pages'} ${pages.join(', ')}. They may be a hidden text layer (often added by OCR) or another copy: remove them there too, or check those pages before you share the file.`;
}

/** The warning when removed words can still be read in a file about to be downloaded. */
function CopiesWarning({ held, onSave }: { held: Held; onSave: () => void }) {
  const where = held.found.remaining.map((r) =>
    r.file ? `${r.file}, page ${r.page}` : `page ${r.page}`,
  );
  return (
    <div className="stack">
      {where.length > 0 && (
        <p className="stamp stamp-error" role="alert">
          <Icon name="alert" />
          <span>
            Words you removed can still be read in {held.result.name}: {where.join('; ')}. They may
            be a hidden text layer (often added by OCR), another copy, or text added since with the
            same words. Undo to the removal and take them out there too, or check those pages before
            you share the file.
          </span>
        </p>
      )}
      {held.found.truncated && (
        <p className="stamp stamp-error" role="alert">
          <Icon name="alert" />
          <span>
            Only the first {SEARCH_PAGES} pages of {held.result.name} were searched for the words
            you removed. Check the rest before you share the file.
          </span>
        </p>
      )}
      <button type="button" className="button" onClick={onSave}>
        <Icon name="download" /> Download anyway
      </button>
    </div>
  );
}

/** "Pages rearranged", "2 pages deleted, 1 turned" and so on, for the list of changes. */
export function describeArrangement(items: PageItem[], count: number): string {
  const deleted = count - items.length;
  const turned = items.filter((it) => it.rotate).length;
  const moved = items.some((it, i) => i > 0 && it.index < items[i - 1]!.index);
  const parts = [
    deleted && `${deleted} ${deleted === 1 ? 'page' : 'pages'} deleted`,
    turned && `${turned} turned`,
    moved && 'reordered',
  ].filter(Boolean);
  return `Pages: ${parts.join(', ') || 'unchanged'}`;
}
