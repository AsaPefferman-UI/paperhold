import { checkFileSize, PdfToolsError, type SizeVerdict } from '@pdf-tools/core';

export interface PickedFile {
  id: string;
  file: File;
  /** 'warn' when over the soft size limit. */
  size: SizeVerdict;
}

let counter = 0;

/** The longest file name shown whole where room is short. */
const SHORT_NAME = 32;
/** A file's name for a message that must stay short: a long one loses its middle. */
export function shortName(name: string): string {
  const chars = [...name];
  if (chars.length <= SHORT_NAME) return name;
  return `${chars.slice(0, SHORT_NAME - 13).join('')}…${chars.slice(-12).join('')}`;
}

/**
 * Validate sizes up front; returns accepted files plus one message per refused file, which
 * names it as `nameOf` does.
 */
export function pickFiles(
  list: Iterable<File>,
  accept: (f: File) => boolean,
  nameOf: (name: string) => string = (name) => name,
): {
  picked: PickedFile[];
  refused: string[];
} {
  const picked: PickedFile[] = [];
  const refused: string[] = [];
  for (const file of list) {
    if (!accept(file)) {
      refused.push(`${nameOf(file.name)}: this tool does not accept this type of file.`);
      continue;
    }
    try {
      picked.push({ id: `f${++counter}`, file, size: checkFileSize(file.size) });
    } catch (err) {
      refused.push(
        `${nameOf(file.name)}: ${err instanceof PdfToolsError ? err.message : 'could not be read.'}`,
      );
    }
  }
  return { picked, refused };
}

export const isPdf = (f: File) => f.type === 'application/pdf' || /\.pdf$/i.test(f.name);

export function moveItem<T>(items: readonly T[], from: number, to: number): T[] {
  if (to < 0 || to >= items.length || from === to) return [...items];
  const next = [...items];
  const [item] = next.splice(from, 1);
  next.splice(to, 0, item as T);
  return next;
}

export const isImage = (f: File) =>
  f.type.startsWith('image/') || /\.(jpe?g|png|gif|bmp|webp|heic|heif|avif)$/i.test(f.name);

/**
 * The file an error names: ops that take several files start their message with the file's
 * name ("scan.pdf: This file is not a PDF."). The longest matching name wins, so "a.pdf" doesn't
 * claim an error about "data.pdf". Undefined when no file is named, or when two picked files
 * share that name: the message can't say which one it means, so marking either could send the
 * user to remove the good one.
 */
export function failedFile(
  files: readonly PickedFile[],
  message: string,
): { id: string; reason: string } | undefined {
  let best: PickedFile | undefined;
  let tied = false;
  for (const f of files) {
    if (!message.startsWith(`${f.file.name}: `)) continue;
    const len = f.file.name.length;
    const bestLen = best?.file.name.length ?? -1;
    if (len > bestLen) {
      best = f;
      tied = false;
    } else if (len === bestLen) {
      tied = true;
    }
  }
  if (!best || tied) return undefined;
  return { id: best.id, reason: message.slice(best.file.name.length + 2) };
}
