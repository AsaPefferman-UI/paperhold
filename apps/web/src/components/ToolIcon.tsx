import {
  ClipboardPenLine,
  FileImage,
  FilePenLine,
  FoldVertical,
  Hash,
  Images,
  LayoutGrid,
  LockOpen,
  Merge,
  ScanText,
  ShieldCheck,
  Signature,
  Split,
  Stamp,
  type LucideIcon,
} from 'lucide-react';

/** One Lucide icon per tool, marking it on the home index. Keyed by tool path. */
export const TOOL_ICONS: Record<string, LucideIcon> = {
  '/edit': FilePenLine,
  '/merge': Merge,
  '/split': Split,
  '/organize': LayoutGrid,
  '/page-numbers': Hash,
  '/watermark': Stamp,
  '/compress': FoldVertical,
  '/images-to-pdf': FileImage,
  '/pdf-to-images': Images,
  '/fill-form': ClipboardPenLine,
  '/sign': Signature,
  '/protect': ShieldCheck,
  '/unlock': LockOpen,
  '/ocr': ScanText,
};

export function ToolIcon({ path }: { path: string }) {
  const Glyph = TOOL_ICONS[path];
  // Same weight as the site's own icons (Icon.tsx); decorative, the tool name follows.
  return Glyph ? <Glyph size={18} strokeWidth={1.75} aria-hidden="true" focusable="false" /> : null;
}
