import {
  EDIT_LIMITS,
  LINE_HEIGHT,
  listCharacters,
  shapeStroke,
  TEXT_ASCENT,
  toOpError,
  unsupportedCharacters,
  type EditItem,
  type EditResult,
  type FontFamily,
  type OpError,
} from '@pdf-tools/core';
import {
  useEffect,
  useReducer,
  useRef,
  useState,
  type KeyboardEvent,
  type PointerEvent,
  type ReactNode,
} from 'react';
import { RunPanel } from '../components/RunPanel.tsx';
import { SingleFile } from '../components/SingleFile.tsx';
import { ToolPage } from '../components/ToolPage.tsx';
import { isPdf, type PickedFile } from '../lib/files.ts';
import { urlParam } from '../lib/params.ts';
import type { PageBox, PageInfo } from '../lib/thumbnails.ts';
import { setLeaveGuard } from '../router.tsx';
import { useOperation } from '../lib/useOperation.ts';
import type { ToolMeta } from '../tools.ts';
import './Edit.css';

type Item = EditItem & { id: number };
type Kind = EditItem['kind'];
type Patch = Partial<Record<string, unknown>>;

const KINDS: { kind: Kind; label: string }[] = [
  { kind: 'text', label: 'Text' },
  { kind: 'image', label: 'Image' },
  { kind: 'rectangle', label: 'Rectangle' },
  { kind: 'ellipse', label: 'Ellipse' },
  { kind: 'line', label: 'Line' },
  { kind: 'highlight', label: 'Highlight' },
  { kind: 'cover', label: 'Cover' },
];
/** Close screen stand-ins for the standard PDF fonts, for the preview only. */
const FAMILIES = {
  sans: 'Helvetica, Arial, sans-serif',
  serif: '"Times New Roman", Times, serif',
  mono: '"Courier New", Courier, monospace',
} as const;
const labelOf = (k: Kind) => KINDS.find((x) => x.kind === k)!.label;

const LEAVE_MESSAGE =
  'You have edits that are not saved. If you leave, you will lose your changes. Continue?';

/**
 * How far to move preview text so its first baseline lands where the op puts it (TEXT_ASCENT
 * below the top), in ems. CSS puts it half the leading plus the screen font's ascent below.
 */
const shifts = new Map<string, number>();
function baselineShift(font: FontFamily, bold: boolean, italic: boolean): number {
  const key = `${font} ${bold} ${italic}`;
  let shift = shifts.get(key);
  if (shift === undefined) {
    shift = 0;
    const g = document.createElement('canvas').getContext('2d');
    if (g) {
      g.font = `${italic ? 'italic ' : ''}${bold ? '700 ' : ''}100px ${FAMILIES[font]}`;
      const m = g.measureText('Hg');
      const ascent = m.fontBoundingBoxAscent / 100;
      const descent = m.fontBoundingBoxDescent / 100;
      if (ascent > 0 && descent >= 0) {
        shift = TEXT_ASCENT[font] - ((LINE_HEIGHT - ascent - descent) / 2 + ascent);
      }
    }
    shifts.set(key, shift);
  }
  return shift;
}

const overlaps = (a: PageBox, b: PageBox) =>
  a.x < b.x + b.width && b.x < a.x + a.width && a.y < b.y + b.height && b.y < a.y + a.height;

const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));
const round = (v: number) => Math.round(v * 1000) / 1000;
const MIN = 0.01;

function withoutId(item: Item): EditItem {
  const copy: Partial<Item> = { ...item };
  delete copy.id;
  return copy as EditItem;
}

/** Short name of an item for lists, buttons and announcements. */
function describe(item: Item): string {
  if (item.kind === 'text') {
    const first = item.text.split('\n')[0]!.trim();
    return `Text “${first.length > 30 ? `${first.slice(0, 30)}…` : first}”`;
  }
  return labelOf(item.kind);
}

// ---------- Edit history ----------

interface History {
  past: Item[][];
  present: Item[];
  future: Item[][];
}
type Action =
  | { type: 'add'; item: Item }
  | { type: 'update'; id: number; patch: Patch; record: boolean }
  | { type: 'remove'; id: number }
  | { type: 'order'; id: number; to: 'front' | 'back' }
  | { type: 'checkpoint' }
  | { type: 'undo' }
  | { type: 'redo' }
  | { type: 'clear' };

const EMPTY_HISTORY: History = { past: [], present: [], future: [] };

function reducer(h: History, a: Action): History {
  const commit = (present: Item[]): History => ({
    past: [...h.past, h.present].slice(-200),
    present,
    future: [],
  });
  switch (a.type) {
    case 'add':
      return commit([...h.present, a.item]);
    case 'update': {
      const present = h.present.map((it) =>
        it.id === a.id ? ({ ...it, ...a.patch } as Item) : it,
      );
      return a.record ? commit(present) : { ...h, present };
    }
    case 'remove':
      return commit(h.present.filter((it) => it.id !== a.id));
    case 'order': {
      const item = h.present.find((it) => it.id === a.id);
      if (!item) return h;
      const rest = h.present.filter((it) => it.id !== a.id);
      return commit(a.to === 'front' ? [...rest, item] : [item, ...rest]);
    }
    case 'checkpoint':
      return commit(h.present);
    case 'undo':
      if (h.past.length === 0) return h;
      return {
        past: h.past.slice(0, -1),
        present: h.past[h.past.length - 1]!,
        future: [h.present, ...h.future],
      };
    case 'redo':
      if (h.future.length === 0) return h;
      return { past: [...h.past, h.present], present: h.future[0]!, future: h.future.slice(1) };
    case 'clear':
      return EMPTY_HISTORY;
  }
}

// ---------- Page rendering ----------

interface Rendered {
  url?: string;
  info?: PageInfo;
  annotations?: PageBox[];
  error?: OpError;
}

interface OpenDoc {
  file: File;
  pageCount: number;
  render: (n: number) => Promise<{ url: string; info: PageInfo; annotations: PageBox[] }>;
}

interface PageView {
  pageCount: number;
  url?: string | undefined;
  info?: PageInfo | undefined;
  /** Form fields, comments and links on the page: a cover does not hide them. */
  annotations: PageBox[];
  error: OpError | null;
}

/** Open the PDF once and render the page being edited, keeping each rendered page. */
function usePage(file: File | null, page: number): PageView {
  const [opened, setOpened] = useState<{ file: File; doc?: OpenDoc; error?: OpError } | null>(null);
  const [pages, setPages] = useState<{ doc: OpenDoc | null; map: Map<number, Rendered> }>({
    doc: null,
    map: new Map(),
  });
  const current = opened?.file === file ? opened : null;
  const doc = current?.doc ?? null;

  useEffect(() => {
    if (!file) return;
    let cancelled = false;
    let destroy: (() => Promise<void>) | undefined;
    const urls: string[] = [];
    (async () => {
      const { annotationBoxes, openDocument, renderThumbnail } =
        await import('../lib/thumbnails.ts');
      const o = await openDocument(await file.arrayBuffer());
      destroy = o.destroy;
      if (cancelled) return void destroy();
      setOpened({
        file,
        doc: {
          file,
          pageCount: o.doc.numPages,
          render: async (n) => {
            const r = await renderThumbnail(o.doc, n + 1, 800);
            if (cancelled) URL.revokeObjectURL(r.url);
            else urls.push(r.url);
            const annotations = await annotationBoxes(o.doc, n + 1).catch(() => []);
            return { ...r, annotations };
          },
        },
      });
    })().catch((err: unknown) => {
      if (!cancelled) setOpened({ file, error: toOpError(err) });
    });
    return () => {
      cancelled = true;
      void destroy?.();
      for (const u of urls) URL.revokeObjectURL(u);
    };
  }, [file]);

  const map = pages.doc === doc ? pages.map : null;
  const hit = map?.get(page);

  useEffect(() => {
    if (!doc || hit) return;
    let cancelled = false;
    const store = (r: Rendered) => {
      if (cancelled) {
        // The page changed while this one rendered: nothing will show it.
        if (r.url) URL.revokeObjectURL(r.url);
        return;
      }
      setPages((s) => {
        const next = new Map(s.doc === doc ? s.map : []);
        next.set(page, r);
        return { doc, map: next };
      });
    };
    doc
      .render(page)
      .then(store, () =>
        store({ error: { code: 'damaged', message: 'This page could not be shown.' } }),
      );
    return () => {
      cancelled = true;
    };
  }, [doc, page, hit]);

  return {
    pageCount: doc?.pageCount ?? 0,
    url: hit?.url,
    info: hit?.info,
    annotations: hit?.annotations ?? [],
    error: current?.error ?? hit?.error ?? null,
  };
}

// ---------- The editor ----------

interface ImageSource {
  blob: Blob;
  url: string;
  aspect: number;
}

export default function Edit({ tool }: { tool: ToolMeta }) {
  const [file, setFile] = useState<PickedFile | null>(null);
  const [page, setPage] = useState(0);
  const [history, dispatch] = useReducer(reducer, EMPTY_HISTORY);
  const [selected, setSelected] = useState<number | null>(null);
  const [images, setImages] = useState<ImageSource[]>([]);
  const [announcement, setAnnouncement] = useState('');
  const [imageError, setImageError] = useState('');
  const view = usePage(file?.file ?? null, page);
  const { state, run, cancel, reset } = useOperation('edit');
  const stage = useRef<HTMLDivElement>(null);
  const imageInput = useRef<HTMLInputElement>(null);
  const nextId = useRef(1);
  /** Next image index: taken before the image loads, so quick picks get different indexes. */
  const nextImage = useRef(0);
  /** Images added or still loading, towards EDIT_LIMITS.images. A failed pick gives its slot back. */
  const imageSlots = useRef(0);
  const imageUrls = useRef<string[]>([]);
  const drag = useRef<{
    id: number;
    mode: 'move' | 'resize';
    startX: number;
    startY: number;
    origin: Item;
    moved: boolean;
  } | null>(null);
  const firstPage = useRef(urlParam(tool, 'page'));

  const items = history.present;
  const onPage = items.filter((it) => it.page === page);
  const current = items.find((it) => it.id === selected) ?? null;
  const pageCount = view.pageCount;

  // Apply the ?page= link parameter once the page count is known.
  useEffect(() => {
    if (pageCount > 0 && firstPage.current) {
      setPage(clamp(Number(firstPage.current) - 1, 0, pageCount - 1));
      firstPage.current = undefined;
    }
  }, [pageCount]);

  // Unsaved edits: ask before the tab closes or reloads, or the app moves to another page.
  const unsaved = items.length > 0 && state.status !== 'done';
  useEffect(() => {
    if (!unsaved) return;
    const onBeforeUnload = (e: BeforeUnloadEvent) => {
      e.preventDefault();
      e.returnValue = ''; // older browsers prompt only when this is set
    };
    window.addEventListener('beforeunload', onBeforeUnload);
    const removeGuard = setLeaveGuard(() => LEAVE_MESSAGE);
    return () => {
      window.removeEventListener('beforeunload', onBeforeUnload);
      removeGuard();
    };
  }, [unsaved]);

  // Release image URLs when they are replaced or the tool closes.
  const forgetImages = () => {
    for (const u of imageUrls.current) URL.revokeObjectURL(u);
    imageUrls.current = [];
  };
  useEffect(() => forgetImages, []);

  const say = (text: string) => setAnnouncement(text);
  const focusItem = (id: number) =>
    requestAnimationFrame(() =>
      stage.current?.querySelector<HTMLElement>(`[data-item="${id}"]`)?.focus(),
    );

  const changed = () => {
    if (state.status !== 'idle') reset();
  };

  const add = (kind: Kind, image?: { index: number; aspect: number }) => {
    const id = nextId.current++;
    const base = { id, page };
    const pageAspect = view.info?.aspect ?? 1 / Math.SQRT2;
    let item: Item;
    switch (kind) {
      case 'text':
        item = {
          ...base,
          kind,
          x: 0.35,
          y: 0.45,
          text: 'Your text',
          font: 'sans',
          bold: false,
          italic: false,
          size: 14,
          color: '#000000',
        };
        break;
      case 'image': {
        const width = 0.3;
        const aspect = image?.aspect ?? 1;
        const height = clamp((width / aspect) * pageAspect, MIN, 0.9);
        item = {
          ...base,
          kind,
          x: 0.35,
          y: round(0.5 - height / 2),
          width,
          height: round(height),
          image: image?.index ?? 0,
        };
        break;
      }
      case 'rectangle':
      case 'ellipse':
        item = {
          ...base,
          kind,
          x: 0.35,
          y: 0.42,
          width: 0.3,
          height: 0.16,
          stroke: '#d32f2f',
          fill: null,
          strokeWidth: 2,
        };
        break;
      case 'line':
        item = {
          ...base,
          kind,
          x1: 0.3,
          y1: 0.5,
          x2: 0.7,
          y2: 0.5,
          stroke: '#000000',
          strokeWidth: 2,
        };
        break;
      case 'highlight':
        item = { ...base, kind, x: 0.3, y: 0.47, width: 0.4, height: 0.04, color: '#ffeb3b' };
        break;
      case 'cover':
        item = { ...base, kind, x: 0.3, y: 0.45, width: 0.4, height: 0.1, color: '#ffffff' };
        break;
    }
    dispatch({ type: 'add', item });
    setSelected(id);
    changed();
    say(`${describe(item)} added to page ${page + 1}. Use the arrow keys to move it.`);
    if (kind === 'text') {
      requestAnimationFrame(() => {
        const box = document.getElementById('edit-text');
        if (box instanceof HTMLTextAreaElement) {
          box.focus();
          box.select();
        }
      });
    } else {
      focusItem(id);
    }
  };

  const pickImage = async (f: File | undefined) => {
    setImageError('');
    if (!f) return;
    if (!/^image\/(png|jpeg)$/.test(f.type)) {
      setImageError('Choose a PNG or JPG image.');
      return;
    }
    if (imageSlots.current >= EDIT_LIMITS.images) {
      setImageError(`You can add up to ${EDIT_LIMITS.images} images.`);
      return;
    }
    imageSlots.current++;
    const index = nextImage.current++;
    const url = URL.createObjectURL(f);
    imageUrls.current.push(url);
    const aspect = await new Promise<number>((resolve) => {
      const img = new Image();
      img.onload = () => resolve(img.naturalWidth / img.naturalHeight || 1);
      img.onerror = () => resolve(0);
      img.src = url;
    });
    if (!aspect) {
      imageSlots.current--;
      URL.revokeObjectURL(url);
      setImageError('That image could not be read.');
      return;
    }
    setImages((list) => {
      const next = [...list];
      next[index] = { blob: f, url, aspect };
      return next;
    });
    add('image', { index, aspect });
  };

  const update = (id: number, patch: Patch, record = true) => {
    dispatch({ type: 'update', id, patch, record });
    changed();
  };

  const remove = (item: Item) => {
    dispatch({ type: 'remove', id: item.id });
    setSelected(null);
    changed();
    say(`${describe(item)} deleted.`);
    stage.current?.focus();
  };

  const undoRedo = (type: 'undo' | 'redo') => {
    if ((type === 'undo' ? history.past : history.future).length === 0) return;
    dispatch({ type });
    changed();
    say(type === 'undo' ? 'Undone.' : 'Redone.');
  };

  /** Move or resize by a step, in fractions of the page. */
  const nudge = (item: Item, dx: number, dy: number, resize: boolean) => {
    if (item.kind === 'line') {
      const patch = resize
        ? { x2: clamp(item.x2 + dx, 0, 1), y2: clamp(item.y2 + dy, 0, 1) }
        : {
            x1: clamp(item.x1 + dx, 0, 1),
            y1: clamp(item.y1 + dy, 0, 1),
            x2: clamp(item.x2 + dx, 0, 1),
            y2: clamp(item.y2 + dy, 0, 1),
          };
      update(item.id, patch);
    } else if (item.kind === 'text') {
      if (resize)
        update(item.id, {
          size: clamp(
            item.size + (dx + dy > 0 ? 1 : -1),
            EDIT_LIMITS.minFontSize,
            EDIT_LIMITS.maxFontSize,
          ),
        });
      else
        update(item.id, {
          x: round(clamp(item.x + dx, 0, 0.99)),
          y: round(clamp(item.y + dy, 0, 0.99)),
        });
    } else if (resize) {
      update(item.id, {
        width: round(clamp(item.width + dx, MIN, 1 - item.x)),
        height: round(clamp(item.height + dy, MIN, 1 - item.y)),
      });
    } else {
      update(item.id, {
        x: round(clamp(item.x + dx, 0, 1 - item.width)),
        y: round(clamp(item.y + dy, 0, 1 - item.height)),
      });
    }
  };

  const onItemKeyDown = (e: KeyboardEvent<HTMLElement>, item: Item) => {
    const step = e.shiftKey ? 0.05 : 0.005;
    const arrows: Record<string, [number, number]> = {
      ArrowLeft: [-step, 0],
      ArrowRight: [step, 0],
      ArrowUp: [0, -step],
      ArrowDown: [0, step],
    };
    const d = arrows[e.key];
    if (d) {
      e.preventDefault();
      e.stopPropagation();
      nudge(item, d[0], d[1], e.altKey);
    } else if (e.key === 'Delete' || e.key === 'Backspace') {
      e.preventDefault();
      remove(item);
    } else if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      document.querySelector<HTMLElement>('#edit-properties :is(input, textarea, select)')?.focus();
    } else if (e.key === 'Escape') {
      setSelected(null);
    }
  };

  const onEditorKeyDown = (e: KeyboardEvent<HTMLElement>) => {
    const target = e.target as HTMLElement;
    if (target.matches('input, textarea, select')) return; // keep native undo in fields
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'z') {
      e.preventDefault();
      undoRedo(e.shiftKey ? 'redo' : 'undo');
    } else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'y') {
      e.preventDefault();
      undoRedo('redo');
    }
  };

  // Pointer: drag to move, drag the corner handle to resize.
  const onPointerDown = (e: PointerEvent<HTMLElement>, item: Item, mode: 'move' | 'resize') => {
    if (e.button !== 0) return;
    e.stopPropagation();
    e.currentTarget.setPointerCapture(e.pointerId);
    setSelected(item.id);
    drag.current = {
      id: item.id,
      mode,
      startX: e.clientX,
      startY: e.clientY,
      origin: item,
      moved: false,
    };
  };
  const onPointerMove = (e: PointerEvent<HTMLElement>) => {
    const d = drag.current;
    const r = stage.current?.getBoundingClientRect();
    if (!d || !r) return;
    const dx = (e.clientX - d.startX) / r.width;
    const dy = (e.clientY - d.startY) / r.height;
    if (!d.moved) {
      if (Math.abs(e.clientX - d.startX) + Math.abs(e.clientY - d.startY) < 3) return;
      d.moved = true;
      dispatch({ type: 'checkpoint' });
      changed();
    }
    const o = d.origin;
    let patch: Patch;
    if (o.kind === 'line') {
      patch =
        d.mode === 'resize'
          ? { x2: round(clamp(o.x2 + dx, 0, 1)), y2: round(clamp(o.y2 + dy, 0, 1)) }
          : {
              x1: round(clamp(o.x1 + dx, 0, 1)),
              y1: round(clamp(o.y1 + dy, 0, 1)),
              x2: round(clamp(o.x2 + dx, 0, 1)),
              y2: round(clamp(o.y2 + dy, 0, 1)),
            };
    } else if (o.kind === 'text') {
      patch = { x: round(clamp(o.x + dx, 0, 0.99)), y: round(clamp(o.y + dy, 0, 0.99)) };
    } else if (d.mode === 'resize') {
      patch = {
        width: round(clamp(o.width + dx, MIN, 1 - o.x)),
        height: round(clamp(o.height + dy, MIN, 1 - o.y)),
      };
    } else {
      patch = {
        x: round(clamp(o.x + dx, 0, 1 - o.width)),
        y: round(clamp(o.y + dy, 0, 1 - o.height)),
      };
    }
    dispatch({ type: 'update', id: d.id, patch, record: false });
  };
  const endDrag = () => {
    drag.current = null;
  };

  const go = () =>
    run(async () => {
      const bytes = await file!.file.arrayBuffer();
      // Send only the images still in use, renumbered.
      const used = [...new Set(items.flatMap((it) => (it.kind === 'image' ? [it.image] : [])))];
      const buffers = await Promise.all(used.map((i) => images[i]!.blob.arrayBuffer()));
      const edits: EditItem[] = items
        .map(withoutId)
        .map((it) => (it.kind === 'image' ? { ...it, image: used.indexOf(it.image) } : it));
      return {
        args: { file: { name: file!.file.name, bytes }, images: buffers, edits },
        transfer: [bytes, ...buffers],
      };
    });

  const otherPages = items.length - onPage.length;
  const badText = items.find(
    (it) => it.kind === 'text' && unsupportedCharacters(it.text).length > 0,
  );
  const covering = (item: Item) =>
    item.kind === 'cover' && item.page === page && view.annotations.some((a) => overlaps(a, item));
  const coveredAfterSave =
    state.status === 'done' ? ((state.data as EditResult | undefined)?.coveredAnnotations ?? 0) : 0;
  const ptWidth = view.info?.width ?? 612;
  const ptHeight = view.info?.height ?? 792;

  return (
    <ToolPage
      tool={tool}
      notice="Edits are added on top of the page. A cover box hides page content under it but does not remove it: hidden text can still be selected, copied or found by search. It does not hide form fields, comments or links, which show on top. This is not a redaction tool."
    >
      <section className="sheet edit-wide" aria-labelledby="step-file">
        <h2 id="step-file">1. Choose a PDF</h2>
        <SingleFile
          accept={tool.accept}
          isAccepted={isPdf}
          label="Choose a PDF or drop it here"
          hint="Then add text, images and shapes, and place them with the mouse or the keyboard."
          file={file}
          onChange={(f) => {
            setFile(f);
            setPage(0);
            setSelected(null);
            dispatch({ type: 'clear' });
            setImages([]);
            nextImage.current = 0;
            imageSlots.current = 0;
            forgetImages();
            reset();
          }}
        />
        {view.error && (
          <p className="stamp stamp-error" role="alert">
            {view.error.message}
          </p>
        )}
      </section>

      {pageCount > 0 && (
        <section
          className="sheet edit-sheet edit-wide"
          aria-labelledby="step-edit"
          onKeyDown={onEditorKeyDown}
        >
          <h2 id="step-edit">2. Edit the pages</h2>
          <div className="edit-bar cluster">
            <div role="group" aria-label="Add to this page" className="edit-add cluster">
              {KINDS.map(({ kind, label }) => (
                <button
                  key={kind}
                  type="button"
                  className="button"
                  onClick={() => (kind === 'image' ? imageInput.current?.click() : add(kind))}
                >
                  {label}
                </button>
              ))}
              <input
                ref={imageInput}
                type="file"
                accept="image/png,image/jpeg"
                className="visually-hidden"
                tabIndex={-1}
                aria-hidden="true"
                onChange={(e) => {
                  void pickImage(e.target.files?.[0]);
                  e.currentTarget.value = '';
                }}
              />
            </div>
            <div className="edit-history cluster">
              <button
                type="button"
                className="button button-quiet"
                disabled={history.past.length === 0}
                onClick={() => undoRedo('undo')}
              >
                Undo
              </button>
              <button
                type="button"
                className="button button-quiet"
                disabled={history.future.length === 0}
                onClick={() => undoRedo('redo')}
              >
                Redo
              </button>
            </div>
          </div>
          {imageError && (
            <p className="stamp stamp-error" role="alert">
              {imageError}
            </p>
          )}

          <div className="edit-layout">
            <div className="edit-canvas">
              <div className="toolbar cluster">
                <label className="field inline-field">
                  <span>Page</span>
                  <select
                    value={page}
                    onChange={(e) => {
                      setPage(Number(e.target.value));
                      setSelected(null);
                    }}
                  >
                    {Array.from({ length: pageCount }, (_, i) => (
                      <option key={i} value={i}>
                        {i + 1} of {pageCount}
                      </option>
                    ))}
                  </select>
                </label>
              </div>
              <p className="hint" id="edit-keys">
                Select an item, then use the arrow keys to move it (hold Shift for bigger steps),
                Alt with the arrow keys to resize it, Enter to edit its settings (Escape comes back)
                and Delete to remove it. If your screen reader uses the arrow keys, pick the item in
                “Items on this page” and type its position and size in the settings instead.
              </p>
              <div
                className="edit-stage"
                ref={stage}
                tabIndex={-1}
                style={{
                  aspectRatio: String(view.info?.aspect ?? 1 / Math.SQRT2),
                  ['--pt' as string]: `calc(100cqw / ${ptWidth})`,
                }}
                onPointerDown={() => setSelected(null)}
              >
                {view.url ? (
                  <img
                    src={view.url}
                    alt={`Page ${page + 1} of ${pageCount}`}
                    className="edit-page"
                    draggable={false}
                  />
                ) : (
                  <span className="page-placeholder" />
                )}
                {onPage.map((item) => (
                  <ItemView
                    key={item.id}
                    item={item}
                    image={item.kind === 'image' ? images[item.image]?.url : undefined}
                    pagePt={{ width: ptWidth, height: ptHeight }}
                    selected={item.id === selected}
                    onFocus={() => setSelected(item.id)}
                    onKeyDown={(e) => onItemKeyDown(e, item)}
                    onPointerDown={(e, mode) => onPointerDown(e, item, mode)}
                    onPointerMove={onPointerMove}
                    onPointerUp={endDrag}
                  />
                ))}
              </div>
            </div>

            <div className="edit-side">
              <div
                id="edit-properties"
                className="edit-panel"
                onKeyDown={(e) => {
                  if (e.key === 'Escape' && current) {
                    e.preventDefault();
                    focusItem(current.id);
                  }
                }}
              >
                <h3>{current ? describe(current) : 'Settings'}</h3>
                {current ? (
                  <Properties
                    key={current.id}
                    item={current}
                    covering={covering(current)}
                    onChange={(patch, record) => update(current.id, patch, record)}
                    onCheckpoint={() => dispatch({ type: 'checkpoint' })}
                    onDelete={() => remove(current)}
                    onOrder={(to) => {
                      dispatch({ type: 'order', id: current.id, to });
                      changed();
                      say(to === 'front' ? 'Moved to front.' : 'Moved to back.');
                    }}
                  />
                ) : (
                  <p className="hint">
                    Add something with the buttons above, or select an item to change it.
                  </p>
                )}
              </div>
              <div className="edit-panel">
                <h3 id="edit-items">Items on this page</h3>
                {onPage.length === 0 ? (
                  <p className="hint">None yet.</p>
                ) : (
                  <ul className="edit-items" aria-labelledby="edit-items">
                    {onPage.map((item) => (
                      <li key={item.id} className="cluster">
                        <button
                          type="button"
                          className="edit-item-name"
                          aria-pressed={item.id === selected}
                          onClick={() => {
                            setSelected(item.id);
                            focusItem(item.id);
                          }}
                        >
                          {describe(item)}
                        </button>
                        <button
                          type="button"
                          className="button button-quiet"
                          aria-label={`Delete ${describe(item)}`}
                          onClick={() => remove(item)}
                        >
                          Delete
                        </button>
                      </li>
                    ))}
                  </ul>
                )}
                {otherPages > 0 && (
                  <p className="hint">
                    {otherPages} {otherPages === 1 ? 'item' : 'items'} on other pages.
                  </p>
                )}
              </div>
            </div>
          </div>
          <p className="visually-hidden" role="status" aria-live="polite">
            {announcement}
          </p>
        </section>
      )}

      {pageCount > 0 && (
        <section className="sheet edit-wide" aria-labelledby="step-save">
          <h2 id="step-save">3. Save</h2>
          <RunPanel state={state} busyLabel="Saving" onCancel={cancel} onReset={reset}>
            <button
              type="button"
              className="button button-primary button-wide"
              disabled={items.length === 0 || badText !== undefined}
              onClick={go}
            >
              Save edited PDF
            </button>
            {items.length === 0 && <p className="hint">Add at least one item first.</p>}
            {badText && (
              <p className="hint">
                Change the text on page {badText.page + 1} first: it has characters the standard PDF
                fonts cannot show.
              </p>
            )}
          </RunPanel>
          {coveredAfterSave > 0 && (
            <p className="notice" role="note">
              {coveredAfterSave === 1
                ? 'A form field, comment or link overlaps a cover box. It still shows on top of the cover in the saved PDF.'
                : `${coveredAfterSave} form fields, comments or links overlap cover boxes. They still show on top of the covers in the saved PDF.`}
            </p>
          )}
        </section>
      )}
    </ToolPage>
  );
}

// ---------- One item on the page ----------

function ItemView({
  item,
  image,
  pagePt,
  selected,
  onFocus,
  onKeyDown,
  onPointerDown,
  onPointerMove,
  onPointerUp,
}: {
  item: Item;
  image: string | undefined;
  /** Page size as displayed, in points. */
  pagePt: { width: number; height: number };
  selected: boolean;
  onFocus: () => void;
  onKeyDown: (e: KeyboardEvent<HTMLElement>) => void;
  onPointerDown: (e: PointerEvent<HTMLElement>, mode: 'move' | 'resize') => void;
  onPointerMove: (e: PointerEvent<HTMLElement>) => void;
  onPointerUp: () => void;
}) {
  let box: { left: number; top: number; width?: number; height?: number };
  let content: ReactNode = null;
  const style: Record<string, string> = {};
  switch (item.kind) {
    case 'text':
      box = { left: item.x, top: item.y };
      Object.assign(style, {
        '--size': String(item.size),
        '--line': String(LINE_HEIGHT),
        '--shift': String(baselineShift(item.font, item.bold, item.italic)),
        color: item.color,
        fontFamily: FAMILIES[item.font],
        fontWeight: item.bold ? '700' : '400',
        fontStyle: item.italic ? 'italic' : 'normal',
      });
      content = item.text;
      break;
    case 'line': {
      const left = Math.min(item.x1, item.x2);
      const top = Math.min(item.y1, item.y2);
      box = { left, top, width: Math.abs(item.x2 - item.x1), height: Math.abs(item.y2 - item.y1) };
      const fx = (v: number) => (box.width ? ((v - left) / box.width) * 100 : 50);
      const fy = (v: number) => (box.height ? ((v - top) / box.height) * 100 : 50);
      content = (
        <svg viewBox="0 0 100 100" preserveAspectRatio="none" aria-hidden="true">
          <line
            x1={fx(item.x1)}
            y1={fy(item.y1)}
            x2={fx(item.x2)}
            y2={fy(item.y2)}
            stroke={item.stroke}
            style={{ strokeWidth: `calc(var(--pt) * ${item.strokeWidth})` }}
            vectorEffect="non-scaling-stroke"
          />
        </svg>
      );
      break;
    }
    default:
      box = { left: item.x, top: item.y, width: item.width, height: item.height };
      if (item.kind === 'image')
        content = image ? <img src={image} alt="" draggable={false} /> : null;
      if (item.kind === 'rectangle' || item.kind === 'ellipse') {
        Object.assign(style, {
          '--stroke': item.stroke ?? 'transparent',
          '--fill': item.fill ?? 'transparent',
          '--stroke-width': String(
            item.stroke
              ? shapeStroke(
                  item.strokeWidth,
                  item.width * pagePt.width,
                  item.height * pagePt.height,
                )
              : 0,
          ),
        });
      }
      if (item.kind === 'highlight' || item.kind === 'cover') style['--fill'] = item.color;
  }
  Object.assign(style, {
    left: `${box.left * 100}%`,
    top: `${box.top * 100}%`,
    ...(box.width !== undefined ? { width: `${box.width * 100}%` } : {}),
    ...(box.height !== undefined ? { height: `${box.height * 100}%` } : {}),
  });

  return (
    <div
      className={`edit-item edit-${item.kind}`}
      data-item={item.id}
      data-selected={selected || undefined}
      role="button"
      tabIndex={0}
      aria-pressed={selected}
      aria-label={`${describe(item)}, ${Math.round(box.left * 100)}% from left, ${Math.round(box.top * 100)}% from top`}
      aria-describedby="edit-keys"
      style={style}
      onFocus={onFocus}
      onKeyDown={onKeyDown}
      onPointerDown={(e) => onPointerDown(e, 'move')}
      onPointerMove={onPointerMove}
      onPointerUp={onPointerUp}
      onPointerCancel={onPointerUp}
    >
      {content}
      {selected && item.kind !== 'text' && (
        <span
          className="edit-handle"
          aria-hidden="true"
          onPointerDown={(e) => onPointerDown(e, 'resize')}
          onPointerMove={onPointerMove}
          onPointerUp={onPointerUp}
          onPointerCancel={onPointerUp}
        />
      )}
    </div>
  );
}

// ---------- Settings for the selected item ----------

function Properties({
  item,
  covering,
  onChange,
  onCheckpoint,
  onDelete,
  onOrder,
}: {
  item: Item;
  covering: boolean;
  onChange: (patch: Patch, record: boolean) => void;
  onCheckpoint: () => void;
  onDelete: () => void;
  onOrder: (to: 'front' | 'back') => void;
}) {
  // Typing in a field records one undo step when the field is focused, then updates live.
  const live = { onFocus: onCheckpoint };
  const pct = (name: string, label: string, value: number, max = 100, min = 0) => (
    <label className="field" key={name}>
      <span>{label} (%)</span>
      <input
        type="number"
        min={min}
        max={max}
        step="0.5"
        value={Math.round(value * 1000) / 10}
        {...live}
        onChange={(e) => {
          const v = Number(e.target.value);
          if (Number.isFinite(v)) onChange({ [name]: clamp(v / 100, min / 100, max / 100) }, false);
        }}
      />
    </label>
  );
  const colour = (name: string, label: string, value: string) => (
    <label className="field" key={name}>
      <span>{label}</span>
      <input
        type="color"
        value={value}
        {...live}
        onChange={(e) => onChange({ [name]: e.target.value }, false)}
      />
    </label>
  );
  const width = (value: number) => (
    <label className="field">
      <span>Line width (pt)</span>
      <input
        type="number"
        min={0.5}
        max={EDIT_LIMITS.maxStrokeWidth}
        step="0.5"
        value={value}
        {...live}
        onChange={(e) => {
          const v = Number(e.target.value);
          if (v > 0) onChange({ strokeWidth: clamp(v, 0.5, EDIT_LIMITS.maxStrokeWidth) }, false);
        }}
      />
    </label>
  );

  let fields: ReactNode;
  switch (item.kind) {
    case 'text': {
      const unsupported = unsupportedCharacters(item.text);
      fields = (
        <>
          <label className="field field-wide">
            <span>Text</span>
            <textarea
              id="edit-text"
              rows={3}
              maxLength={EDIT_LIMITS.textLength}
              value={item.text}
              aria-invalid={unsupported.length > 0 || undefined}
              aria-describedby={
                unsupported.length > 0 ? 'edit-text-error edit-text-help' : 'edit-text-help'
              }
              {...live}
              onChange={(e) => onChange({ text: e.target.value }, false)}
            />
          </label>
          {unsupported.length > 0 && (
            <p className="hint hint-error field-wide" id="edit-text-error" role="status">
              The standard PDF fonts cannot show {listCharacters(unsupported)}. Remove{' '}
              {unsupported.length === 1 ? 'it' : 'them'} to save.
            </p>
          )}
          <label className="field">
            <span>Font</span>
            <select value={item.font} onChange={(e) => onChange({ font: e.target.value }, true)}>
              <option value="sans">Sans serif (Helvetica)</option>
              <option value="serif">Serif (Times)</option>
              <option value="mono">Monospace (Courier)</option>
            </select>
          </label>
          <label className="field">
            <span>Size (pt)</span>
            <input
              type="number"
              min={EDIT_LIMITS.minFontSize}
              max={EDIT_LIMITS.maxFontSize}
              value={item.size}
              {...live}
              onChange={(e) => {
                const v = Number(e.target.value);
                if (v > 0)
                  onChange(
                    { size: clamp(v, EDIT_LIMITS.minFontSize, EDIT_LIMITS.maxFontSize) },
                    false,
                  );
              }}
            />
          </label>
          {colour('color', 'Colour', item.color)}
          <div className="field">
            <label className="check">
              <input
                type="checkbox"
                checked={item.bold}
                onChange={(e) => onChange({ bold: e.target.checked }, true)}
              />
              <span>Bold</span>
            </label>
            <label className="check">
              <input
                type="checkbox"
                checked={item.italic}
                onChange={(e) => onChange({ italic: e.target.checked }, true)}
              />
              <span>Italic</span>
            </label>
          </div>
          {pct('x', 'From left', item.x, 99)}
          {pct('y', 'From top', item.y, 99)}
          <p className="hint field-wide" id="edit-text-help">
            Latin letters, digits and common punctuation only. The saved text uses the standard PDF
            font chosen above.
          </p>
        </>
      );
      break;
    }
    case 'line':
      fields = (
        <>
          {colour('stroke', 'Colour', item.stroke)}
          {width(item.strokeWidth)}
          {pct('x1', 'Start from left', item.x1)}
          {pct('y1', 'Start from top', item.y1)}
          {pct('x2', 'End from left', item.x2)}
          {pct('y2', 'End from top', item.y2)}
        </>
      );
      break;
    default: {
      const geometry = (
        <>
          {pct('x', 'From left', item.x, 100 - item.width * 100)}
          {pct('y', 'From top', item.y, 100 - item.height * 100)}
          {pct('width', 'Width', item.width, 100 - item.x * 100, 1)}
          {pct('height', 'Height', item.height, 100 - item.y * 100, 1)}
        </>
      );
      if (item.kind === 'rectangle' || item.kind === 'ellipse') {
        fields = (
          <>
            <div className="field">
              <label className="check">
                <input
                  type="checkbox"
                  checked={item.stroke !== null}
                  disabled={item.stroke !== null && item.fill === null}
                  onChange={(e) => onChange({ stroke: e.target.checked ? '#000000' : null }, true)}
                />
                <span>Outline</span>
              </label>
              {item.stroke !== null && (
                <input
                  type="color"
                  aria-label="Outline colour"
                  value={item.stroke}
                  {...live}
                  onChange={(e) => onChange({ stroke: e.target.value }, false)}
                />
              )}
            </div>
            <div className="field">
              <label className="check">
                <input
                  type="checkbox"
                  checked={item.fill !== null}
                  disabled={item.fill !== null && item.stroke === null}
                  onChange={(e) => onChange({ fill: e.target.checked ? '#ffffff' : null }, true)}
                />
                <span>Fill</span>
              </label>
              {item.fill !== null && (
                <input
                  type="color"
                  aria-label="Fill colour"
                  value={item.fill}
                  {...live}
                  onChange={(e) => onChange({ fill: e.target.value }, false)}
                />
              )}
            </div>
            {item.stroke !== null && width(item.strokeWidth)}
            {geometry}
          </>
        );
      } else if (item.kind === 'image') {
        fields = geometry;
      } else if ('color' in item) {
        fields = (
          <>
            {colour('color', 'Colour', item.color)}
            {item.kind === 'cover' && (
              <p className="hint field-wide">
                A cover hides page content under it when viewed or printed, but not form fields,
                comments or links, which show on top. The covered content stays in the file.
              </p>
            )}
            {covering && (
              <p className="hint hint-error field-wide" role="status">
                This cover overlaps a form field, comment or link. It will still show on top.
              </p>
            )}
            {geometry}
          </>
        );
      }
    }
  }

  return (
    <div className="edit-fields">
      <div className="fields">{fields}</div>
      <div className="cluster edit-actions">
        <button type="button" className="button button-quiet" onClick={() => onOrder('front')}>
          Bring to front
        </button>
        <button type="button" className="button button-quiet" onClick={() => onOrder('back')}>
          Send to back
        </button>
        <button type="button" className="button button-quiet" onClick={onDelete}>
          Delete
        </button>
      </div>
    </div>
  );
}
