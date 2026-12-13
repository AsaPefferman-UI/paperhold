// Installed fonts for Edit text (ADR 0010, route 2). Nothing is read until the user presses
// "Use fonts installed on this computer" (the browser then asks). The list stays in this page;
// a font file is read only when a line needs it, prepared in the worker (one face, checked for
// embedding permission), and that same face is used for the preview and sent when saving.
import type { FontRefusal, PreparedFontInfo } from '@pdf-tools/core';
import { useSyncExternalStore } from 'react';
import { pool } from '../../worker/pool.ts';

/** What `queryLocalFonts()` returns per face (Local Font Access). */
export interface FontData {
  postscriptName: string;
  fullName: string;
  family: string;
  style: string;
  blob(): Promise<Blob>;
}

declare global {
  interface Window {
    queryLocalFonts?: () => Promise<FontData[]>;
  }
}

/** An installed font, ready to preview and embed. */
export interface LocalFont {
  postscriptName: string;
  /** Its family name, for messages. */
  family: string;
  /** The `FontFace` family the preview draws with. */
  css: string;
  /** Each character it shows, with its advance width in 1/1000 em. */
  widths: Map<string, number>;
  /** The standalone face (from prepareFont), sent with the save. */
  bytes: ArrayBuffer;
}

export type LocalLookup =
  | { state: 'unsupported' | 'idle' | 'asking' | 'denied' | 'none' }
  | { state: 'loading'; family: string; same: boolean }
  | { state: 'refused'; family: string; same: boolean; reason: FontRefusal | Failed }
  | { state: 'ready'; font: LocalFont; same: boolean };

/** 'failed': will be tried again shortly; 'gave-up': failed MAX_TRIES times, not tried again. */
type Failed = 'failed' | 'gave-up';

export type Entry =
  | { state: 'loading' }
  | { state: 'refused'; reason: FontRefusal | Failed; at?: number }
  | { state: 'ready'; font: LocalFont };

/**
 * A preparation that failed for a passing reason (the font engine couldn't be downloaded, the
 * worker was stopped) is tried again when next asked for, after this long. Refusals that are
 * about the font itself are kept for the page's life.
 */
export const RETRY_FAILED_MS = 5000;
/** Tries before a passing failure is taken as lasting, for the page's life. */
export const MAX_TRIES = 3;

let status: 'idle' | 'asking' | 'denied' | 'ready' = 'idle';
let listed: FontData[] = [];
const prepared = new Map<string, Entry>();
/** Failed tries per font, so a failure that keeps happening stops being retried. */
const failures = new Map<string, number>();
const matches = new Map<string, { data: FontData; same: boolean } | null>();
let version = 0;
const listeners = new Set<() => void>();
const notify = () => {
  version++;
  listeners.forEach((l) => l());
};

export const localFontsSupported = () =>
  typeof window !== 'undefined' && typeof window.queryLocalFonts === 'function';

/** Re-render when installed fonts change state. */
export function useLocalFonts(): number {
  return useSyncExternalStore(
    (l) => {
      listeners.add(l);
      return () => void listeners.delete(l);
    },
    () => version,
  );
}

/** Ask the browser for the installed fonts (needs a click; the browser shows its prompt). */
export async function allowLocalFonts(): Promise<void> {
  if (!localFontsSupported() || status === 'asking') return;
  status = 'asking';
  notify();
  try {
    listed = await window.queryLocalFonts!();
    status = listed.length > 0 ? 'ready' : 'denied';
  } catch {
    status = 'denied';
  }
  matches.clear();
  notify();
}

/** A font name without its subset prefix: `ABCDEF+Arial-BoldMT` → `Arial-BoldMT`. */
const baseName = (name: string) => name.replace(/^[A-Z]{6}\+/, '');
/** Family key for comparing names: `TimesNewRomanPSMT` and `Times New Roman` → `timesnewroman`. */
const familyKey = (s: string) =>
  s
    .toLowerCase()
    .replace(/[^a-z0-9]/g, '')
    .replace(/(psmt|mt|ps)$/, '');

/** Metric-compatible stand-ins, by family key (ADR 0010, matching step 2). */
const SUBSTITUTES: Record<string, string[]> = {
  helvetica: ['Arial', 'Liberation Sans', 'Arimo', 'Helvetica Neue'],
  helveticaneue: ['Helvetica', 'Arial', 'Liberation Sans'],
  arial: ['Liberation Sans', 'Arimo', 'Helvetica'],
  times: ['Times New Roman', 'Liberation Serif', 'Tinos'],
  timesroman: ['Times New Roman', 'Liberation Serif', 'Tinos'],
  timesnewroman: ['Times', 'Liberation Serif', 'Tinos'],
  courier: ['Courier New', 'Liberation Mono', 'Cousine'],
  couriernew: ['Courier', 'Liberation Mono', 'Cousine'],
  calibri: ['Carlito'],
  cambria: ['Caladea'],
};

/** Bold and italic as a font name's style part says (`Arial-BoldItalicMT`), else as drawn. */
function styleOf(name: string, bold: boolean, italic: boolean) {
  const dash = name.lastIndexOf('-');
  if (dash < 0) return { family: name, bold, italic };
  const style = name.slice(dash + 1).toLowerCase();
  return {
    family: name.slice(0, dash),
    bold: style.includes('bold') || (bold && !/regular|roman|book/.test(style)),
    italic: /italic|oblique/.test(style) || (italic && !/regular|roman|book/.test(style)),
  };
}

/** The face of `family` with this weight and slant, preferring a plain style name. */
function faceOf(family: string, bold: boolean, italic: boolean): FontData | undefined {
  const key = familyKey(family);
  const faces = listed.filter((f) => familyKey(f.family) === key);
  const plain = (f: FontData) =>
    f.style
      .toLowerCase()
      .replace(/bold|italic|oblique|regular|normal|roman|book/g, '')
      .trim() === '';
  return faces.find((f) => {
    const s = f.style.toLowerCase();
    return /bold/.test(s) === bold && /italic|oblique/.test(s) === italic && plain(f);
  });
}

/** The installed face for a font in the file, and whether it is the same font or a stand-in. */
function match(fontName: string, bold: boolean, italic: boolean) {
  const key = `${fontName}|${bold}|${italic}`;
  if (matches.has(key)) return matches.get(key)!;
  const name = baseName(fontName);
  const spaced = name.replace(/-/g, ' ');
  const style = styleOf(name, bold, italic);
  let found: { data: FontData; same: boolean } | null = null;
  const exact =
    listed.find((f) => f.postscriptName === name) ??
    listed.find((f) => f.fullName === name || f.fullName === spaced) ??
    faceOf(style.family, style.bold, style.italic);
  if (exact) found = { data: exact, same: true };
  else {
    for (const sub of SUBSTITUTES[familyKey(style.family)] ?? []) {
      const face = faceOf(sub, style.bold, style.italic);
      if (face) {
        found = { data: face, same: false };
        break;
      }
    }
  }
  matches.set(key, found);
  return found;
}

let faces = 0;

async function prepare(data: FontData): Promise<Entry> {
  try {
    const bytes = await (await data.blob()).arrayBuffer();
    const out = await pool().run(
      'prepareFont',
      { font: { name: data.postscriptName, bytes }, postscriptName: data.postscriptName },
      { transfer: [bytes] },
    );
    const info = out.data as PreparedFontInfo;
    if (!info.ok) return { state: 'refused', reason: info.reason };
    const file = out.files[0]!.bytes.slice().buffer;
    const css = `Paperhold local ${++faces}`;
    const face = new FontFace(css, file);
    await face.load();
    document.fonts.add(face);
    const widths = new Map<string, number>();
    [...info.chars].forEach((c, i) => widths.set(c, info.widths[i]!));
    return {
      state: 'ready',
      font: { postscriptName: info.postscriptName, family: info.family, css, widths, bytes: file },
    };
  } catch {
    return { state: 'refused', reason: 'failed', at: Date.now() };
  }
}

/**
 * The installed font for a line's font in the file. Starts getting it ready the first time it
 * is asked for (the caller re-renders through `useLocalFonts`).
 */
export function localFontFor(fontName: string, bold: boolean, italic: boolean): LocalLookup {
  if (!localFontsSupported()) return { state: 'unsupported' };
  if (status !== 'ready') return { state: status };
  const m = match(fontName, bold, italic);
  if (!m) return { state: 'none' };
  const family = m.data.family;
  let entry = prepared.get(m.data.postscriptName);
  if (entry?.state === 'refused' && entry.at !== undefined) {
    if (Date.now() - entry.at >= RETRY_FAILED_MS) entry = undefined;
  }
  if (!entry) {
    prepared.set(m.data.postscriptName, { state: 'loading' });
    const name = m.data.postscriptName;
    void prepare(m.data).then((e) => {
      if (e.state === 'refused' && e.at !== undefined) {
        const tries = (failures.get(name) ?? 0) + 1;
        failures.set(name, tries);
        if (tries >= MAX_TRIES) e = { state: 'refused', reason: 'gave-up' };
      } else failures.delete(name);
      prepared.set(name, e);
      notify();
      // Ask again once a passing failure may have cleared (a re-render tries it again).
      if (e.state === 'refused' && e.at !== undefined) setTimeout(notify, RETRY_FAILED_MS);
    });
    return { state: 'loading', family, same: m.same };
  }
  if (entry.state === 'ready') return { state: 'ready', font: entry.font, same: m.same };
  if (entry.state === 'loading') return { state: 'loading', family, same: m.same };
  return { state: 'refused', family, same: m.same, reason: entry.reason };
}

/** For tests: forget everything, as on a new page. */
export function resetLocalFonts(fonts?: { status: typeof status; listed: FontData[] }): void {
  status = fonts?.status ?? 'idle';
  listed = fonts?.listed ?? [];
  prepared.clear();
  failures.clear();
  matches.clear();
  notify();
}

/** For tests: a font already prepared, or refused. */
export function setPrepared(postscriptName: string, font: LocalFont | Entry): void {
  prepared.set(postscriptName, 'state' in font ? font : { state: 'ready', font });
  notify();
}
