import { useEffect, useRef, useState, type KeyboardEvent, type ReactNode } from 'react';
import { Link } from '../router.tsx';
import { SITE } from '../site.ts';
import { TOOL_GROUPS } from '../tools.ts';
import { Icon } from './Icon.tsx';
import { Logo } from './Logo.tsx';
import { ThemeToggle } from './ThemeToggle.tsx';
import { UpdateBanner } from './UpdateBanner.tsx';
import './Layout.css';

/**
 * Manila band with one folder tab per tool group. Each tab opens a menu of its tools (the
 * disclosure pattern: a button and a list of links); a group of one tool is a plain link to it,
 * with no menu. The current tool's group tab joins the sheet below it.
 */
export function Layout({ path, children }: { path: string; children: ReactNode }) {
  const nav = useRef<HTMLElement>(null);
  const [open, setOpen] = useState<string | null>(null);

  // Close on a click or focus anywhere outside the tabs (choosing a tool closes it too).
  useEffect(() => {
    if (open === null) return;
    const outside = (e: Event) => {
      if (!nav.current?.contains(e.target as Node)) setOpen(null);
    };
    document.addEventListener('pointerdown', outside);
    document.addEventListener('focusin', outside);
    return () => {
      document.removeEventListener('pointerdown', outside);
      document.removeEventListener('focusin', outside);
    };
  }, [open]);

  const onKeyDown = (e: KeyboardEvent<HTMLElement>) => {
    if (e.key !== 'Escape' || open === null) return;
    nav.current?.querySelector<HTMLButtonElement>(`[aria-controls="menu-${open}"]`)?.focus();
    setOpen(null);
  };

  return (
    <>
      <a className="skip-link" href="#main">
        Skip to content
      </a>
      <header className="band">
        <div className="band-inner">
          <Link className="wordmark" href="/" aria-current={path === '/' ? 'page' : undefined}>
            <Logo />
          </Link>
          <nav aria-label="Tools" ref={nav} onKeyDown={onKeyDown}>
            <ul className="tabs">
              <li className="tab-group">
                <Link
                  className="tab-link"
                  href="/workspace"
                  aria-current={path === '/workspace' ? 'page' : undefined}
                  data-current={path === '/workspace' || undefined}
                  onClick={() => setOpen(null)}
                >
                  <TabLabel text="Workspace" />
                </Link>
              </li>
              {TOOL_GROUPS.map((g, i) => {
                const id = `menu-${i}`;
                const expanded = open === String(i);
                const current = g.tools.some((t) => t.path === path);
                const [only] = g.tools;
                if (g.tools.length === 1 && only) {
                  return (
                    <li key={g.title} className="tab-group">
                      <Link
                        className="tab-link"
                        href={only.path}
                        aria-current={current ? 'page' : undefined}
                        data-current={current || undefined}
                        onClick={() => setOpen(null)}
                      >
                        <TabLabel text={g.tab} />
                      </Link>
                    </li>
                  );
                }
                return (
                  <li key={g.title} className="tab-group">
                    <button
                      type="button"
                      className="tab-link"
                      aria-expanded={expanded}
                      aria-controls={id}
                      data-current={current || undefined}
                      onClick={() => setOpen(expanded ? null : String(i))}
                    >
                      <TabLabel text={g.tab} />
                      <Icon name="chevronDown" size={16} />
                    </button>
                    <ul className="tab-menu" id={id} hidden={!expanded}>
                      {g.tools.map((t) => (
                        <li key={t.path}>
                          <Link
                            className="tab-menu-link"
                            href={t.path}
                            aria-current={path === t.path ? 'page' : undefined}
                            onClick={() => setOpen(null)}
                          >
                            {t.name}
                          </Link>
                        </li>
                      ))}
                    </ul>
                  </li>
                );
              })}
            </ul>
          </nav>
          <ThemeToggle />
        </div>
      </header>
      <UpdateBanner />
      <main id="main" className="main" tabIndex={-1}>
        {children}
      </main>
      <footer className="footer">
        <p>
          {/* The privacy promise is already under every tool's name; the footer links the proof. */}
          Free and open source under <a href={SITE.repoUrl}>AGPL-3.0</a>.{' '}
          <Link href="/privacy">How to check that nothing is uploaded</Link>.
        </p>
      </footer>
    </>
  );
}

/**
 * A group tab's label. On the narrowest phones only its first word shows ("Sign" for "Sign &
 * secure"), so all four tabs fit the row; the rest stays for screen readers, so the name still
 * contains the word shown.
 */
function TabLabel({ text }: { text: string }) {
  const space = text.indexOf(' ');
  if (space < 0) return <>{text}</>;
  return (
    <span>
      {text.slice(0, space)}
      <span className="tab-label-more">{text.slice(space)}</span>
    </span>
  );
}
