// Opt-in "Keep my edits on this device until I save": the editor's items and placed images, in
// this origin's IndexedDB, keyed by the SHA-256 of the file they were made on. Never the PDF
// itself. Off unless the user ticks the box; a draft is deleted when its file is saved, when
// the user presses Forget or turns the option off, and after KEEP_DAYS. Every call tolerates
// storage being unavailable (private windows, blocked site data).
import { EDIT_LIMITS } from '@pdf-tools/core';
import type { Item } from './model.ts';

// Its own database, so the saved-signature store's version is never touched.
const DB = 'paperhold-edit-drafts';
const STORE = 'drafts';
const PREF = 'paperhold:edit:keep';

export const KEEP_DAYS = 7;
const MAX_AGE = KEEP_DAYS * 24 * 60 * 60 * 1000;

/** An image placed on the page, as raw bytes (some WebKit builds can't persist Blobs). */
export interface StoredImage {
  type: string;
  bytes: ArrayBuffer;
  aspect: number;
}

export interface Draft {
  v: 1;
  /** SHA-256 of the file's bytes, hex. */
  hash: string;
  /** When it was last written (ms since the epoch). */
  at: number;
  pageCount: number;
  items: Item[];
  /** Indexed as the items' `image`; null where an image is no longer used. */
  images: (StoredImage | null)[];
}

/** Whether the user chose to keep edits on this device. */
export function keepEdits(): boolean {
  try {
    return localStorage.getItem(PREF) === '1';
  } catch {
    return false;
  }
}

export function setKeepEdits(on: boolean): void {
  try {
    if (on) localStorage.setItem(PREF, '1');
    else localStorage.removeItem(PREF);
  } catch {
    // Storage unavailable: the option simply doesn't stick.
  }
}

export async function fileHash(bytes: ArrayBuffer): Promise<string> {
  const d = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
  return [...d].map((b) => b.toString(16).padStart(2, '0')).join('');
}

const KINDS = new Set<string>([
  'text',
  'image',
  'rectangle',
  'ellipse',
  'line',
  'tick',
  'cross',
  'highlight',
  'cover',
  'redact',
  'removeText',
]);

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null;
const isIndex = (v: unknown, below: number): v is number =>
  typeof v === 'number' && Number.isInteger(v) && v >= 0 && v < below;

/**
 * Whether a stored value is a usable draft for a file of `pageCount` pages, written within the
 * last KEEP_DAYS. Only the shape the editor relies on is checked: the save op validates every
 * item again, as it does for edits made by hand.
 */
export function isDraft(v: unknown, pageCount: number, now = Date.now()): v is Draft {
  if (!isObject(v) || v.v !== 1 || typeof v.hash !== 'string') return false;
  if (typeof v.at !== 'number' || now - v.at > MAX_AGE || v.at - now > MAX_AGE) return false;
  if (v.pageCount !== pageCount || !Array.isArray(v.items) || !Array.isArray(v.images)) {
    return false;
  }
  if (v.items.length === 0 || v.items.length > EDIT_LIMITS.edits) return false;
  if (v.images.length > EDIT_LIMITS.images) return false;
  const images = v.images as unknown[];
  for (const img of images) {
    if (img === null) continue;
    if (!isObject(img) || !(img.bytes instanceof ArrayBuffer)) return false;
    if (img.type !== 'image/png' && img.type !== 'image/jpeg') return false;
    if (typeof img.aspect !== 'number' || !(img.aspect > 0) || !Number.isFinite(img.aspect)) {
      return false;
    }
  }
  const ids = new Set<number>();
  for (const it of v.items as unknown[]) {
    if (!isObject(it) || typeof it.kind !== 'string' || !KINDS.has(it.kind)) return false;
    if (!isIndex(it.id, Number.MAX_SAFE_INTEGER) || it.id === 0 || ids.has(it.id)) return false;
    ids.add(it.id);
    if (!isIndex(it.page, pageCount)) return false;
    if (it.kind === 'image' && (!isIndex(it.image, images.length) || !images[it.image])) {
      return false;
    }
  }
  return true;
}

// Images are written once each, in their own store, so a draft rewritten while typing copies
// only its item list.
const IMAGES = 'images';
const imageKey = (hash: string, index: number) => `${hash}/${index}`;
const imagesOf = (hash: string) => IDBKeyRange.bound(`${hash}/`, `${hash}/￿`);

/** Keys of a draft's images already in storage (after it was loaded or written). */
export const storedImageKeys = (d: Draft) =>
  d.images.flatMap((img, i) => (img ? [imageKey(d.hash, i)] : []));

function open(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB, 1);
    req.onupgradeneeded = () => {
      req.result.createObjectStore(STORE);
      req.result.createObjectStore(IMAGES);
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

/** One transaction over both stores; resolves with the request's result once it commits. */
async function run<T = undefined>(
  mode: IDBTransactionMode,
  work: (drafts: IDBObjectStore, images: IDBObjectStore) => IDBRequest<T> | undefined,
): Promise<T | undefined> {
  const db = await open();
  try {
    return await new Promise<T | undefined>((resolve, reject) => {
      const t = db.transaction([STORE, IMAGES], mode);
      const req = work(t.objectStore(STORE), t.objectStore(IMAGES));
      t.oncomplete = () => resolve(req ? req.result : undefined);
      t.onerror = () => reject(t.error);
      t.onabort = () => reject(t.error);
    });
  } finally {
    db.close();
  }
}

/** Drafts older than KEEP_DAYS are deleted, with their images. */
async function purgeOld(now: number): Promise<void> {
  const all = (await run<unknown[]>('readonly', (d) => d.getAll())) ?? [];
  for (const d of all) {
    if (!isObject(d) || typeof d.hash !== 'string') continue;
    if (!(typeof d.at === 'number' && now - d.at <= MAX_AGE)) await forgetDraft(d.hash);
  }
}

/** The kept draft for a file, if there is a usable one. Also deletes drafts past KEEP_DAYS. */
export async function loadDraft(hash: string, pageCount: number): Promise<Draft | null> {
  try {
    const now = Date.now();
    await purgeOld(now);
    const rec = await run<unknown>('readonly', (d) => d.get(hash));
    if (rec === undefined) return null;
    let draft: unknown = rec;
    if (isObject(rec) && Array.isArray(rec.images) && rec.images.length <= EDIT_LIMITS.images) {
      const metas = rec.images as unknown[];
      const bytes: unknown[] = [];
      await run('readonly', (_, images) => {
        metas.forEach((m, i) => {
          if (!m) return;
          const req = images.get(imageKey(hash, i));
          req.onsuccess = () => {
            bytes[i] = req.result;
          };
        });
      });
      draft = {
        ...rec,
        images: metas.map((m, i) => (isObject(m) ? { ...m, bytes: bytes[i] } : null)),
      };
    }
    if (isDraft(draft, pageCount, now) && draft.hash === hash) return draft;
    await forgetDraft(hash);
    return null;
  } catch {
    return null;
  }
}

/**
 * Writes a draft. Images whose keys are in `stored` are already in storage and are not copied
 * again; the keys of those written are added to it.
 */
export async function saveDraft(draft: Draft, stored: Set<string>): Promise<boolean> {
  try {
    const record = {
      ...draft,
      images: draft.images.map((img) => (img ? { type: img.type, aspect: img.aspect } : null)),
    };
    await run('readwrite', (drafts, images) => {
      draft.images.forEach((img, i) => {
        const key = imageKey(draft.hash, i);
        if (img && !stored.has(key)) images.put(img.bytes, key);
      });
      drafts.put(record, draft.hash);
    });
    for (const key of storedImageKeys(draft)) stored.add(key);
    return true;
  } catch {
    return false;
  }
}

export async function forgetDraft(hash: string): Promise<void> {
  try {
    await run('readwrite', (drafts, images) => {
      drafts.delete(hash);
      images.delete(imagesOf(hash));
    });
  } catch {
    // Nothing stored, or storage unavailable: nothing to forget.
  }
}

export async function forgetAllDrafts(): Promise<void> {
  try {
    await run('readwrite', (drafts, images) => {
      drafts.clear();
      images.clear();
    });
  } catch {
    // As above.
  }
}

/** Whether any draft is kept (for showing Forget). */
export async function hasDrafts(): Promise<boolean> {
  try {
    return ((await run<number>('readonly', (d) => d.count())) ?? 0) > 0;
  } catch {
    return false;
  }
}
