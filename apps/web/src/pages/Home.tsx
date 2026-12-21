import { useEffect, useRef, type MouseEvent } from 'react';
import { contentSecurityPolicy } from '../../security-headers.ts';
import { Icon } from '../components/Icon.tsx';
import { ToolIcon } from '../components/ToolIcon.tsx';
import { setHandoff } from '../lib/handoff.ts';
import { Link, navigate } from '../router.tsx';
import { SITE } from '../site.ts';
import { PAGES, TOOL_GROUPS, type ToolGroup } from '../tools.ts';
import '../landing.css';

/**
 * Which tool groups share a white box on the index, in order. Edit has a single tool, so Sign and
 * secure sits below it in the same box. Any group not listed gets a box of its own.
 */
const BOXES: readonly (readonly string[])[] = [
  ['Edit', 'Sign and secure'],
  ['Arrange'],
  ['Convert'],
];

const indexBoxes: ToolGroup[][] = (() => {
  const byTitle = new Map(TOOL_GROUPS.map((g) => [g.title, g]));
  const boxes = BOXES.map((titles) => titles.flatMap((t) => byTitle.get(t) ?? []));
  const placed = new Set(boxes.flat());
  return [...boxes, ...TOOL_GROUPS.filter((g) => !placed.has(g)).map((g) => [g])].filter(
    (b) => b.length > 0,
  );
})();

/** Glide to the tool index (instant under reduced motion) and start keyboard focus there. */
function toTools(e: MouseEvent<HTMLAnchorElement>) {
  const target = document.getElementById('tools');
  if (!target) return;
  e.preventDefault();
  const reduce = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  target.scrollIntoView({ behavior: reduce ? 'auto' : 'smooth', block: 'start' });
  target.focus({ preventScroll: true });
}

export default function Home() {
  useEffect(() => {
    document.title = `${SITE.name}: ${PAGES[0]!.name}`;
  }, []);
  // The real policy this site is served with, so the claim on this page cannot drift from it.
  // The main way in: pick a PDF here and it opens in the workspace, with every tool beside it.
  const picker = useRef<HTMLInputElement>(null);
  const openInWorkspace = (file: File | undefined) => {
    if (!file) return;
    setHandoff(file, '/workspace');
    navigate('/workspace');
  };
  const connect = contentSecurityPolicy()
    .split('; ')
    .find((d) => d.startsWith('connect-src'));

  return (
    <div className="landing">
      <section className="hero" aria-labelledby="hero-title">
        <div className="hero-copy">
          <h1 id="hero-title">Your PDFs never leave this tab</h1>
          <p className="hero-lede">
            Edit, merge, split, compress, sign and OCR, all on your own device.
          </p>
          <div className="hero-actions">
            <button
              type="button"
              className="button button-primary"
              onClick={() => picker.current?.click()}
            >
              <Icon name="upload" /> Add your PDF
            </button>
            <input
              ref={picker}
              type="file"
              accept="application/pdf,.pdf"
              hidden
              onChange={(e) => {
                openInWorkspace(e.target.files?.[0]);
                e.target.value = '';
              }}
            />
            <a className="button button-quiet" href="#tools" onClick={toTools}>
              Choose a tool
            </a>
            <Link className="text-link" href="/privacy">
              Check it yourself
            </Link>
          </div>
        </div>
      </section>

      <section id="tools" className="index" aria-labelledby="tools-title" tabIndex={-1}>
        {/* Kept for screen readers and the heading outline; not shown. */}
        <h2 id="tools-title" className="visually-hidden">
          All tools
        </h2>
        <div className="index-groups">
          {indexBoxes.map((box) => (
            <div key={box[0]!.title} className="index-group">
              {box.map((g) => (
                <div key={g.title} className="index-section">
                  <h3>{g.title}</h3>
                  <ul>
                    {g.tools.map((t, i) => (
                      <li key={t.path}>
                        <Link href={t.path} className="index-link">
                          <span className="tab" data-tone={i % 4} aria-hidden="true">
                            <ToolIcon path={t.path} />
                          </span>
                          <span className="index-name">{t.name}</span>
                          <span className="index-desc">{t.description}</span>
                        </Link>
                      </li>
                    ))}
                  </ul>
                </div>
              ))}
            </div>
          ))}
        </div>
      </section>

      <section className="proof" aria-labelledby="proof-title">
        <div>
          <h2 id="proof-title">A rule your browser enforces</h2>
          <p>
            Every page is served with this line in its Content Security Policy. It tells your
            browser to refuse any connection to another server, even if our own code tried.
          </p>
          <Link className="text-link" href="/privacy">
            How to verify it in two minutes
          </Link>
        </div>
        <pre className="policy">
          <code>{connect}</code>
        </pre>
      </section>

      <section className="facts" aria-labelledby="facts-title">
        <h2 id="facts-title">No account, no upload, no catch</h2>
        <ul className="fact-list">
          <li>
            <Icon name="lock" />
            <span>Files are processed in your browser and never sent anywhere.</span>
          </li>
          <li>
            <Icon name="check" />
            <span>Works offline after your first visit.</span>
          </li>
          <li>
            <Icon name="download" />
            <span>
              Free and open source under AGPL-3.0.{' '}
              <a className="text-link" href={SITE.repoUrl} rel="noopener">
                Read the code
              </a>
            </span>
          </li>
        </ul>
      </section>
    </div>
  );
}
