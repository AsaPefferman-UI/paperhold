import { useEffect, useRef, useState, type KeyboardEvent, type ReactNode } from 'react';
import { useFileOpen } from '../lib/fileOpen.ts';
import { Link } from '../router.tsx';
import { SITE } from '../site.ts';
import { TOOL_GROUPS, TOOLS } from '../tools.ts';
import { Icon } from './Icon.tsx';
import { Logo } from './Logo.tsx';
import { ThemeToggle } from './ThemeToggle.tsx';
import { UpdateBanner } from './UpdateBanner.tsx';
import './Layout.css';

/**
 * Manila band with folder tabs: a way to open a PDF in the workspace, one menu of every tool (the
 * disclosure pattern: a button and lists of links) and the privacy page. The current page's tab
 * joins the sheet below it. While the workspace has a file open the tabs are gone: its own tools
 * are the only ones shown, and none of them closes the file.
 */
export function Layout({ path, children }: { path: string; children: ReactNode }) {
  const nav = useRef<HTMLElement>(null);
  const menuButton = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(false);
  const fileOpen = useFileOpen();
  const onTool = TOOLS.some((t) => t.path === path);

  // Close on a click or focus anywhere outside the tabs (choosing a tool closes it too).
  useEffect(() => {
    if (!open) return;
    const outside = (e: Event) => {
      if (!nav.current?.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener('pointerdown', outside);
    document.addEventListener('focusin', outside);
    return () => {
      document.removeEventListener('pointerdown', outside);
      document.removeEventListener('focusin', outside);
    };
  }, [open]);

  const onKeyDown = (e: KeyboardEvent<HTMLElement>) => {
    if (e.key !== 'Escape' || !open) return;
    menuButton.current?.focus();
    setOpen(false);
  };

  const pageTab = (href: string, text: string, className = 'tab-link') => (
    <li>
      <Link
        className={className}
        href={href}
        aria-current={path === href ? 'page' : undefined}
        data-current={path === href || undefined}
        onClick={() => setOpen(false)}
      >
        {text}
      </Link>
    </li>
  );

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
          {!fileOpen && (
            <nav aria-label="Main" ref={nav} onKeyDown={onKeyDown}>
              <ul className="tabs">
                {pageTab('/workspace', 'Open a PDF', 'tab-link tab-open')}
                <li>
                  <button
                    ref={menuButton}
                    type="button"
                    className="tab-link"
                    aria-expanded={open}
                    aria-controls="all-tools"
                    data-current={onTool || undefined}
                    onClick={() => setOpen(!open)}
                  >
                    All tools
                    <Icon name="chevronDown" size={16} />
                  </button>
                  <div className="tab-menu" id="all-tools" hidden={!open}>
                    {/* Only while open: a hidden list named Pages or Password would share its name
                        with a tool's own field. */}
                    {open &&
                      TOOL_GROUPS.map((g, i) => (
                        <div key={g.title}>
                          <p className="tab-menu-title" id={`all-tools-${i}`}>
                            {g.title}
                          </p>
                          <ul aria-labelledby={`all-tools-${i}`}>
                            {g.tools.map((t) => (
                              <li key={t.path}>
                                <Link
                                  className="tab-menu-link"
                                  href={t.path}
                                  aria-current={path === t.path ? 'page' : undefined}
                                  onClick={() => setOpen(false)}
                                >
                                  {t.name}
                                </Link>
                              </li>
                            ))}
                          </ul>
                        </div>
                      ))}
                  </div>
                </li>
                {pageTab('/privacy', 'Is it private?')}
              </ul>
            </nav>
          )}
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
