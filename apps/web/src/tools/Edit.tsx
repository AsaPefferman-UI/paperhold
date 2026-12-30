import {
  EDIT_LIMITS,
  PdfToolsError,
  READ_TWO_WAYS,
  type OpOutput,
  unsupportedCharacters,
  type AnnotationKind,
  type EditArgs,
  type EditItem,
  type EditResult,
  type FractionBox,
  type PageTextInfo,
  type TextRun,
} from '@pdf-tools/core';
import {
  Fragment,
  useEffect,
  useImperativeHandle,
  useMemo,
  useReducer,
  useRef,
  useState,
  type ComponentType,
  type KeyboardEvent,
  type PointerEvent,
  type Ref,
} from 'react';
import { createPortal, flushSync } from 'react-dom';
import { Icon, type IconName } from '../components/Icon.tsx';
import { RunPanel } from '../components/RunPanel.tsx';
import { SingleFile } from '../components/SingleFile.tsx';
import { ToolPage } from '../components/ToolPage.tsx';
import {
  checkRemoved,
  contains,
  labelRuns,
  lineOf,
  phraseRuns,
  readingOrder,
  removalSet,
  SEARCH_PAGES,
  seenText,
  textUnder,
  type LabeledRun,
  type RemovalCheck,
} from '../lib/existingText.ts';
import { isPdf, pickFiles, type PickedFile } from '../lib/files.ts';
import { urlParam } from '../lib/params.ts';
import { setLeaveGuard } from '../router.tsx';
import { useOperation } from '../lib/useOperation.ts';
import type { ToolMeta } from '../tools.ts';
import type { Thumbnails } from '../lib/useThumbnails.ts';
import { pageElements, pageInView } from '../workspace/pages.ts';
import { pool } from '../worker/pool.ts';
import {
  type Draft,
  fileHash,
  forgetAllDrafts,
  forgetDraft,
  hasDrafts,
  KEEP_DAYS,
  keepEdits,
  loadDraft,
  saveDraft,
  setKeepEdits,
  storedImageKeys,
  type StoredImage,
} from './edit/drafts.ts';
import { EMPTY_HISTORY, reducer } from './edit/history.ts';
import {
  boxFrom,
  dragPatch,
  guides,
  itemBox,
  moveLimits,
  placement,
  snapMove,
  union,
  type Box,
  type DragMode,
  type Point,
} from './edit/geometry.ts';
import { FindPanel, type Match } from './edit/FindPanel.tsx';
import { InlineText, ItemView } from './edit/ItemView.tsx';
import { useLocalFonts } from './edit/localFonts.ts';
import {
  boxStyle,
  clamp,
  describe,
  isDrawn,
  KINDS,
  MIN,
  overlaps,
  round,
  short,
  removes,
  summarize,
  withoutId,
  withoutRoute,
  type InPlace,
  ownFontSaves,
  routeOf,
  type DrawnItem,
  type Item,
  type Kind,
  type Patch,
  type RemovalItem,
} from './edit/model.ts';
import { Properties } from './edit/Properties.tsx';
import { RedactSettings } from './edit/RedactSettings.tsx';
import { annotationWords, underBox, type Under } from './edit/redact.ts';
import { RemovalCaveat, RunSettings, RunsSettings } from './edit/RunSettings.tsx';
import { SignatureDialog } from './edit/SignatureDialog.tsx';
import { SelectionActions } from './edit/SelectionActions.tsx';
import { usePage } from './edit/usePage.ts';
import { useResult } from './edit/useResult.ts';
import { useTextPages } from './edit/useTextPages.ts';
import './Edit.css';

/** What a save returns: core's result, and pdf.js's check when text was removed. */
type SavedResult = EditResult & { check?: RemovalCheck };

/** Zoom levels, as multiples of the page's width when it fits. */
const ZOOMS = [1, 1.5, 2, 3];
/** Widest the page is drawn, in CSS pixels (the device pixel ratio is applied on top, up to 2). */
const MAX_DRAW = 2400;

/** The icon on each "add" tool's button. */
const TOOL_ICONS: Record<Kind, IconName> = {
  text: 'text',
  image: 'image',
  rectangle: 'rectangle',
  ellipse: 'ellipse',
  line: 'line',
  highlight: 'highlight',
  cover: 'cover',
  tick: 'check',
  cross: 'remove',
  redact: 'redact',
};
/** Tools whose icon says it all; the others show their word too. */
const ICON_ONLY = new Set<Kind>(['rectangle', 'ellipse', 'line', 'highlight', 'tick', 'cross']);

const LEAVE_MESSAGE =
  'You have edits that are not saved. If you leave, you will lose your changes. Continue?';

// ---------- The editor ----------

interface ImageSource {
  blob: Blob;
  url: string;
  aspect: number;
}

/** What the workspace needs to know about edits not applied yet. */
export interface EditState {
  count: number;
  canUndo: boolean;
  canRedo: boolean;
  /** They can be applied now. */
  ready: boolean;
}

export interface EditActions {
  undo: () => void;
  redo: () => void;
  apply: () => void;
}

/**
 * The editor inside the workspace: every page of the open version in one scrolling list, its
 * tools and settings in `panel`. Removing, redacting and editing existing text follow the
 * workspace's rules (docs/plans/single-page-workspace.md, 4.3): each removal is checked as on the
 * Edit PDF page, against this version, and only when the opened file passed `checkReaders`.
 * Nothing is kept as a draft. One instance is for one version: give it a new `key` for the next.
 */
export interface Embed {
  file: File;
  thumbs: Thumbnails;
  /** Edit is the open tool. While it isn't, unapplied edits are kept but not shown. */
  shown: boolean;
  /** Nothing can change: a job is running, or the next version is being drawn. */
  locked: boolean;
  panel: HTMLElement | null;
  actions: Ref<EditActions>;
  onState: (state: EditState) => void;
  apply: (
    summary: string,
    made: EmbedChange,
    task: (signal: AbortSignal, onProgress: (f: number) => void) => Promise<OpOutput>,
  ) => void;
  ApplyButton: ComponentType<{ busy: boolean; disabled: boolean; onClick: () => void }>;
  /**
   * Whether text may be taken out of this file (R2): null while the opened file is checked, and
   * when false, `refusal` says why. The removal tools stay in place, saying it.
   */
  removable: boolean | null;
  refusal: string;
}

/** What an applied set of edits did, for the workspace's checks at download. */
export interface EmbedChange {
  covers: boolean;
  /** Text was removed, edited or redacted. */
  removes: boolean;
}

export default function Edit({ tool, embed }: { tool: ToolMeta; embed?: Embed }) {
  const [file, setFile] = useState<PickedFile | null>(() =>
    embed ? (pickFiles([embed.file], isPdf).picked[0] ?? null) : null,
  );
  const [page, setPage] = useState(() => (embed ? pageInView() : 0));
  const [history, dispatch] = useReducer(reducer, EMPTY_HISTORY);
  /** Selected items (ids); the last one is the one whose settings are shown. */
  const [selection, setSelection] = useState<number[]>([]);
  const selected = selection.length > 0 ? selection[selection.length - 1]! : null;
  const setSelected = (id: number | null) => setSelection(id === null ? [] : [id]);
  /** Items copied with Ctrl+C, to paste on any page. */
  const clipboard = useRef<DrawnItem[]>([]);
  /** Set by a Shift-click on an item, so the focus that follows keeps the selection. */
  const toggling = useRef(false);
  /** Where a moved item snapped, shown as guide lines while dragging. */
  const [guide, setGuide] = useState<{ x: number | null; y: number | null } | null>(null);
  const [images, setImages] = useState<ImageSource[]>([]);
  const [announcement, setAnnouncement] = useState('');
  const [imageError, setImageError] = useState('');
  const [zoom, setZoom] = useState(1);
  /** The edits as last saved: nothing to lose until they change again. */
  const [savedItems, setSavedItems] = useState<Item[] | null>(null);
  /** Put focus in the editor once it is shown again (after it was replaced or reloaded). */
  const refocus = useRef(false);
  // In the workspace the pages are already drawn; this only reads what is on them.
  const drawWidth = embed ? 100 : Math.min(MAX_DRAW, Math.round(800 * zoom));
  const view = usePage(file?.file ?? null, page, drawWidth);
  const { state, runLocal, cancel, reset } = useOperation('edit');
  // Installed fonts (Edit text route 2) change routes as they get ready.
  useLocalFonts();
  /** Showing the text already on the page, to remove or edit it. */
  const [textMode, setTextMode] = useState(false);
  /** Existing text picked on the page (run ids), in the order picked. */
  const [selectedRuns, setSelectedRuns] = useState<number[]>([]);
  /** The file's bytes, read once; each use takes a copy. */
  const bytes = useMemo(() => {
    if (!file) return null;
    const read = file.file.arrayBuffer();
    read.catch(() => undefined);
    return read;
  }, [file]);
  /** The removal tools work here (always on the Edit PDF page). */
  const removalOn = !embed || embed.removable === true;
  const text = useTextPages(removalOn ? (file?.file ?? null) : null, bytes);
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
    mode: DragMode;
    startX: number;
    startY: number;
    origin: DrawnItem;
    /** The item's height as a fraction of the page, for resizing text. */
    height: number;
    moved: boolean;
    /** Moving: every item that moves (as they were), their box together, and how far they can go. */
    group: DrawnItem[];
    box: Box;
    limits: ReturnType<typeof moveLimits>;
    snap: { xs: number[]; ys: number[] };
  } | null>(null);
  /** The tool chosen with a pointer, waiting for a click or drag on the page. */
  const [armed, setArmed] = useState<Kind | null>(null);
  const [signing, setSigning] = useState(false);
  /** A new item being drawn on the page with a drag. */
  const placing = useRef<{ start: Point; startX: number; startY: number; moved: boolean } | null>(
    null,
  );
  const [ghost, setGhost] = useState<{ a: Point; b: Point } | null>(null);
  /** A box being dragged over existing text to pick it; `add` keeps what was picked. */
  const boxing = useRef<{
    /** Picking existing text, or selecting drawn items. */
    target: 'runs' | 'items';
    start: Point;
    startX: number;
    startY: number;
    moved: boolean;
    add: boolean;
  } | null>(null);
  /** A box dragged over the page before its text was read: picked once the text arrives. */
  const boxedEarly = useRef<{ area: Box; add: boolean } | null>(null);
  /** The text item being typed on the page. */
  const [inline, setInline] = useState<number | null>(null);
  /** The page number as typed, until it is a page that exists. */
  const [pageDraft, setPageDraft] = useState<string | null>(null);
  const top = useRef<HTMLDivElement>(null);
  const viewport = useRef<HTMLDivElement>(null);
  /**
   * Showing the page as edited (Edit) or as it will be saved (Result). Unset: Result once the
   * file is saved, Edit otherwise.
   */
  const [mode, setMode] = useState<'edit' | 'result' | null>(null);
  const firstPage = useRef(embed ? undefined : urlParam(tool, 'page'));

  const items = history.present;
  const onPage = items.filter((it) => it.page === page);
  const current = items.find((it) => it.id === selected) ?? null;
  /** The selected drawn items on this page, in drawing order. */
  const chosen = onPage.filter((it): it is DrawnItem => isDrawn(it) && selection.includes(it.id));
  const pageCount = embed ? (embed.thumbs.pageCount ?? 0) : view.pageCount;
  /** A page's size as displayed, once known. */
  const infoOf = (n: number) => embed?.thumbs.infos[n] ?? (n === page ? view.info : undefined);
  const info = infoOf(page);

  // Core reads where the existing text is and what can be removed, page by page, once the
  // existing text is shown.
  const loadText = text.load;
  useEffect(() => {
    if (textMode && pageCount > 0) void loadText([page]);
  }, [textMode, page, pageCount, loadText]);
  // A redaction box needs to know what is under it, whether or not existing text is shown.
  const redactPages = useMemo(
    () => [...new Set(items.flatMap((it) => (it.kind === 'redact' ? [it.page] : [])))],
    [items],
  );
  const textError = text.error;
  useEffect(() => {
    // After a failure, don't ask again on every change (each failure makes a new pages map).
    if (textError) return;
    const missing = redactPages.filter((p) => !text.pages.has(p));
    if (missing.length > 0) void loadText(missing);
  }, [redactPages, text.pages, loadText, textError]);
  /** Pages saved as pictures: any redaction box on them asks for it. */
  const picturePages = useMemo(
    () => new Set(items.flatMap((it) => (it.kind === 'redact' && it.picture ? [it.page] : []))),
    [items],
  );
  const underOf = (it: DrawnItem): Under | null => {
    const info = text.pages.get(it.page);
    return it.kind === 'redact' && info ? underBox(it, info) : null;
  };
  /** A redaction that can't be saved yet: still being checked, or needing its page pictured. */
  const blockedRedact = items.find((it): it is DrawnItem => {
    if (it.kind !== 'redact' || picturePages.has(it.page)) return false;
    const u = underOf(it);
    return !u || u.blockers.length > 0;
  });
  const pageText = text.pages.get(page);
  const seen = view.seen;
  const labeled: LabeledRun[] = useMemo(
    () => (pageText && seen ? labelRuns(pageText.runs, seen) : []),
    [pageText, seen],
  );
  const labeledById = useMemo(() => new Map(labeled.map((l) => [l.run.id, l])), [labeled]);
  const removedOnPage = onPage.filter((it): it is RemovalItem => it.kind === 'removeText');
  /** Run ids marked for removal, by page. */
  const removedByPage = useMemo(() => {
    const m = new Map<number, Set<number>>();
    for (const it of items) {
      if (it.kind !== 'removeText') continue;
      const set = m.get(it.page) ?? new Set<number>();
      for (const id of it.runs) set.add(id);
      m.set(it.page, set);
    }
    return m;
  }, [items]);
  const removedIds = removedByPage.get(page) ?? new Set<number>();
  const runChoices = selectedRuns.flatMap((id) => labeledById.get(id) ?? []);
  const runChoice = runChoices.length === 1 ? runChoices[0]! : null;
  /** Pick a piece of existing text; `add` adds it to (or takes it out of) what is picked. */
  const pickRun = (id: number, add = false) => {
    setSelected(null);
    setSelectedRuns((list) =>
      add ? (list.includes(id) ? list.filter((x) => x !== id) : [...list, id]) : [id],
    );
  };
  /** Extend what is picked to whole lines. */
  const pickLines = () => {
    if (!pageText) return;
    const shown = new Set(labeled.map((l) => l.run.id));
    const ids = new Set<number>();
    for (const c of runChoices) {
      for (const r of lineOf(pageText.runs, c.run, { width: ptWidth, height: ptHeight })) {
        if (shown.has(r.id)) ids.add(r.id);
      }
    }
    const next = readingOrder(pageText.runs.filter((r) => ids.has(r.id))).map((r) => r.id);
    setSelectedRuns(next);
    say(
      next.length === 1
        ? 'The line is one piece of text.'
        : `${next.length} pieces of text on the same line are picked.`,
    );
  };

  // Apply the ?page= link parameter once the page count is known.
  useEffect(() => {
    if (pageCount > 0 && firstPage.current) {
      setPage(clamp(Number(firstPage.current) - 1, 0, pageCount - 1));
      firstPage.current = undefined;
    }
  }, [pageCount]);

  // Unsaved edits: ask before the tab closes or reloads, or the app moves to another page.
  const unsaved = items.length > 0 && state.status !== 'done' && items !== savedItems;

  // ----- Keep my edits on this device until I save (opt-in; see drafts.ts) -----
  const [keep, setKeep] = useState(() => !embed && keepEdits());
  /** Whether any draft is kept in this browser (for Forget). */
  const [anyKept, setAnyKept] = useState(false);
  /** The open file's SHA-256, once read, and whether its kept draft was looked for. */
  const [fileKey, setFileKey] = useState<{ bytes: Promise<ArrayBuffer>; hash: string } | null>(
    null,
  );
  /** The kept draft found for a file (by hash), offered until restored or discarded. */
  const [found, setFound] = useState<{ hash: string; draft: Draft | null } | null>(null);
  /** The items last written to the draft, so leaving doesn't warn when they're all kept. */
  const [storedItems, setStoredItems] = useState<Item[] | null>(null);
  const imageBytes = useRef(new WeakMap<Blob, ArrayBuffer>());
  /**
   * Draft images already in storage (written once each; see saveDraft). Replaced, never cleared,
   * when drafts are deleted, so a write still finishing adds its keys to the old set only.
   */
  const storedImages = useRef(new Set<string>());
  const hash = fileKey && fileKey.bytes === bytes ? fileKey.hash : null;
  const lookedFor = found?.hash ?? null;
  const offer = found && found.hash === hash ? found.draft : null;
  const setOffer = (draft: Draft | null) => setFound(hash ? { hash, draft } : null);

  const drafts = !embed;
  useEffect(() => {
    if (drafts) void hasDrafts().then(setAnyKept);
  }, [drafts]);
  // Hash the file only when a draft could be kept or found (nothing is read otherwise).
  const hashWanted = keep || anyKept;
  const hashed = fileKey?.bytes === bytes;
  useEffect(() => {
    if (!bytes || !hashWanted || hashed) return;
    let live = true;
    void bytes
      .then(fileHash)
      .then((h) => live && setFileKey({ bytes, hash: h }))
      .catch(() => undefined);
    return () => {
      live = false;
    };
  }, [bytes, hashWanted, hashed]);
  // Look for a kept draft once the file's hash and page count are known.
  useEffect(() => {
    if (!hash || pageCount === 0 || lookedFor === hash) return;
    let live = true;
    void loadDraft(hash, pageCount).then((draft) => {
      if (live) setFound({ hash, draft });
    });
    return () => {
      live = false;
    };
  }, [hash, pageCount, lookedFor]);
  // Write the draft as the edits change (after a short pause), and delete it once saved.
  useEffect(() => {
    if (!keep || !hash || lookedFor !== hash || offer) return;
    if (state.status === 'done' || items.length === 0) {
      storedImages.current = new Set();
      void forgetDraft(hash).then(hasDrafts).then(setAnyKept);
      return;
    }
    if (!unsaved) return;
    let live = true;
    const t = setTimeout(() => {
      void (async () => {
        const used = new Set(items.flatMap((it) => (it.kind === 'image' ? [it.image] : [])));
        const stored = await Promise.all(
          images.map(async (img, i): Promise<StoredImage | null> => {
            if (!img || !used.has(i)) return null;
            let b = imageBytes.current.get(img.blob);
            if (!b) {
              b = await img.blob.arrayBuffer();
              imageBytes.current.set(img.blob, b);
            }
            return { type: img.blob.type, bytes: b, aspect: img.aspect };
          }),
        );
        if (!live) return;
        const draft: Draft = { v: 1, hash, at: Date.now(), pageCount, items, images: stored };
        if (await saveDraft(draft, storedImages.current)) {
          if (!live) return;
          setStoredItems(items);
          setAnyKept(true);
        }
      })();
    }, 500);
    return () => {
      live = false;
      clearTimeout(t);
    };
  }, [keep, hash, lookedFor, offer, state.status, items, unsaved, images, pageCount]);

  const restoreDraft = (d: Draft) => {
    // These edits aren't in a file saved (or being saved) before: left as saved, they would be
    // deleted from storage and lost without a warning.
    reset();
    forgetImages();
    const restored: ImageSource[] = [];
    d.images.forEach((img, i) => {
      if (!img) return;
      const blob = new Blob([img.bytes], { type: img.type });
      imageBytes.current.set(blob, img.bytes);
      const url = URL.createObjectURL(blob);
      imageUrls.current.push(url);
      restored[i] = { blob, url, aspect: img.aspect };
    });
    setImages(restored);
    nextImage.current = d.images.length;
    imageSlots.current = d.images.filter(Boolean).length;
    nextId.current = Math.max(...d.items.map((it) => it.id)) + 1;
    dispatch({ type: 'load', items: d.items });
    setStoredItems(d.items);
    for (const key of storedImageKeys(d)) storedImages.current.add(key);
    setOffer(null);
    // Removals, edited lines and redaction boxes need their pages' text.
    const pages = d.items.flatMap((it) =>
      it.kind === 'removeText' || it.kind === 'redact' || (it.kind === 'text' && it.inPlace)
        ? [it.page]
        : [],
    );
    if (pages.length > 0) void text.load(pages);
    say(
      d.items.length === 1
        ? 'Restored 1 edit from earlier.'
        : `Restored ${d.items.length} edits from earlier.`,
    );
  };
  const discardDraft = () => {
    storedImages.current = new Set();
    if (hash) void forgetDraft(hash);
    setOffer(null);
    void hasDrafts().then(setAnyKept);
  };
  const changeKeep = (on: boolean) => {
    setKeep(on);
    setKeepEdits(on);
    if (!on) {
      storedImages.current = new Set();
      void forgetAllDrafts();
      setAnyKept(false);
      setStoredItems(null);
    }
  };
  const forgetKept = () => {
    storedImages.current = new Set();
    void forgetAllDrafts();
    setAnyKept(false);
    setStoredItems(null);
    setOffer(null);
    say('Edits kept on this device are forgotten.');
  };

  // The workspace has its own guard, for all of its tools.
  const guarded = !embed && unsaved && !(keep && storedItems === items);
  useEffect(() => {
    if (!guarded) return;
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
  }, [guarded]);

  // The sticky bar's height, so focused items scroll clear of it (WCAG 2.4.11).
  useEffect(() => {
    const bar = top.current;
    if (!bar) return;
    const root = document.documentElement;
    const measure = () => root.style.setProperty('--edit-bar-height', `${bar.offsetHeight}px`);
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(bar);
    return () => {
      observer.disconnect();
      root.style.removeProperty('--edit-bar-height');
    };
  }, [pageCount]);

  // Escape puts a chosen tool down, wherever focus is (Safari does not focus clicked buttons).
  useEffect(() => {
    if (!armed) return;
    const onKey = (e: globalThis.KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      setArmed(null);
      setGhost(null);
      placing.current = null;
      setAnnouncement('Cancelled.');
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [armed]);

  // Ctrl (or Cmd) with the wheel zooms the page, as in other viewers. At either end of the range
  // the browser's own zoom is left alone.
  useEffect(() => {
    const el = viewport.current;
    if (!el) return;
    const onWheel = (e: WheelEvent) => {
      if (!e.ctrlKey && !e.metaKey) return;
      const i = ZOOMS.indexOf(zoom);
      const next = ZOOMS[clamp(i + (e.deltaY < 0 ? 1 : -1), 0, ZOOMS.length - 1)]!;
      if (next === zoom) return;
      e.preventDefault();
      setZoom(next);
    };
    el.addEventListener('wheel', onWheel, { passive: false });
    return () => el.removeEventListener('wheel', onWheel);
  }, [pageCount, zoom]);

  // After "Keep editing" or "Edit the saved file" the controls that had focus are gone: put it
  // on the page view instead of leaving it on the document.
  useEffect(() => {
    if (!refocus.current || pageCount === 0 || state.status !== 'idle') return;
    refocus.current = false;
    viewport.current?.focus();
  }, [pageCount, state.status]);

  // Release image URLs when they are replaced or the tool closes.
  const forgetImages = () => {
    for (const u of imageUrls.current) URL.revokeObjectURL(u);
    imageUrls.current = [];
  };
  useEffect(() => forgetImages, []);

  const say = (text: string) => setAnnouncement(text);
  /** Pick the text whose middle is inside `area`; `add` keeps what was picked. */
  const pickInBox = (area: Box, add: boolean) => {
    const inside = labeled
      .filter(({ run: { box: b } }) => contains(area, b.x + b.width / 2, b.y + b.height / 2, 0))
      .map((l) => l.run.id);
    const next = add ? [...new Set([...selectedRuns, ...inside])] : inside;
    setSelectedRuns(next);
    say(
      next.length === 0
        ? 'No text was picked.'
        : next.length === 1
          ? 'One piece of text is picked.'
          : `${next.length} pieces of text are picked.`,
    );
  };
  // A box dragged before the page's text was read picks once it is. Leaving the page, hiding
  // existing text or opening another file drops it; so does a failure to read the text.
  useEffect(() => {
    const early = boxedEarly.current;
    if (!early) return;
    if (text.error) {
      boxedEarly.current = null;
      say('The text on this page could not be read, so nothing in the box was picked.');
      return;
    }
    if (!pageText || !seen) return;
    boxedEarly.current = null;
    pickInBox(early.area, early.add);
  });
  /**
   * Run `focus` on the next frame, so a field chosen in that frame keeps focus and what is typed
   * there. `ifLost`: only if focus has nowhere else to be by then (the field it was in went away).
   * `ifStill`: only if focus has not moved since this call (or has nowhere to be).
   */
  const focusNext = (focus: () => void, when?: 'ifLost' | 'ifStill') => {
    const from = document.activeElement;
    requestAnimationFrame(() => {
      const active = document.activeElement;
      const somewhere = active !== null && active !== document.body;
      if (when === 'ifLost' && somewhere) return;
      if (when === 'ifStill' && somewhere && active !== from) return;
      focus();
    });
  };
  /** Focus an item on the next frame (see focusNext). */
  const focusItem = (id: number, when?: 'ifLost' | 'ifStill') =>
    focusNext(
      () => stage.current?.querySelector<HTMLElement>(`[data-item="${id}"]`)?.focus(),
      when,
    );

  const changed = () => {
    if (state.status !== 'idle') reset();
  };

  const add = (
    kind: Kind,
    image?: { index: number; aspect: number },
    over: Patch = {},
    before: Item[] = [],
    /** Type the text on the page rather than in the settings. */
    inPlace = false,
  ) => {
    const id = nextId.current++;
    const base = { id, page };
    const pageAspect = info?.aspect ?? 1 / Math.SQRT2;
    let item: DrawnItem;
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
        // A caller may ask for another width (a signature); the height keeps the picture's shape.
        const width = typeof over.width === 'number' ? over.width : 0.3;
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
      case 'redact':
        item = { ...base, kind, x: 0.3, y: 0.48, width: 0.4, height: 0.04, hash: '' };
        break;
      case 'tick':
      case 'cross': {
        // Square on the page.
        const height = round(clamp(0.04 * pageAspect, MIN, 0.9));
        item = {
          ...base,
          kind,
          x: 0.48,
          y: round(0.5 - height / 2),
          width: 0.04,
          height,
          color: '#000000',
          strokeWidth: 2,
        };
        break;
      }
    }
    item = { ...item, ...over } as DrawnItem;
    setMode('edit');
    dispatch({ type: 'add', items: [...before, item] });
    setSelected(id);
    setSelectedRuns([]);
    changed();
    say(
      item.kind === 'text' && item.inPlace
        ? `Editing “${short(item.inPlace.label)}”. Change the words in the settings.`
        : before.length > 0
          ? `${describe(before[0]!)} will be removed, and ${describe(item)} added in its place. Change the text in the settings.`
          : inPlace
            ? `${describe(item)} added to page ${page + 1}. Type your text, then press Escape.`
            : `${describe(item)} added to page ${page + 1}. Use the arrow keys to move it.`,
    );
    if (kind === 'text' && inPlace) {
      setInline(id);
    } else if (kind === 'text') {
      focusNext(() => {
        const box = document.getElementById('edit-text');
        if (box instanceof HTMLTextAreaElement) {
          box.focus();
          box.select();
        }
      }, 'ifStill');
    } else {
      focusItem(id, 'ifStill');
    }
  };

  /** Whether a run can be taken out now: removable, nothing locked goes with it, not yet removed. */
  const canRemove = (run: TextRun) =>
    !!pageText &&
    run.editable === true &&
    !removalSet(pageText.runs, run).blocked &&
    !removedIds.has(run.id);

  /**
   * One removal item for runs of a page: with their replacement-text groups and any copies drawn
   * over them, unless those are already being removed.
   */
  const removalOf = (
    info: PageTextInfo,
    picked: TextRun[],
    labelOf: (id: number) => string | undefined,
    already: Set<number>,
  ) => {
    const taken = new Map<number, TextRun>();
    for (const run of picked) {
      for (const r of removalSet(info.runs, run).runs) {
        if (r === run || !already.has(r.id)) taken.set(r.id, r);
      }
    }
    const runs = readingOrder([...taken.values()]);
    const label = [...new Set(runs.map((r) => labelOf(r.id) ?? '').filter(Boolean))].join(' ');
    const removal: RemovalItem = {
      id: nextId.current++,
      kind: 'removeText',
      page: info.index,
      hash: info.hash,
      runs: runs.map((r) => r.id),
      label,
      removed: runs,
    };
    return { removal, runs };
  };

  /** Mark every match Find listed (all removable), one removal item per page, as one step. */
  const removeMatches = (matches: Match[]) => {
    const byPage = new Map<number, Match[]>();
    for (const m of matches) byPage.set(m.page, [...(byPage.get(m.page) ?? []), m]);
    const added: RemovalItem[] = [];
    for (const [p, list] of byPage) {
      const labels = new Map(list.map((m) => [m.run.id, m.label]));
      added.push(
        removalOf(
          list[0]!.info,
          readingOrder(list.map((m) => m.run)),
          (id) => labels.get(id),
          removedByPage.get(p) ?? new Set(),
        ).removal,
      );
    }
    if (added.length === 0) return;
    setMode('edit');
    dispatch({ type: 'add', items: added });
    setSelectedRuns([]);
    changed();
    say(
      `${matches.length} ${matches.length === 1 ? 'piece' : 'pieces'} of text on ${added.length} ${added.length === 1 ? 'page' : 'pages'} will be removed when you ${embed ? 'apply' : 'save'}.`,
    );
  };

  /**
   * Mark runs (with the rest of their groups and copies) for removal, as one item; with
   * `replace`, add one text box in their place with their words joined. Runs that can't be
   * removed are left out.
   */
  const removeRuns = (choices: LabeledRun[], replace = false) => {
    if (!pageText) return;
    const picked = readingOrder(choices.map((c) => c.run).filter(canRemove));
    if (picked.length === 0) return;
    const { removal, runs } = removalOf(
      pageText,
      picked,
      (id) => labeledById.get(id)?.label,
      removedIds,
    );
    setSelectedRuns([]);
    if (replace) {
      const first = picked[0]!;
      // The style of the text that makes up most of the words.
      const weight = new Map<TextRun, number>();
      for (const r of picked) weight.set(r, (labeledById.get(r.id)?.label.length ?? 0) + 1);
      const main = [...weight].sort((a, b) => b[1] - a[1])[0]![0];
      const made = {
        x: round(clamp(first.box.x, 0, 0.99)),
        y: round(clamp(Math.min(...picked.map((r) => r.box.y)), 0, 0.99)),
        font: main.family,
        bold: main.bold,
        italic: main.italic,
        size: clamp(
          Math.round(main.size * 2) / 2,
          EDIT_LIMITS.minFontSize,
          EDIT_LIMITS.maxFontSize,
        ),
        color: main.color ?? '#000000',
      };
      // One line on its own, in a font that can take new words: Edit text writes it in place.
      const own = runs.length === 1 && typeof first.inPlace === 'object' ? first.inPlace : null;
      const font = own && pageText.fonts.find((f) => f.key === own.font);
      const inPlace: InPlace | undefined =
        own && font
          ? {
              run: first.id,
              hash: pageText.hash,
              removal: removal.id,
              label: removal.label,
              fontName: font.name,
              chars: font.chars,
              widths: font.widths,
              ptSize: first.size,
              scale: own.scale,
              charSpacing: own.charSpacing,
              wordSpacing: font.wordSpacing ? own.wordSpacing : 0,
              made,
            }
          : undefined;
      add(
        'text',
        undefined,
        {
          ...made,
          text: removal.label,
          fit: round(Math.max(...picked.map((r) => r.box.x + r.box.width)) - first.box.x),
          ...(inPlace ? { inPlace } : {}),
        },
        [removal],
      );
      return;
    }
    dispatch({ type: 'add', items: [removal] });
    changed();
    const extra = runs.length - picked.length;
    say(
      `${describe(removal)} will be removed when you ${embed ? 'apply' : 'save'}` +
        (extra > 0
          ? `, with ${extra} more ${extra === 1 ? 'piece' : 'pieces'} of text that go with it.`
          : '.'),
    );
  };

  const pickImage = async (f: Blob | undefined, width?: number) => {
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
    add('image', { index, aspect }, width === undefined ? {} : { width });
  };

  /** Today's date as text, in the browser's language if the standard fonts can show it. */
  const addDate = () => {
    const now = new Date();
    let text = new Intl.DateTimeFormat(undefined, { dateStyle: 'long' }).format(now);
    if (!/^[ -~]+$/.test(text)) {
      const pad = (n: number) => String(n).padStart(2, '0');
      text = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
    }
    add('text', undefined, { text });
  };

  const update = (id: number, patch: Patch, record = true) => {
    dispatch({ type: 'update', id, patch, record });
    changed();
  };

  const remove = (item: Item) => {
    dispatch({ type: 'remove', id: item.id });
    setSelected(null);
    changed();
    say(
      item.kind === 'removeText'
        ? `Text “${short(item.label)}” will stay.`
        : `${describe(item)} deleted.`,
    );
    stage.current?.focus({ preventScroll: !!embed });
  };

  const undoRedo = (type: 'undo' | 'redo') => {
    if ((type === 'undo' ? history.past : history.future).length === 0) return;
    dispatch({ type });
    changed();
    say(type === 'undo' ? 'Undone.' : 'Redone.');
  };

  /** Move or resize by a step, in fractions of the page. */
  const nudge = (item: DrawnItem, dx: number, dy: number, resize: boolean) => {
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

  const onItemKeyDown = (e: KeyboardEvent<HTMLElement>, item: DrawnItem) => {
    const step = e.shiftKey ? 0.05 : 0.005;
    const arrows: Record<string, [number, number]> = {
      ArrowLeft: [-step, 0],
      ArrowRight: [step, 0],
      ArrowUp: [0, -step],
      ArrowDown: [0, step],
    };
    const d = arrows[e.key];
    const group = selection.length > 1 && selection.includes(item.id) ? chosen : null;
    if (d) {
      e.preventDefault();
      e.stopPropagation();
      if (group && !e.altKey) moveGroup(group, d[0], d[1]);
      else nudge(item, d[0], d[1], e.altKey);
    } else if (e.key === 'Delete' || e.key === 'Backspace') {
      e.preventDefault();
      if (group) removeGroup(group);
      else remove(item);
    } else if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      document.querySelector<HTMLElement>('#edit-properties :is(input, textarea, select)')?.focus();
    } else if (e.key === 'Escape') {
      setSelected(null);
    }
  };

  const onEditorKeyDown = (e: KeyboardEvent<HTMLElement>) => {
    const target = e.target as HTMLElement;
    if (
      !embed &&
      (e.key === 'PageUp' || e.key === 'PageDown') &&
      !target.matches('input, textarea, select')
    ) {
      e.preventDefault();
      goTo(page + (e.key === 'PageDown' ? 1 : -1));
      return;
    }
    if (target.matches('input, textarea, select')) return; // keep native undo in fields
    const key = e.key.toLowerCase();
    if ((e.ctrlKey || e.metaKey) && !e.altKey && ['d', 'c', 'v'].includes(key)) {
      if (key === 'v' ? clipboard.current.length === 0 : chosen.length === 0) return;
      e.preventDefault();
      if (key === 'd') duplicate(chosen);
      else if (key === 'c') {
        clipboard.current = chosen.map((it) => ({ ...it }));
        say(
          chosen.length === 1
            ? `${describe(chosen[0]!)} copied.`
            : `${chosen.length} items copied.`,
        );
      } else paste();
      return;
    }
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'z') {
      e.preventDefault();
      undoRedo(e.shiftKey ? 'redo' : 'undo');
    } else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'y') {
      e.preventDefault();
      undoRedo('redo');
    }
  };

  // Pointer: drag to move, drag a handle to resize.
  const onPointerDown = (e: PointerEvent<HTMLElement>, item: DrawnItem, mode: DragMode) => {
    if (e.button !== 0) return;
    e.stopPropagation();
    // Shift (or Ctrl, Cmd) and click adds an item to the selection, or takes it out.
    if (mode === 'move' && (e.shiftKey || e.ctrlKey || e.metaKey)) {
      toggling.current = true;
      toggleSelected(item.id);
      return;
    }
    e.currentTarget.setPointerCapture(e.pointerId);
    const inGroup = mode === 'move' && selection.length > 1 && selection.includes(item.id);
    if (!inGroup) setSelected(item.id);
    const group = inGroup ? chosen : [item];
    const r = stage.current?.getBoundingClientRect();
    const el = (e.currentTarget.closest('[data-item]') ?? e.currentTarget).getBoundingClientRect();
    const ids = new Set(group.map((g) => g.id));
    // Snap to the page's middle, other items, and the existing text on the page.
    const others = [
      ...onPage.filter(isDrawn).flatMap((it) => (ids.has(it.id) ? [] : (shownBox(it.id) ?? []))),
      ...labeled.map((l) => l.run.box),
    ];
    const boxes = group.flatMap((g) => shownBox(g.id) ?? []);
    drag.current = {
      id: item.id,
      mode,
      startX: e.clientX,
      startY: e.clientY,
      origin: item,
      height: r ? el.height / r.height : 0,
      moved: false,
      group,
      box: boxes.length > 0 ? union(boxes) : itemBox(item),
      limits: moveLimits(group),
      snap: guides(others),
    };
  };
  const onPointerMove = (e: PointerEvent<HTMLElement>) => {
    const d = drag.current;
    const r = stage.current?.getBoundingClientRect();
    if (!d || !r) return;
    if (!d.moved) {
      if (Math.abs(e.clientX - d.startX) + Math.abs(e.clientY - d.startY) < 3) return;
      d.moved = true;
      dispatch({ type: 'checkpoint' });
      changed();
    }
    let dx = (e.clientX - d.startX) / r.width;
    let dy = (e.clientY - d.startY) / r.height;
    if (d.mode !== 'move') {
      dispatch({
        type: 'update',
        id: d.id,
        patch: dragPatch(d.origin, d.mode, dx, dy, d.height),
        record: false,
      });
      return;
    }
    const { minX, maxX, minY, maxY } = d.limits;
    // Alt turns snapping off.
    if (!e.altKey) {
      const s = snapMove(d.box, dx, dy, d.snap.xs, d.snap.ys);
      dx = s.dx;
      dy = s.dy;
      setGuide(s.gx === null && s.gy === null ? null : { x: s.gx, y: s.gy });
    } else setGuide(null);
    dx = clamp(dx, minX, maxX);
    dy = clamp(dy, minY, maxY);
    dispatch({
      type: 'patchMany',
      patches: d.group.map((o) => ({ id: o.id, patch: dragPatch(o, 'move', dx, dy) })),
      record: false,
    });
  };
  const endDrag = () => {
    drag.current = null;
    setGuide(null);
  };

  /** An item's box as drawn on screen, in page fractions (text has no stored size). */
  const shownBox = (id: number): Box | null => {
    const r = stage.current?.getBoundingClientRect();
    const el = stage.current?.querySelector(`[data-item="${id}"]`)?.getBoundingClientRect();
    if (!r || !el || r.width === 0 || r.height === 0) return null;
    return {
      x: (el.left - r.left) / r.width,
      y: (el.top - r.top) / r.height,
      width: el.width / r.width,
      height: el.height / r.height,
    };
  };

  const toggleSelected = (id: number) => {
    setSelectedRuns([]);
    setSelection((list) => (list.includes(id) ? list.filter((x) => x !== id) : [...list, id]));
  };

  /** Move several items by a step together, as one undo step, all staying on the page. */
  const moveGroup = (group: DrawnItem[], dx: number, dy: number) => {
    const { minX, maxX, minY, maxY } = moveLimits(group);
    const mx = clamp(dx, minX, maxX);
    const my = clamp(dy, minY, maxY);
    dispatch({
      type: 'patchMany',
      patches: group.map((o) => ({ id: o.id, patch: dragPatch(o, 'move', mx, my) })),
      record: true,
    });
    changed();
  };

  const removeGroup = (group: DrawnItem[]) => {
    dispatch({ type: 'removeMany', ids: group.map((g) => g.id) });
    setSelected(null);
    changed();
    say(`${group.length} items deleted.`);
    stage.current?.focus({ preventScroll: !!embed });
  };

  /** Add copies of items (new ids) as one step and select them. */
  const addCopies = (made: DrawnItem[], message: string) => {
    if (made.length === 0) return;
    // A copied redaction box never turns its new page into a picture by itself: that is asked
    // for on each page.
    const copies = made.map((c) => {
      if (c.kind !== 'redact' || !c.picture) return c;
      const plain = { ...c };
      delete plain.picture;
      return plain;
    });
    if (items.length + copies.length > EDIT_LIMITS.edits) {
      say(`An edit can have up to ${EDIT_LIMITS.edits} items.`);
      return;
    }
    setMode('edit');
    dispatch({ type: 'add', items: copies });
    changed();
    say(message);
  };

  /** Copies of items a little down and to the right, on their page. */
  const duplicate = (group: DrawnItem[]) => {
    const { maxX, maxY } = moveLimits(group);
    const dx = Math.min(0.02, Math.max(0, maxX));
    const dy = Math.min(0.02, Math.max(0, maxY));
    const copies = group.map(
      (o) =>
        ({
          ...withoutRoute(o),
          ...dragPatch(o, 'move', dx, dy),
          id: nextId.current++,
        }) as DrawnItem,
    );
    addCopies(
      copies,
      copies.length === 1
        ? `${describe(copies[0]!)} duplicated.`
        : `${copies.length} items duplicated.`,
    );
    setSelection(copies.map((c) => c.id));
    if (copies.length === 1) focusItem(copies[0]!.id);
  };

  /** Paste what was copied onto this page: in the same place, or a little lower on its own page. */
  const paste = () => {
    const from = clipboard.current;
    const same = from.every((o) => o.page === page);
    const { maxX, maxY } = moveLimits(from);
    const d = same
      ? [Math.min(0.02, Math.max(0, maxX)), Math.min(0.02, Math.max(0, maxY))]
      : [0, 0];
    const copies = from.map(
      (o) =>
        ({
          ...withoutRoute(o),
          ...dragPatch(o, 'move', d[0]!, d[1]!),
          page,
          id: nextId.current++,
        }) as DrawnItem,
    );
    // Pasting again goes a little further.
    if (same) clipboard.current = copies.map((c) => ({ ...c }));
    addCopies(
      copies,
      copies.length === 1
        ? `${describe(copies[0]!)} pasted on page ${page + 1}.`
        : `${copies.length} items pasted on page ${page + 1}.`,
    );
    setSelection(copies.map((c) => c.id));
  };

  /** Copies of the items in the same place on each of the given pages. */
  const repeatOn = (group: DrawnItem[], pages: number[]) => {
    const copies = pages.flatMap((p) =>
      group.map((o) => ({ ...withoutRoute(o), page: p, id: nextId.current++ }) as DrawnItem),
    );
    addCopies(
      copies,
      `${group.length === 1 ? describe(group[0]!) : `${group.length} items`} repeated on ${pages.length} ${pages.length === 1 ? 'page' : 'pages'}.`,
    );
  };

  const disarm = (message?: string) => {
    setArmed(null);
    setGhost(null);
    placing.current = null;
    boxing.current = null;
    if (message) say(message);
  };
  const arm = (kind: Kind, label: string) => {
    setMode('edit');
    setArmed(kind);
    setSelected(null);
    setSelectedRuns([]);
    say(
      kind === 'text'
        ? 'Click the page where the text goes. Press Escape to cancel.'
        : `Click the page where the ${label.toLowerCase()} goes, or drag to draw it. Press Escape to cancel.`,
    );
  };
  /** Show page `n` (counted from 0). `typing`: the page number field keeps what was typed. */
  const goTo = (n: number, typing = false) => {
    const next = clamp(n, 0, Math.max(0, pageCount - 1));
    if (!typing) setPageDraft(null);
    if (embed) pageElements()[next]?.scrollIntoView({ block: 'start' });
    if (next === page) return;
    boxedEarly.current = null;
    setPage(next);
    setSelected(null);
    setSelectedRuns([]);
    setInline(null);
    disarm();
    say(`Page ${next + 1} of ${pageCount}.`);
  };
  /** In the workspace: work on page `n` from now on, keeping a chosen tool. */
  const activate = (n: number) => {
    if (n === page || n >= pageCount) return;
    setPage(n);
    setSelected(null);
    setInline(null);
  };
  /** The page a button or a paste adds to: the one worked on while it is in view. */
  const addPage = () => {
    const at = pageElements()[page]?.getBoundingClientRect();
    const middle = window.innerHeight / 2;
    return at && at.top <= middle && at.bottom >= middle ? page : pageInView();
  };
  /** A point on the page, from a pointer event. */
  const pointAt = (e: PointerEvent<HTMLElement>): Point | null => {
    const r = stage.current?.getBoundingClientRect();
    if (!r || r.width === 0 || r.height === 0) return null;
    return {
      x: clamp((e.clientX - r.left) / r.width, 0, 1),
      y: clamp((e.clientY - r.top) / r.height, 0, 1),
    };
  };
  const onStageDown = (e: PointerEvent<HTMLDivElement>) => {
    if (!armed || e.button !== 0) {
      const add = e.shiftKey || e.ctrlKey || e.metaKey;
      if (!add) setSelected(null);
      // A drag on the page picks existing text (when shown) or selects items.
      const p = e.button === 0 ? pointAt(e) : null;
      if (p) {
        boxedEarly.current = null;
        e.preventDefault();
        e.currentTarget.setPointerCapture(e.pointerId);
        boxing.current = {
          target: textMode ? 'runs' : 'items',
          start: p,
          startX: e.clientX,
          startY: e.clientY,
          moved: false,
          add,
        };
      }
      return;
    }
    const p = pointAt(e);
    if (!p) return;
    e.preventDefault();
    e.currentTarget.setPointerCapture(e.pointerId);
    placing.current = { start: p, startX: e.clientX, startY: e.clientY, moved: false };
  };
  const onStageMove = (e: PointerEvent<HTMLDivElement>) => {
    const bx = boxing.current;
    if (bx) {
      const p = pointAt(e);
      if (!p) return;
      if (!bx.moved && Math.abs(e.clientX - bx.startX) + Math.abs(e.clientY - bx.startY) < 3) {
        return;
      }
      bx.moved = true;
      setGhost({ a: bx.start, b: p });
      return;
    }
    const pl = placing.current;
    const p = pl && pointAt(e);
    if (!pl || !p || armed === 'text') return;
    if (!pl.moved && Math.abs(e.clientX - pl.startX) + Math.abs(e.clientY - pl.startY) < 3) return;
    pl.moved = true;
    setGhost({ a: pl.start, b: p });
  };
  const onStageUp = (e: PointerEvent<HTMLDivElement>) => {
    const bx = boxing.current;
    if (bx) {
      boxing.current = null;
      setGhost(null);
      if (!bx.moved) {
        if (!bx.add && bx.target === 'runs') setSelectedRuns([]);
        return;
      }
      const area = boxFrom(bx.start, pointAt(e) ?? bx.start);
      const middleIn = (b: Box) => contains(area, b.x + b.width / 2, b.y + b.height / 2, 0);
      if (bx.target === 'items') {
        // Items whose middle is inside the box are selected.
        const inside = onPage
          .filter(isDrawn)
          .filter((it) => {
            const b = shownBox(it.id);
            return b !== null && middleIn(b);
          })
          .map((it) => it.id);
        const next = bx.add ? [...new Set([...selection, ...inside])] : inside;
        setSelection(next);
        say(
          next.length === 0
            ? 'No items selected.'
            : next.length === 1
              ? 'One item selected.'
              : `${next.length} items selected.`,
        );
        return;
      }
      if (!text.error && (!pageText || !seen)) {
        // The page's text is still being read: pick in this box once it is.
        boxedEarly.current = { area, add: bx.add };
        say('Still reading the text on this page. The text in the box is picked when it is read.');
        return;
      }
      pickInBox(area, bx.add);
      return;
    }
    const pl = placing.current;
    const kind = armed;
    if (!pl || !kind) return;
    const end = pointAt(e) ?? pl.start;
    disarm();
    add(kind, undefined, placement(kind, pl.start, end, pl.moved, ptHeight), [], kind === 'text');
  };

  /** The edit op's input for the current items. */
  const prepare = async (signal?: AbortSignal) => {
    const original = await bytes!;
    // Send only the images still in use, renumbered.
    const used = [...new Set(items.flatMap((it) => (it.kind === 'image' ? [it.image] : [])))];
    const buffers = await Promise.all(used.map((i) => images[i]!.blob.arrayBuffer()));
    const onPicture = (it: Item) =>
      picturePages.has(it.page) && (it.kind === 'removeText' || it.kind === 'redact');
    const own = ownFontSaves(items, picturePages);
    // Text in an installed font sends that font (once each), and is drawn in it.
    const fonts: ArrayBuffer[] = [];
    const fontIndex = new Map<string, number>();
    const local = (it: Item) => {
      const route = it.kind === 'text' && !onPicture(it) ? routeOf(it) : null;
      if (route?.route !== 'installed') return undefined;
      let index = fontIndex.get(route.font.postscriptName);
      if (index === undefined) {
        index = fonts.push(route.font.bytes.slice(0)) - 1;
        fontIndex.set(route.font.postscriptName, index);
      }
      return { font: index, ...(it.kind === 'text' && it.squeeze ? { scale: it.squeeze } : {}) };
    };
    const edits: EditItem[] = items
      .filter((it) => !onPicture(it) && !own.replaced(it))
      .map((it) => {
        const installed = local(it);
        const plain =
          it.kind === 'redact' ? { ...it, hash: text.pages.get(it.page)?.hash ?? '' } : it;
        const out = withoutId(plain);
        return installed && out.kind === 'text' ? { ...out, installed } : out;
      })
      .map((it) => (it.kind === 'image' ? { ...it, image: used.indexOf(it.image) } : it));
    edits.push(...own.rewrites);
    const { renderPicture } = picturePages.size > 0 ? await import('../lib/thumbnails.ts') : {};
    for (const p of [...picturePages].sort((a, b) => a - b)) {
      // Drawn from the page with its text removals already made, so removed text can't come
      // back as pixels.
      const removals = items.filter((it) => it.kind === 'removeText' && it.page === p);
      let source = original;
      if (removals.length > 0) {
        const copy = original.slice(0);
        const edits = removals.map(withoutId);
        const pages = await pageList(edits, signal);
        const out = await pool().run(
          'edit',
          {
            file: { name: 'page.pdf', bytes: copy },
            images: [],
            edits,
            ...(pages ? { pages } : {}),
          },
          { transfer: [copy], ...(signal ? { signal } : {}) },
        );
        source = out.files[0]!.bytes.slice().buffer;
      }
      const boxes = items.flatMap((it) =>
        it.kind === 'redact' && it.page === p
          ? [{ x: it.x, y: it.y, width: it.width, height: it.height }]
          : [],
      );
      const png = await renderPicture!(source, p, boxes, signal);
      buffers.push(await png.arrayBuffer());
      edits.push({
        kind: 'redactPage',
        page: p,
        hash: text.pages.get(p)!.hash,
        image: buffers.length - 1,
        boxes,
      });
    }
    const copy = original.slice(0);
    return {
      args: { file: { name: file!.file.name, bytes: copy }, images: buffers, edits, fonts },
      transfer: [copy, ...buffers, ...fonts],
    };
  };

  /**
   * pdf.js's page list (count and every page's object), which core requires with any removing
   * edit and compares with its own: otherwise an edit could land on another page, or removed
   * text stay on a page only one of them shows.
   */
  const pageList = async (edits: EditItem[], signal?: AbortSignal): Promise<EditArgs['pages']> => {
    const removing = edits.some(
      (e) =>
        e.kind === 'redact' ||
        e.kind === 'redactPage' ||
        e.kind === 'removeText' ||
        e.kind === 'rewriteText',
    );
    if (!removing) return undefined;
    const { openDocument } = await import('../lib/thumbnails.ts');
    const { readAhead } = await import('../lib/existingText.ts');
    const d = await openDocument(await bytes!);
    try {
      const refs: [number, number, number][] = [];
      const all = Array.from({ length: d.doc.numPages }, (_, i) => i);
      const ref = async (p: number) => {
        if (signal?.aborted) throw new PdfToolsError('cancelled');
        const r = (await d.doc.getPage(p + 1)).ref;
        if (!r) throw new PdfToolsError('internal');
        return r;
      };
      for await (const [p, r] of readAhead(all, ref, 32)) refs.push([p, r.num, r.gen]);
      return { count: d.doc.numPages, refs };
    } finally {
      await d.destroy();
    }
  };

  const save = async (signal: AbortSignal, onProgress: (f: number) => void): Promise<OpOutput> => {
    const { args, transfer } = await prepare(signal);
    const removed = new Map<number, { removed: TextRun[]; all: TextRun[] }>();
    const mark = (page: number, runs: TextRun[]) => {
      const prior = removed.get(page);
      removed.set(page, {
        removed: [...(prior?.removed ?? []), ...runs],
        all: text.pages.get(page)?.runs ?? runs,
      });
    };
    const unchanged = ownFontSaves(items, picturePages).unchanged;
    for (const it of items) {
      if (it.kind === 'removeText' && !unchanged.has(it.id)) mark(it.page, it.removed);
      // A redaction's text goes too, and is looked for elsewhere in the file.
      if (it.kind === 'redact') mark(it.page, underOf(it)?.runs ?? []);
    }
    // Saving is most of the work when nothing is removed; otherwise reading the result back is:
    // the proof (every page of two files) gets the first half of the rest, checkRemoved the
    // second.
    const share = removed.size > 0 || picturePages.size > 0 ? 0.3 : 1;
    const proofEnd = share + (1 - share) / 2;
    // pdf.js and core must agree which page is which, or an edit would land on another page,
    // or removed text would stay on a page only one of them shows: for any removal, core
    // compares pdf.js's whole page list (count and every page's object) with its own.
    const pages = await pageList(args.edits, signal);
    const out = await pool().run('edit', pages ? { ...args, pages } : args, {
      transfer,
      signal,
      onProgress: (f) => onProgress(f * share),
    });
    // Core checked its own result; pdf.js, a second reader, must agree the runs' words are gone,
    // and looks through the whole file for other copies of them.
    // Text-only redactions, by page.
    const textBoxes = new Map<number, FractionBox[]>();
    for (const it of items) {
      if (it.kind === 'redact' && !picturePages.has(it.page)) {
        textBoxes.set(it.page, [...(textBoxes.get(it.page) ?? []), it]);
      }
    }
    const outcome = out.data as EditResult;
    if (outcome.proof) {
      // The removal proof (ADR 0009, 1.6.1), on a copy saved for checks only: the same
      // removals, text-only boxes left unpainted, nothing added, and an edited line removed
      // rather than rewritten. pdf.js must read it as the original minus exactly the runs core
      // removed; otherwise core edited another document than the one shown. A save that only
      // removes text is its own proof copy.
      const onlyRemovals = args.edits.every((e) => e.kind === 'removeText');
      let proofBytes = out.files[0]!.bytes;
      let proofData = outcome.proof;
      if (!onlyRemovals) {
        const again = await prepare(signal);
        const edits = again.args.edits.flatMap((e): EditItem[] =>
          e.kind === 'rewriteText'
            ? [{ kind: 'removeText', page: e.page, hash: e.hash, runs: [e.run] }]
            : e.kind === 'redact' || e.kind === 'removeText' || e.kind === 'redactPage'
              ? [e]
              : [],
        );
        const proof = await pool().run(
          'edit',
          { ...again.args, edits, unpainted: true, ...(pages ? { pages } : {}) },
          { transfer: again.transfer, signal },
        );
        proofBytes = proof.files[0]!.bytes;
        proofData = (proof.data as EditResult).proof ?? { removedRuns: [] };
      }
      const removedBoxes = new Map<number, FractionBox[]>();
      for (const { page, ids } of proofData.removedRuns) {
        const runs = text.pages.get(page)?.runs ?? [];
        removedBoxes.set(
          page,
          ids.map((id) => {
            const run = runs.find((x) => x.id === id);
            if (!run) throw new PdfToolsError('invalid_input', READ_TWO_WAYS);
            return run.box;
          }),
        );
      }
      // A page with a Redact box is edited even when the box took nothing: core normalises
      // the page in the proof copy as drawing the box does in the download (review of #68),
      // so it is rendered and compared outside the boxes, not compared operation by operation.
      for (const p of textBoxes.keys()) if (!removedBoxes.has(p)) removedBoxes.set(p, []);
      const { proveRemoval } = await import('../lib/proof.ts');
      await proveRemoval(
        await bytes!,
        proofBytes,
        {
          removed: removedBoxes,
          pictures: new Set(picturePages),
          covers: textBoxes,
        },
        { signal, onProgress: (f) => onProgress(share + f * (proofEnd - share)) },
      );
      await checkUnderBoxes(proofBytes, onlyRemovals);
    }
    async function checkUnderBoxes(proofBytes: Uint8Array, own: boolean) {
      if (textBoxes.size === 0 && picturePages.size === 0) return;
      // Whatever pdf.js draws inside a box in the proof copy was left behind, whichever reader
      // read the page wrongly; and a page saved as a picture has no text at all.
      const { openDocument, drawnUnder } = await import('../lib/thumbnails.ts');
      const o = await openDocument(own ? proofBytes.slice() : proofBytes, !own);
      try {
        for (const [p, boxes] of textBoxes) {
          if (
            (await drawnUnder(o.doc, p, boxes, signal)) > 0 ||
            (await textUnder(o.doc, p + 1, boxes)).length > 0
          ) {
            throw new PdfToolsError(
              'internal',
              `Something could still be seen under a redaction box on page ${p + 1}, so no file was made. Turn the page into a picture to redact it.`,
            );
          }
        }
        for (const p of picturePages) {
          const c = await (await o.doc.getPage(p + 1)).getTextContent();
          if (c.items.some((t) => 'str' in t && t.str.trim() !== '')) {
            throw new PdfToolsError(
              'internal',
              `Page ${p + 1} still has text after being turned into a picture, so no file was made.`,
            );
          }
        }
      } finally {
        await o.destroy();
      }
    }
    // Turning a page into a picture took entries out of resources other pages share, keeping
    // what core read in those pages' content. pdf.js, drawing them before and after, must agree
    // that none of them changed: a name that reading missed would show here, not leak.
    const shared = (out.data as EditResult).shared;
    if (shared.length > 0) {
      const edited = new Set(args.edits.map((e) => e.page));
      const { openDocument } = await import('../lib/thumbnails.ts');
      const { changedPages } = await import('../lib/samePages.ts');
      const original = await openDocument(await bytes!);
      try {
        const compare = async (saved: Uint8Array, list: number[]) => {
          if (list.length === 0) return;
          const s = await openDocument(saved);
          try {
            const changed = await changedPages(original.doc, s.doc, list, { signal });
            if (changed.length > 0) {
              throw new PdfToolsError(
                'internal',
                `Turning a page into a picture would have changed page ${changed[0]! + 1}, which shares parts with it, so no file was made.`,
              );
            }
          } finally {
            await s.destroy();
          }
        };
        await compare(
          out.files[0]!.bytes,
          shared.filter((p) => !edited.has(p)),
        );
        // Pages with edits of their own are compared in a copy saved with only the pages
        // turned into pictures.
        const busy = shared.filter((p) => edited.has(p));
        if (busy.length > 0) {
          const again = await prepare(signal);
          const only = await pool().run(
            'edit',
            {
              ...again.args,
              edits: again.args.edits.filter((e) => e.kind === 'redactPage'),
              ...(pages ? { pages } : {}),
            },
            { transfer: again.transfer, signal },
          );
          await compare(only.files[0]!.bytes, busy);
        }
      } finally {
        await original.destroy();
      }
    }
    if (removed.size === 0) return out;
    // Text the user added (new boxes and rewritten lines) may repeat removed words.
    const added = new Map<number, string[]>();
    for (const it of items) {
      if (it.kind === 'text') added.set(it.page, [...(added.get(it.page) ?? []), it.text]);
    }
    const check = await checkRemoved(await bytes!, out.files[0]!.bytes, removed, {
      added,
      signal,
      onProgress: (f) => onProgress(proofEnd + f * (1 - proofEnd)),
    });
    const data: SavedResult = { ...(out.data as EditResult), check };
    return { ...out, data };
  };
  const go = () => runLocal(save);

  const badText = items.find((it) => {
    if (it.kind !== 'text') return false;
    const route = routeOf(it)?.route;
    return (
      route !== 'original' && route !== 'installed' && unsupportedCharacters(it.text).length > 0
    );
  });
  const emptyText = items.find((it) => it.kind === 'text' && it.text.trim() === '');
  const showResult =
    !embed &&
    items.length > 0 &&
    (mode ?? (state.status === 'done' ? 'result' : 'edit')) === 'result';
  const savedFile = state.status === 'done' ? state.files[0] : undefined;
  /** The edits can't be made yet (text the fonts can't show, or an empty text box). */
  const blockedText = badText ?? emptyText ?? blockedRedact;
  const result = useResult(
    showResult && !!file && !blockedText,
    // Made again when the edits change, and taken from the saved file once there is one.
    savedFile?.url ?? items,
    async (signal) => {
      if (savedFile) return savedFile.blob.arrayBuffer();
      const { args, transfer } = await prepare(signal);
      const pages = await pageList(args.edits, signal);
      const out = await pool().run('edit', pages ? { ...args, pages } : args, { transfer, signal });
      return out.files[0]!.bytes.slice().buffer;
    },
    page,
    drawWidth,
  );

  /** Start editing a (new) file from scratch. */
  const open = (f: PickedFile | null) => {
    boxedEarly.current = null;
    setFile(f);
    setPage(0);
    setSelected(null);
    setSelectedRuns([]);
    setInline(null);
    setMode('edit');
    setSavedItems(null);
    disarm();
    dispatch({ type: 'clear' });
    setImages([]);
    nextImage.current = 0;
    imageSlots.current = 0;
    forgetImages();
    reset();
  };
  /** Back to editing after a save; the edits stay, and there is nothing new to lose yet. */
  const keepEditing = () => {
    setSavedItems(items);
    refocus.current = true;
    reset();
    setMode('edit');
  };

  /**
   * After a save that left copies of removed words: keep editing, on that page, with the text
   * holding them picked.
   */
  const showCopies = async (index: number, phrases: string[][]) => {
    keepEditing();
    refocus.current = false;
    boxedEarly.current = null;
    setTextMode(true);
    goTo(index);
    const info = (await text.load([index])).get(index);
    if (!info || !bytes) return;
    const { openDocument } = await import('../lib/thumbnails.ts');
    const d = await openDocument(await bytes);
    try {
      const found = phraseRuns(labelRuns(info.runs, await seenText(d.doc, index + 1)), phrases);
      setSelectedRuns(found.map((l) => l.run.id));
      say(
        found.length === 0
          ? `Page ${index + 1}. The words could not be matched to text that can be picked here.`
          : `Page ${index + 1}. ${found.length} ${found.length === 1 ? 'piece' : 'pieces'} of text with the same words ${found.length === 1 ? 'is' : 'are'} picked.`,
      );
    } finally {
      await d.destroy();
    }
  };

  /** Carry on from the saved file: removals change the page, so later edits start from it. */
  const editSaved = async () => {
    if (!savedFile) return;
    const next = pickFiles(
      [new File([savedFile.blob], savedFile.name, { type: 'application/pdf' })],
      isPdf,
    ).picked[0];
    if (!next) return;
    const at = page;
    refocus.current = true;
    open(next);
    setPage(at);
    say(`Now editing ${savedFile.name}. Your earlier edits are part of it and can’t be undone.`);
  };

  const inlineItem =
    onPage.find(
      (it): it is Extract<DrawnItem, { kind: 'text' }> => it.id === inline && it.kind === 'text',
    ) ?? null;
  const otherPages = items.length - onPage.length;
  const saved = state.status === 'done' ? (state.data as SavedResult | undefined) : undefined;
  const removedAfterSave = (saved?.removed ?? []).reduce((n, r) => n + r.runs, 0);
  const rewrittenAfterSave = (saved?.rewritten ?? []).reduce((n, r) => n + r.runs, 0);
  const annotsAfterSave: Partial<Record<AnnotationKind, number>> = {};
  for (const r of saved?.removedAnnotations ?? []) {
    for (const [k, n] of Object.entries(r.kinds) as [AnnotationKind, number][]) {
      annotsAfterSave[k] = (annotsAfterSave[k] ?? 0) + n;
    }
  }
  const annotsRemovedAfterSave = Object.values(annotsAfterSave).reduce((a, b) => a + b, 0);
  const copiesAfterSave = saved?.check?.remaining ?? [];
  const covering = (item: DrawnItem) =>
    item.kind === 'cover' && item.page === page && view.annotations.some((a) => overlaps(a, item));
  const coveredAfterSave =
    state.status === 'done' ? ((state.data as EditResult | undefined)?.coveredAnnotations ?? 0) : 0;
  const runState = (r: TextRun) =>
    removedIds.has(r.id) ? 'removed' : r.editable === true ? 'removable' : 'fixed';
  const runStateLabel = (r: TextRun) =>
    removedIds.has(r.id)
      ? ', will be removed'
      : r.editable !== true
        ? ', can’t be removed'
        : r.hidden
          ? ', hidden text layer'
          : '';
  const ptWidth = info?.width ?? 612;
  const ptHeight = info?.height ?? 792;

  /** One "add" tool: arms it for a click or drag on the page; the keyboard puts it in the middle. */
  const toolButton = (kind: Kind) => {
    const { label } = KINDS.find((k) => k.kind === kind)!;
    // Plain shapes and marks show only their icon (named for screen readers, with a tooltip);
    // the rest keep their word, as their icon alone would not say what they do.
    const iconOnly = ICON_ONLY.has(kind);
    return (
      <button
        key={kind}
        type="button"
        className={iconOnly ? 'button edit-tool-icon' : 'button'}
        aria-label={iconOnly ? label : undefined}
        title={iconOnly ? label : undefined}
        aria-pressed={kind === 'image' ? undefined : armed === kind}
        onClick={(e) => {
          if (kind === 'image') {
            disarm();
            imageInput.current?.click();
          } else if (e.detail === 0 || armed === kind) {
            // Keyboard, or a second click: put it in the middle of the page.
            disarm();
            add(kind);
          } else {
            arm(kind, label);
          }
        }}
      >
        <Icon name={TOOL_ICONS[kind]} />
        {!iconOnly && ` ${label}`}
      </button>
    );
  };

  const ready = items.length > 0 && !badText && !emptyText && !blockedRedact;

  const addBar = (
    <div
      role="group"
      aria-label="Add to this page"
      className="edit-add"
      // In the workspace a button adds to the page in view (run first, so `add` sees that page).
      onClickCapture={embed ? () => flushSync(() => activate(addPage())) : undefined}
    >
      <div role="group" aria-label="Add" className="edit-tools cluster">
        {toolButton('text')}
        {toolButton('image')}
        {/* The four shape icons wrap as one, so none is left alone on a row. */}
        <span className="edit-shapes cluster">
          {(['rectangle', 'ellipse', 'line', 'highlight'] as const).map(toolButton)}
        </span>
      </div>
      <div role="group" aria-label="Fill in" className="edit-tools cluster">
        {toolButton('tick')}
        {toolButton('cross')}
        <button
          type="button"
          className="button"
          // The full name for screen readers and voice control; it contains the word shown.
          aria-label="Today’s date"
          onClick={() => {
            disarm();
            addDate();
          }}
        >
          <Icon name="calendar" /> Date
        </button>
        {/* In the workspace, Sign is a tool of its own: signing is the last change. */}
        {!embed && (
          <button
            type="button"
            className="button"
            onClick={() => {
              disarm();
              setSigning(true);
            }}
          >
            <Icon name="signature" /> Signature
          </button>
        )}
      </div>
      <div role="group" aria-label="Hide or remove" className="edit-tools cluster">
        {toolButton('cover')}
        {!removalOn ? (
          // Never hidden: they say why they don't work, and take focus to it (plan 4.4).
          (['redact', 'existing'] as const).map((k) => (
            <button
              key={k}
              type="button"
              className="button"
              aria-disabled="true"
              aria-describedby="edit-removal-off"
              onClick={() => document.getElementById('edit-removal-off')?.focus()}
            >
              <Icon name={k === 'redact' ? TOOL_ICONS.redact : 'textSelect'} />{' '}
              {k === 'redact' ? KINDS.find((x) => x.kind === 'redact')!.label : 'Existing text'}
            </button>
          ))
        ) : (
          <>
            {toolButton('redact')}
            <button
              type="button"
              className="button"
              aria-pressed={textMode}
              onClick={() => {
                disarm();
                boxedEarly.current = null;
                setMode('edit');
                setTextMode(!textMode);
                setSelectedRuns([]);
                say(
                  textMode
                    ? 'Existing text hidden.'
                    : 'Existing text shown. Pick a piece of text on the page or in “Text on this page” to remove or edit it.',
                );
              }}
            >
              <Icon name="textSelect" /> Existing text
            </button>
          </>
        )}
      </div>
      <SignatureDialog
        open={signing}
        onClose={() => setSigning(false)}
        onAdd={(png) => {
          setSigning(false);
          void pickImage(png, 0.25);
        }}
      />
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
  );
  const imageProblem = imageError && (
    <p className="stamp stamp-error" role="alert">
      {imageError}
    </p>
  );
  const help = (
    <>
      <details className="edit-help">
        <summary>Keyboard and screen reader help</summary>
        <p className="hint" id="edit-keys">
          Select an item, then use the arrow keys to move it (hold Shift for bigger steps), Alt with
          the arrow keys to resize it, Enter to edit its settings (Escape comes back) and Delete to
          remove it. Choosing a tool with Enter or Space puts it in the middle of the page.
          {embed ? ' ' : ' Page Up and Page Down change the page. '}To work on several items, tick
          them in “Items on this page” (or Shift-click them); the arrow keys and Delete then act on
          all of them. Control+D duplicates, Control+C and Control+V copy and paste onto the page
          shown (Command on a Mac). In existing text, Shift with Enter or a click adds a piece of
          text to what is picked. If your screen reader uses the arrow keys, pick the item in “Items
          on this page” and type its position and size in the settings instead.
        </p>
      </details>
      <p className="visually-hidden" id="edit-inline-help">
        Press Escape or Control+Enter when you are done.
      </p>
    </>
  );
  const armedNote = armed && (
    <p className="edit-armed cluster">
      <span>
        {armed === 'text'
          ? 'Click the page where the text goes.'
          : `Click the page where the ${KINDS.find((k) => k.kind === armed)!.label.toLowerCase()} goes, or drag to draw it.`}
      </span>
      <button type="button" className="button button-quiet" onClick={() => disarm('Cancelled.')}>
        Cancel
      </button>
    </p>
  );
  const pointsOf = (n: number) => {
    const size = infoOf(n);
    return { width: size?.width ?? 612, height: size?.height ?? 792 };
  };
  const shownItems = items.filter(isDrawn).map((item) => ({
    page: item.page,
    view: (
      <ItemView
        key={item.id}
        item={item}
        image={item.kind === 'image' ? images[item.image]?.url : undefined}
        pagePt={pointsOf(item.page)}
        selected={selection.includes(item.id)}
        editing={item.id === inline}
        onFocus={() => {
          // Focus that comes with a Shift-click must not undo it.
          if (toggling.current) toggling.current = false;
          else setSelection((l) => (l.includes(item.id) ? l : [item.id]));
        }}
        onKeyDown={(e) => onItemKeyDown(e, item)}
        onDoubleClick={() => {
          if (item.kind === 'text') setInline(item.id);
        }}
        onPointerDown={(e, mode) => onPointerDown(e, item, mode)}
        onPointerMove={onPointerMove}
        onPointerUp={endDrag}
      />
    ),
  }));
  const typing = inlineItem && (
    <InlineText
      key={inlineItem.id}
      item={inlineItem}
      onStart={() => dispatch({ type: 'checkpoint' })}
      onChange={(value) => update(inlineItem.id, { text: value }, false)}
      onDone={(restore) => {
        setInline(null);
        if (restore) focusItem(inlineItem.id, 'ifLost');
      }}
    />
  );
  /**
   * Each page with its items: the one worked on, or every page in the workspace. The one worked
   * on also has what is being drawn or picked.
   */
  const stages = (embed ? Array.from({ length: pageCount }, (_, i) => i) : [page]).map((n) => {
    const active = n === page;
    const size = infoOf(n);
    const url = embed ? embed.thumbs.urls[n] : view.url;
    return (
      <div
        // On the Edit page one stage shows every page in turn; in the workspace each has its own.
        key={embed ? n : 'page'}
        className="edit-stage"
        ref={active ? stage : undefined}
        tabIndex={-1}
        style={{
          aspectRatio: String(size?.aspect ?? 1 / Math.SQRT2),
          ['--pt' as string]: `calc(100cqw / ${pointsOf(n).width})`,
        }}
        data-armed={armed ?? undefined}
        // Another page in the workspace: switch to it first, so the handlers below (and
        // the items') run again with that page as theirs.
        onPointerDownCapture={active ? undefined : () => flushSync(() => activate(n))}
        onFocusCapture={active ? undefined : () => activate(n)}
        onPointerDown={onStageDown}
        onPointerMove={onStageMove}
        onPointerUp={onStageUp}
        onPointerCancel={() => disarm()}
      >
        {url ? (
          <img
            src={url}
            alt={embed ? `Page ${n + 1}` : `Page ${n + 1} of ${pageCount}`}
            className="edit-page"
            draggable={false}
          />
        ) : (
          <span className="page-placeholder" />
        )}
        {active &&
          removedOnPage.flatMap((it) =>
            it.removed.map((r) => (
              <span
                key={`${it.id}-${r.id}`}
                className="edit-removed"
                aria-hidden="true"
                style={boxStyle(r.box)}
              />
            )),
          )}
        {shownItems.filter((d) => d.page === n).map((d) => d.view)}
        {active && guide?.x != null && (
          <span
            className="edit-guide edit-guide-x"
            aria-hidden="true"
            style={{ left: `${guide.x * 100}%` }}
          />
        )}
        {active && guide?.y != null && (
          <span
            className="edit-guide edit-guide-y"
            aria-hidden="true"
            style={{ top: `${guide.y * 100}%` }}
          />
        )}
        {active &&
          ghost &&
          (armed === 'line' ? (
            <svg
              className="edit-ghost-line"
              viewBox="0 0 100 100"
              preserveAspectRatio="none"
              aria-hidden="true"
            >
              <line
                x1={ghost.a.x * 100}
                y1={ghost.a.y * 100}
                x2={ghost.b.x * 100}
                y2={ghost.b.y * 100}
                vectorEffect="non-scaling-stroke"
              />
            </svg>
          ) : (
            <span
              className="edit-ghost"
              aria-hidden="true"
              style={boxStyle(boxFrom(ghost.a, ghost.b))}
            />
          ))}
        {active && typing}
        {active &&
          textMode &&
          labeled.map((l) => (
            <button
              key={l.run.id}
              type="button"
              className="edit-run"
              data-state={runState(l.run)}
              data-selected={selectedRuns.includes(l.run.id) || undefined}
              aria-pressed={selectedRuns.includes(l.run.id)}
              aria-label={`Existing text “${short(l.label)}”${runStateLabel(l.run)}`}
              style={boxStyle(l.run.box)}
              onPointerDown={(e) => e.stopPropagation()}
              onClick={(e) => pickRun(l.run.id, e.shiftKey || e.ctrlKey || e.metaKey)}
            />
          ))}
      </div>
    );
  });
  const settings = (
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
      <h3>
        {textMode && runChoices.length > 1
          ? `${runChoices.length} pieces of existing text`
          : textMode && runChoice
            ? `Existing text “${short(runChoice.label)}”`
            : chosen.length > 1
              ? `${chosen.length} items selected`
              : current
                ? describe(current)
                : 'Settings'}
      </h3>
      {textMode && runChoices.length > 1 ? (
        <RunsSettings
          choices={runChoices}
          problem={(r) => (removedIds.has(r.id) ? 'removed' : canRemove(r) ? null : 'locked')}
          onRemove={(replace) => removeRuns(runChoices, replace)}
          onLine={pickLines}
          onClear={() => setSelectedRuns([])}
        />
      ) : textMode && runChoice ? (
        <RunSettings
          choice={runChoice}
          removal={removedOnPage.find((it) => it.runs.includes(runChoice.run.id))}
          blocked={pageText ? removalSet(pageText.runs, runChoice.run).blocked : undefined}
          onRemove={(replace) => removeRuns([runChoice], replace)}
          onLine={pickLines}
          onKeep={(it) => remove(it)}
        />
      ) : current?.kind === 'removeText' ? (
        <div className="edit-fields">
          <p className="hint">
            This text will be taken out of the page when you {embed ? 'apply' : 'save'}. The area it
            covered is shown struck through.
          </p>
          <div className="cluster edit-actions">
            <button type="button" className="button button-quiet" onClick={() => remove(current)}>
              Keep this text
            </button>
          </div>
        </div>
      ) : chosen.length > 1 ? (
        <>
          <p className="hint">
            Drag one of them, or use the arrow keys on one, to move them together.
          </p>
          <SelectionActions
            count={chosen.length}
            page={page}
            pageCount={pageCount}
            total={items.length}
            onDuplicate={() => duplicate(chosen)}
            onRepeat={(pages) => repeatOn(chosen, pages)}
            onDelete={() => removeGroup(chosen)}
          />
        </>
      ) : current ? (
        <>
          <Properties
            key={current.id}
            item={current}
            covering={covering(current)}
            pageWidth={ptWidth}
            onChange={(patch, record) => update(current.id, patch, record)}
            onCheckpoint={() => dispatch({ type: 'checkpoint' })}
            onDelete={() => remove(current)}
            onOrder={(to) => {
              dispatch({ type: 'order', id: current.id, to });
              changed();
              say(to === 'front' ? 'Moved to front.' : 'Moved to back.');
            }}
          />
          {current.kind === 'redact' && (
            <RedactSettings
              page={current.page}
              under={underOf(current)}
              error={text.pages.has(current.page) ? undefined : text.error?.message}
              picture={picturePages.has(current.page)}
              onPicture={(on) => {
                const patches = items.flatMap((it) =>
                  it.kind === 'redact' && it.page === current.page
                    ? [{ id: it.id, patch: { picture: on } }]
                    : [],
                );
                dispatch({ type: 'patchMany', patches, record: true });
                changed();
                say(
                  on
                    ? `Page ${current.page + 1} will be saved as a picture.`
                    : `Page ${current.page + 1} will not be saved as a picture.`,
                );
              }}
            />
          )}
          {isDrawn(current) && (
            <SelectionActions
              count={1}
              page={page}
              pageCount={pageCount}
              total={items.length}
              onDuplicate={() => duplicate([current])}
              onRepeat={(pages) => repeatOn([current], pages)}
            />
          )}
        </>
      ) : textMode ? (
        <p className="hint">
          Pick text on the page, or in “Text on this page”, to remove or edit it.
        </p>
      ) : (
        <p className="hint">
          Add something with the buttons above, or select an item to change it.
          {removalOn && ' To remove or edit text already on the page, choose “Existing text”.'}
        </p>
      )}
      {textMode && <RemovalCaveat />}
    </div>
  );
  const itemList = (
    <div className="edit-panel">
      <h3 id="edit-items">{embed ? `Items on page ${page + 1}` : 'Items on this page'}</h3>
      {onPage.length === 0 ? (
        <p className="hint">None yet.</p>
      ) : (
        <ul className="edit-items" aria-labelledby="edit-items">
          {onPage.map((item) => (
            <li key={item.id} className="cluster">
              {isDrawn(item) && (
                <input
                  type="checkbox"
                  className="edit-item-check"
                  checked={selection.includes(item.id)}
                  aria-label={`Select ${describe(item)}`}
                  onChange={() => toggleSelected(item.id)}
                />
              )}
              <button
                type="button"
                className="edit-item-name"
                aria-pressed={item.id === selected}
                onClick={() => {
                  setSelected(item.id);
                  setSelectedRuns([]);
                  if (isDrawn(item)) focusItem(item.id);
                }}
              >
                {describe(item)}
              </button>
              <button
                type="button"
                className="button button-quiet"
                aria-label={
                  item.kind === 'removeText'
                    ? `Keep text “${short(item.label)}”`
                    : `Delete ${describe(item)}`
                }
                onClick={() => remove(item)}
              >
                {item.kind === 'removeText' ? 'Keep' : 'Delete'}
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
  );
  const spoken = (
    <p className="visually-hidden" role="status" aria-live="polite">
      {announcement}
    </p>
  );
  const saveHints = (
    <>
      {items.length === 0 && <p className="hint">Make at least one change first.</p>}
      {badText && (
        <p className="hint">
          Change the text on page {badText.page + 1} first: it has characters the standard PDF fonts
          cannot show.
        </p>
      )}
      {blockedRedact && !badText && !emptyText && (
        <p className="hint">
          {text.error && !underOf(blockedRedact)
            ? `What is under the redaction box on page ${blockedRedact.page + 1} could not be read, so it can’t be redacted.`
            : underOf(blockedRedact)
              ? `Something under a redaction box on page ${blockedRedact.page + 1} can’t be taken out on its own: turn the page into a picture, or move the box.`
              : 'Checking what is under the redaction boxes…'}
        </p>
      )}
      {emptyText && !badText && (
        <p className="hint">
          Type some text in the empty text box on page {emptyText.page + 1}, or delete it.
        </p>
      )}
    </>
  );

  /** Finding text, and the text on the page worked on, while existing text is shown. */
  const textPanels = (
    <>
      {textMode && (
        <FindPanel
          bytes={bytes}
          loadText={text.load}
          removed={removedByPage}
          onShow={(m) => {
            goTo(m.page);
            setSelected(null);
            setSelectedRuns([m.run.id]);
          }}
          onRemove={removeMatches}
        />
      )}
      {textMode && (
        <div className="edit-panel">
          <h3 id="edit-text-list">Text on this page</h3>
          {pageText && pageText.sharedWith.length > 0 && removedOnPage.length > 0 && (
            <p className="notice" role="note">
              Some of this page is drawn from content that{' '}
              {pageText.sharedWith.length === 1 ? 'page' : 'pages'}{' '}
              {pageText.sharedWith.map((i) => i + 1).join(', ')} also{' '}
              {pageText.sharedWith.length === 1 ? 'uses' : 'use'}. Text you remove here stays there
              if it is part of that shared content.
            </p>
          )}
          {text.error ? (
            <p className="hint hint-error" role="status">
              The text on this PDF could not be read: {text.error.message}
            </p>
          ) : !pageText || !view.seen ? (
            <p className="hint" role="status">
              Reading the text on this page…
            </p>
          ) : labeled.length === 0 ? (
            <p className="hint">
              {pageText.graphics.length > 0
                ? 'No text that can be removed was found on this page. Its text may be inside embedded graphics, which Paperhold can’t edit, or part of a picture (such as a scan).'
                : 'No text was found on this page. If it is a scan, its words are part of a picture and can’t be removed here.'}
            </p>
          ) : (
            <ul className="edit-items edit-text-list" aria-labelledby="edit-text-list">
              {labeled.map((l) => (
                <li key={l.run.id} className="cluster">
                  <button
                    type="button"
                    className="edit-item-name"
                    aria-pressed={selectedRuns.includes(l.run.id)}
                    onClick={(e) => pickRun(l.run.id, e.shiftKey || e.ctrlKey || e.metaKey)}
                  >
                    {short(l.label)}
                    <span className="visually-hidden">{runStateLabel(l.run)}</span>
                  </button>
                  {removedIds.has(l.run.id) ? (
                    <span className="hint">Removing</span>
                  ) : l.run.editable !== true ? (
                    <span className="hint">Can’t remove</span>
                  ) : null}
                </li>
              ))}
            </ul>
          )}
        </div>
      )}
    </>
  );

  // A short, accurate summary first; the full list is one click away, in the page. The
  // settings panel repeats the caveat for each mode when it is in use: Cover (Properties),
  // Redact area (RedactSettings) and Existing text (RemovalCaveat).
  const removalNotice = (
    <>
      <p className="notice-lead">
        Removing text takes it out of the page itself, not copies elsewhere in the file, form
        fields, comments, bookmarks, attachments or properties. A cover box only hides what is under
        it. Neither is certified redaction.
      </p>
      <details className="notice-more">
        <summary>What removal does and does not reach</summary>
        <p>
          Removing text takes the text you select out of the page itself, and the saved file is read
          back to check it is gone and to look for other copies of the same words in the pages’
          text. It does not reach words in pictures (such as scans), embedded graphics, form fields,
          comments, bookmarks, attachments, the document’s properties or hidden application data,
          and the file’s fonts may still hold the letter shapes they used. Text under a cover box
          can still be selected, copied or found by search.
        </p>
      </details>
    </>
  );

  // ----- In the workspace -----
  const applyEdits = () => {
    if (!embed || !ready) return;
    disarm();
    setInline(null);
    embed.apply(
      summarize(items),
      {
        covers: items.some((it) => it.kind === 'cover'),
        removes: removes(items),
      },
      save,
    );
  };
  useImperativeHandle(embed?.actions, () => ({
    undo: () => undoRedo('undo'),
    redo: () => undoRedo('redo'),
    apply: applyEdits,
  }));
  const onState = embed?.onState;
  const canUndo = history.past.length > 0;
  const canRedo = history.future.length > 0;
  useEffect(() => {
    onState?.({ count: items.length, canUndo, canRedo, ready });
  }, [onState, items.length, canUndo, canRedo, ready]);

  if (embed) {
    if (!embed.shown) return null;
    return (
      <div
        className="ws-edit"
        inert={embed.locked}
        // The panel is a portal, so its keys come through here too.
        onKeyDownCapture={(e) => {
          // Pasting into a settings field stays there; anywhere else it lands on the page in view.
          const target = e.target as HTMLElement;
          if (
            (e.ctrlKey || e.metaKey) &&
            e.key.toLowerCase() === 'v' &&
            !target.matches('input, textarea, select, [contenteditable]')
          )
            flushSync(() => activate(addPage()));
        }}
        onKeyDown={onEditorKeyDown}
      >
        <ol className="ws-pages" aria-label="Pages">
          {stages.map((stage, i) => (
            <li key={i} className="ws-page">
              {stage}
              <span className="ws-page-number" aria-hidden="true">
                {i + 1}
              </span>
            </li>
          ))}
        </ol>
        {embed.panel &&
          createPortal(
            <div className="edit-embed" inert={embed.locked}>
              {view.signed && (
                <p className="notice" role="note">
                  This PDF has a digital signature. Any edit, even a small one, makes that signature
                  invalid.
                </p>
              )}
              {addBar}
              {imageProblem}
              {armedNote}
              {settings}
              {items.length > 0 && itemList}
              {textPanels}
              {help}
              <div className="notice">{removalNotice}</div>
              {embed.removable === null ? (
                <p className="hint" id="edit-removal-off" tabIndex={-1} role="status">
                  Checking whether text can be removed from this file…
                </p>
              ) : (
                !embed.removable && (
                  <p className="notice" id="edit-removal-off" tabIndex={-1}>
                    {embed.refusal}
                  </p>
                )
              )}
              {items.length === 0 && (
                <p className="hint">
                  Edit and redact first, then arrange, stamp, fill and sign. A password is added
                  when you download.
                </p>
              )}
              {items.length > 0 && saveHints}
              <embed.ApplyButton busy={embed.locked} disabled={!ready} onClick={applyEdits} />
              {spoken}
            </div>,
            embed.panel,
          )}
      </div>
    );
  }

  return (
    <ToolPage tool={tool} notice={removalNotice}>
      <section className="sheet edit-wide" aria-labelledby="step-file">
        <h2 id="step-file">1. Choose a PDF</h2>
        <SingleFile
          accept={tool.accept}
          isAccepted={isPdf}
          label="Choose a PDF or drop it here"
          hint="Then add text, images and shapes, or remove or edit text already on the pages."
          file={file}
          onChange={open}
        />
        {view.error && (
          <p className="stamp stamp-error" role="alert">
            {view.error.message}
          </p>
        )}
        {view.signed && (
          <p className="notice" role="note">
            This PDF has a digital signature. Any edit, even a small one, makes that signature
            invalid.
          </p>
        )}
        {offer && (
          <div className="notice edit-restore" role="group" aria-labelledby="edit-restore-text">
            <p id="edit-restore-text">
              {offer.items.length === 1
                ? 'There is 1 edit to this file kept on this device'
                : `There are ${offer.items.length} edits to this file kept on this device`}{' '}
              from {new Date(offer.at).toLocaleString()}.
              {items.length > 0 && ' Restoring them replaces the changes made since.'}
              {state.status === 'done' &&
                ' Restoring them also takes away the Download link below, so download the saved file first.'}
            </p>
            <div className="cluster">
              <button type="button" className="button" onClick={() => restoreDraft(offer)}>
                Restore edits
              </button>
              <button type="button" className="button button-quiet" onClick={discardDraft}>
                Discard them
              </button>
            </div>
          </div>
        )}
      </section>

      {pageCount > 0 && (
        <section
          className="sheet edit-sheet edit-wide"
          aria-labelledby="step-edit"
          onKeyDown={onEditorKeyDown}
        >
          <h2 id="step-edit">2. Edit the pages</h2>
          <div className="edit-top" ref={top}>
            <div className="edit-bar cluster">{addBar}</div>
            <div className="toolbar cluster edit-toolbar">
              <div className="edit-left cluster">
                <div role="group" aria-label="View" className="edit-view cluster">
                  <button
                    type="button"
                    className="button button-quiet"
                    aria-pressed={!showResult}
                    onClick={() => setMode('edit')}
                  >
                    Edit
                  </button>
                  <button
                    type="button"
                    className="button button-quiet"
                    aria-pressed={showResult}
                    disabled={items.length === 0}
                    onClick={() => {
                      disarm();
                      setInline(null);
                      setMode('result');
                    }}
                  >
                    Result
                  </button>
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
              <div role="group" aria-label="Pages" className="edit-pages cluster">
                <button
                  type="button"
                  className="button button-quiet"
                  disabled={page === 0}
                  onClick={() => goTo(page - 1)}
                >
                  Previous<span className="visually-hidden"> page</span>
                </button>
                <label className="field inline-field">
                  <span>Page</span>
                  <input
                    type="number"
                    inputMode="numeric"
                    min={1}
                    max={pageCount}
                    value={pageDraft ?? String(page + 1)}
                    aria-describedby="edit-page-count"
                    onChange={(e) => {
                      setPageDraft(e.target.value);
                      const n = Number(e.target.value);
                      if (Number.isInteger(n) && n >= 1 && n <= pageCount) goTo(n - 1, true);
                    }}
                    onBlur={() => setPageDraft(null)}
                  />
                </label>
                <span id="edit-page-count">of {pageCount}</span>
                <button
                  type="button"
                  className="button button-quiet"
                  disabled={page >= pageCount - 1}
                  onClick={() => goTo(page + 1)}
                >
                  Next<span className="visually-hidden"> page</span>
                </button>
              </div>
              <label className="field inline-field">
                <span>Zoom</span>
                <select value={zoom} onChange={(e) => setZoom(Number(e.target.value))}>
                  {ZOOMS.map((z) => (
                    <option key={z} value={z}>
                      {z === 1 ? 'Fit width' : `${z * 100}%`}
                    </option>
                  ))}
                </select>
              </label>
            </div>
          </div>
          {imageProblem}

          <div className="edit-layout">
            <div className="edit-canvas">
              {showResult && (
                <p
                  className={result.status === 'error' ? 'stamp stamp-error' : 'hint'}
                  role={result.status === 'error' ? 'alert' : 'status'}
                >
                  {blockedText
                    ? blockedText.kind === 'redact'
                      ? `Finish the redaction on page ${blockedText.page + 1} to see the result.`
                      : `Fix the text box on page ${blockedText.page + 1} to see the result.`
                    : result.status === 'error'
                      ? `The result could not be made: ${result.error!.message}`
                      : result.status === 'ready'
                        ? state.status === 'done'
                          ? `Page ${page + 1} of the saved file. Choose Edit or Keep editing to change it.`
                          : `Page ${page + 1} as it will be saved. Removed text is gone, not covered.${
                              // The second reader's checks run only when saving (review 3 of
                              // #66): this preview is core's result, not yet checked.
                              items.some((it) => it.kind === 'redact' || it.kind === 'removeText')
                                ? ' Saving checks it again and may still refuse it.'
                                : ''
                            } Choose Edit to change it.`
                        : 'Making the result…'}
                </p>
              )}
              {help}
              {armedNote}
              <div
                className="edit-viewport"
                ref={viewport}
                role="region"
                aria-label="Page view"
                // Focusable so a zoomed page can be scrolled with the keyboard.
                tabIndex={0}
                style={{ ['--zoom' as string]: String(zoom) }}
              >
                {showResult ? (
                  <div
                    className="edit-stage edit-result"
                    style={{ aspectRatio: String(view.info?.aspect ?? 1 / Math.SQRT2) }}
                    aria-busy={result.status === 'running'}
                  >
                    {result.status === 'ready' ? (
                      <img
                        src={result.url}
                        alt={`Page ${page + 1} of ${pageCount}, as it will be saved`}
                        className="edit-page"
                        draggable={false}
                      />
                    ) : (
                      <span className="page-placeholder" />
                    )}
                  </div>
                ) : (
                  stages
                )}
              </div>
            </div>

            <div className="edit-side">
              {settings}
              {itemList}
              {textPanels}
            </div>
          </div>
          {spoken}
        </section>
      )}

      {pageCount > 0 && (
        <section className="sheet edit-wide" aria-labelledby="step-save">
          <h2 id="step-save">3. Save</h2>
          <RunPanel
            state={state}
            busyLabel="Saving"
            onCancel={cancel}
            onReset={keepEditing}
            resetLabel="Keep editing"
            results={
              <>
                {copiesAfterSave.length > 0 && (
                  <p className="stamp stamp-error" role="alert">
                    <Icon name="alert" />
                    <span>
                      The same words can still be read elsewhere in the saved file:{' '}
                      {copiesAfterSave.map((c, i) => (
                        // The comma or full stop stays on the line with its page; the space after
                        // it is where a line may break.
                        <Fragment key={c.page}>
                          <span className="edit-nowrap">
                            <button
                              type="button"
                              className="edit-link"
                              onClick={() => void showCopies(c.page - 1, c.phrases)}
                            >
                              page {c.page}
                            </button>
                            {i < copiesAfterSave.length - 1 ? ',' : '.'}
                          </span>{' '}
                        </Fragment>
                      ))}
                      They may be a hidden text layer (often added by OCR) or another copy. Choose a
                      page to keep editing there with that text picked, or check those pages before
                      you share the file.
                    </span>
                  </p>
                )}
                {saved?.check?.truncated && (
                  <p className="notice" role="note">
                    Only the first {SEARCH_PAGES} pages were searched for other copies of the
                    removed words.
                  </p>
                )}
                {coveredAfterSave > 0 && (
                  <p className="notice" role="note">
                    {coveredAfterSave === 1
                      ? 'A form field, comment or link overlaps a cover box. It still shows on top of the cover in the saved PDF.'
                      : `${coveredAfterSave} form fields, comments or links overlap cover boxes. They still show on top of the covers in the saved PDF.`}
                  </p>
                )}
                {removedAfterSave > 0 && (
                  <p className="notice" role="note">
                    {removedAfterSave === 1
                      ? 'One piece of text was'
                      : `${removedAfterSave} pieces of text were`}{' '}
                    removed. The saved file was read back twice, by Paperhold and by a second PDF
                    reader, to check the selected text is gone from where it was.
                  </p>
                )}
                {annotsRemovedAfterSave > 0 && (
                  <p className="notice" role="note">
                    Taken out of the file with the redaction boxes:{' '}
                    {annotationWords(annotsAfterSave)}. The saved file was read back to check{' '}
                    {annotsRemovedAfterSave === 1 ? 'it is' : 'they are'} gone.
                  </p>
                )}
                {rewrittenAfterSave > 0 && (
                  <p className="notice" role="note">
                    {rewrittenAfterSave === 1
                      ? 'One line was edited in its own font.'
                      : `${rewrittenAfterSave} lines were edited in their own font.`}{' '}
                    The saved file was read back by Paperhold, to check the new words are exactly as
                    written, and by a second PDF reader, to check the old words are gone.
                  </p>
                )}
              </>
            }
            doneActions={
              <button
                type="button"
                className="button button-quiet"
                onClick={() => void editSaved()}
              >
                Edit the saved file
              </button>
            }
          >
            <button
              type="button"
              className="button button-primary button-wide"
              disabled={!ready}
              onClick={() => {
                setMode(null);
                void go();
              }}
            >
              Save edited PDF
            </button>
            {saveHints}
          </RunPanel>
          <div className="edit-keep">
            <label className="check">
              <input
                type="checkbox"
                checked={keep}
                onChange={(e) => changeKeep(e.target.checked)}
                aria-describedby="edit-keep-help"
              />
              <span>Keep my edits on this device until I save</span>
            </label>
            <p className="hint" id="edit-keep-help">
              Stored only in this browser, never the PDF itself: the changes you make, including
              text you type, images you add and the words you remove or change. Deleted when you
              save or press Forget; earlier edits offered back to you stay until you restore or
              discard them. After {KEEP_DAYS} days they are no longer offered, and are deleted the
              next time a file opens here.
            </p>
            {(keep || anyKept) && (
              <button
                type="button"
                className="button button-quiet"
                disabled={!anyKept}
                onClick={forgetKept}
              >
                Forget kept edits
              </button>
            )}
          </div>
        </section>
      )}
    </ToolPage>
  );
}
