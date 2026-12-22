// checkReaders: whether anything may be removed from a file at all, before any page is looked at.
// It gives the verdict `edit` reaches before a removal, from the same checks: the references
// pdf-lib can't resolve exactly (content/refs.ts), a disagreement with the cross-reference table
// pdf.js follows (`readersDisagree`), and two definitions of one object (`versionsDisagree`).
// `edit` refuses with `preRemovalFaults`, defined here, so the two can't drift apart.
//
// The single-page workspace (docs/plans/single-page-workspace.md, R2) runs it on every file that
// enters a session, and again at export (R4). It changes nothing and returns no file.
import { type RefReport, refsUnsafe } from '../content/refs.ts';
import { versionsDisagree } from '../content/versions.ts';
import { forFile, loadPdf } from '../pdf.ts';
import type { OpContext, OpOutput } from '../protocol.ts';

export interface CheckReadersArgs {
  file: { name: string; bytes: ArrayBuffer };
}

/**
 * Which check refused:
 * - `refs`: a reference the pages reach names no object exactly (a wrong generation, a missing
 *   object), or the walk was too large to finish;
 * - `readers`: pdf-lib's objects differ from the cross-reference table pdf.js follows;
 * - `versions`: the file defines one object twice, and readers may not agree on which is shown.
 */
export type ReaderFault = 'refs' | 'readers' | 'versions';

export interface CheckReadersResult {
  /** True when none of the checks refused: removal may be tried (its own checks still run). */
  removable: boolean;
  /** Every check that refused, in the order above. */
  faults: ReaderFault[];
  /** The references counted by `checkRefs`. */
  refs: RefReport;
  /** Why the readers disagree (`readersDisagree`), or null. */
  readers: string | null;
}

/**
 * The check `edit` makes before any removal, once the file is loaded (`loadPdf`'s `onRefs` and
 * `onReaders`): `refs` when references can't be resolved exactly, `readers` when the readers
 * disagree. Empty when removal may go on.
 */
export function preRemovalFaults(refs: RefReport, readers: string | null): ReaderFault[] {
  const faults: ReaderFault[] = [];
  if (refsUnsafe(refs)) faults.push('refs');
  if (readers !== null) faults.push('readers');
  return faults;
}

export async function checkReaders(args: CheckReadersArgs, ctx: OpContext): Promise<OpOutput> {
  return forFile(args.file.name, async () => {
    const bytes = new Uint8Array(args.file.bytes);
    let refs: RefReport = { wrongGeneration: 0, missing: 0, tooLarge: false };
    let readers: string | null = null;
    await loadPdf(bytes, {
      onReaders: (why) => (readers = why),
      onRefs: (r) => (refs = r),
    });
    ctx.progress(0.5);
    const faults = preRemovalFaults(refs, readers);
    let versions: boolean;
    try {
      versions = versionsDisagree(bytes);
    } catch {
      // A file that can't be compared is treated as one that disagrees.
      versions = true;
    }
    if (versions) faults.push('versions');
    ctx.progress(1);
    const data: CheckReadersResult = { removable: faults.length === 0, faults, refs, readers };
    return { files: [], data };
  });
}
