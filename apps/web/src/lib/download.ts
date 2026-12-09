import type { OutputFile } from '@pdf-tools/core';

export interface DownloadableFile {
  name: string;
  size: number;
  url: string;
  /** The file itself, for tools that open their own result (the CSP blocks fetching `url`). */
  blob: Blob;
}

/** Object URLs for results. Caller must `revokeAll` when the result is dismissed. */
export function toDownloads(files: OutputFile[]): DownloadableFile[] {
  return files.map((f) => {
    const blob = new Blob([f.bytes as Uint8Array<ArrayBuffer>], { type: f.mime });
    return { name: f.name, size: f.bytes.byteLength, url: URL.createObjectURL(blob), blob };
  });
}

export function revokeAll(files: DownloadableFile[]): void {
  for (const f of files) URL.revokeObjectURL(f.url);
}
