import { FileDrop } from './FileDrop.tsx';

/** The workspace's way in, shown there and on the home page: the same files and words on both. */
export function OpenPdfDrop({ onFiles }: { onFiles: (files: File[]) => void }) {
  return (
    <FileDrop
      accept="application/pdf,.pdf,image/*,.heic,.heif,.avif"
      label="Choose a PDF or drop it here"
      hint="It stays open while you switch tools. Several PDFs are combined into one; images become the pages of a new PDF."
      onFiles={onFiles}
    />
  );
}
