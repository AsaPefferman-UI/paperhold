import { clearHandoff, route, setHandoff } from '../lib/handoff.ts';
import type { DownloadableFile } from '../lib/download.ts';
import { navigate, usePath } from '../router.tsx';
import type { KeyboardEvent } from 'react';
import { OPEN_IN_TOOLS, TOOLS } from '../tools.ts';
import './OpenIn.css';

/**
 * "Open in another tool" for a result that is one PDF: the next tool opens it as if it had been
 * chosen there, with all of that tool's own checks. The file stays in memory (lib/handoff.ts).
 */
export function OpenIn({ files }: { files: DownloadableFile[] }) {
  const path = route(usePath());
  const [only] = files;
  // A protected result can't be opened by the other tools, which refuse encrypted files.
  if (files.length !== 1 || !only || only.blob.type !== 'application/pdf' || path === '/protect') {
    return null;
  }
  // The workspace first: it takes the file through several tools without opening it again.
  const targets: { path: string; name: string }[] = [
    { path: '/workspace', name: 'Workspace (use several tools)' },
    ...TOOLS.filter((t) => OPEN_IN_TOOLS.includes(t.path) && t.path !== path),
  ];
  const open = (to: string) => {
    setHandoff(new File([only.blob], only.name, { type: only.blob.type }), to);
    navigate(to);
    // The page asked first and the user stayed: nothing may be left for a later visit.
    if (route(window.location.pathname) !== to) clearHandoff();
  };
  // Escape closes the list and gives focus back to its button, as the header's menus do.
  const onKeyDown = (e: KeyboardEvent<HTMLDetailsElement>) => {
    const details = e.currentTarget;
    if (e.key !== 'Escape' || !details.open) return;
    e.preventDefault();
    details.open = false;
    details.querySelector('summary')?.focus();
  };
  return (
    <details className="open-in" onKeyDown={onKeyDown}>
      <summary className="button button-quiet">Open in another tool</summary>
      <ul className="open-in-list" aria-label={`Open ${only.name} in`}>
        {targets.map((t) => (
          <li key={t.path}>
            <a
              href={t.path}
              onClick={(e) => {
                if (e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
                e.preventDefault();
                open(t.path);
              }}
            >
              {t.name}
            </a>
          </li>
        ))}
      </ul>
    </details>
  );
}
