import type { SignaturePlacement } from '@pdf-tools/core';
import {
  useEffect,
  useRef,
  useState,
  type KeyboardEvent,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
} from 'react';
import { SIGN_NOTICE, useSignature } from '../tools/options/signature.tsx';
import type { Version } from './history.ts';

const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));
const MIN_WIDTH = 0.05;

/** The page elements shown, in order (Workspace.tsx renders one per page). */
const pageElements = () => [...document.querySelectorAll<HTMLElement>('.ws-page')];

/** The page nearest the middle of the window: where the person is looking. */
function pageInView(): number {
  const middle = window.innerHeight / 2;
  let best = 0;
  let distance = Infinity;
  pageElements().forEach((el, i) => {
    const r = el.getBoundingClientRect();
    const d = middle < r.top ? r.top - middle : middle > r.bottom ? middle - r.bottom : 0;
    if (d < distance) {
      best = i;
      distance = d;
    }
  });
  return best;
}

/** Keep the whole signature on its page. */
function fit(place: SignaturePlacement, page: HTMLElement, aspect: number): SignaturePlacement {
  const r = page.getBoundingClientRect();
  const width = clamp(place.width, MIN_WIDTH, 1);
  const height = (width * r.width) / aspect / r.height;
  return {
    ...place,
    width,
    x: clamp(place.x, 0, 1 - width),
    y: clamp(place.y, 0, Math.max(0, 1 - height)),
  };
}

interface Options {
  open: boolean;
  version: Version;
  pageCount: number;
  /** The pages shown are this version's. */
  fresh: boolean;
  busy: boolean;
  apply: (image: ArrayBuffer, placements: SignaturePlacement[], summary: string) => void;
  applyButton: (props: { disabled: boolean; onClick: () => void }) => ReactNode;
}

/** Sign in the workspace: the signature sits on the open page, to drag where it goes. */
export function useSignTool({
  open,
  version,
  pageCount,
  fresh,
  busy,
  apply,
  applyButton,
}: Options) {
  const signature = useSignature();
  const [place, setPlace] = useState<SignaturePlacement>({ page: 0, x: 0.55, y: 0.8, width: 0.3 });
  const [allPages, setAllPages] = useState(false);
  // Once a version is signed nothing is being placed, until another signature is asked for.
  const [another, setAnother] = useState<Version | null>(null);
  const placing = !version.signed || another === version;
  // The signature pad mounts when Sign first opens, then stays, so switching tools keeps it.
  const [opened, setOpened] = useState(open);
  if (open && !opened) setOpened(true);

  const box = useRef<HTMLDivElement>(null);
  const page = Math.min(place.page, Math.max(0, pageCount - 1));
  const dragging = useRef<AbortController | null>(null);
  useEffect(() => () => dragging.current?.abort(), []);

  /** Change the place, keeping the signature inside its page as shown. */
  const change = (next: SignaturePlacement) => {
    const r = box.current?.getBoundingClientRect();
    const target = pageElements()[next.page];
    setPlace(r && r.height > 0 && target ? fit(next, target, r.width / r.height) : next);
  };

  const toPageInView = () => setPlace((p) => ({ ...p, page: pageInView() }));

  const onPointerDown = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (e.button !== 0) return;
    e.preventDefault();
    e.currentTarget.focus();
    const r = e.currentTarget.getBoundingClientRect();
    const grab = { x: e.clientX - r.left, y: e.clientY - r.top };
    const aspect = r.width / r.height;
    const width = place.width;
    const pointer = e.pointerId;
    dragging.current?.abort();
    const ctl = new AbortController();
    dragging.current = ctl;
    // On the window, not captured: the signature moves to another element with each page.
    const onMove = (m: PointerEvent) => {
      if (m.pointerId !== pointer) return;
      const pages = pageElements();
      const over = pages.findIndex((el) => {
        const p = el.getBoundingClientRect();
        return m.clientY >= p.top && m.clientY <= p.bottom;
      });
      setPlace((prev) => {
        const index = over < 0 ? prev.page : over;
        const target = pages[index];
        if (!target) return prev;
        const p = target.getBoundingClientRect();
        return fit(
          {
            page: index,
            x: (m.clientX - grab.x - p.left) / p.width,
            y: (m.clientY - grab.y - p.top) / p.height,
            width,
          },
          target,
          aspect,
        );
      });
    };
    const onEnd = (m: PointerEvent) => {
      if (m.pointerId === pointer) ctl.abort();
    };
    window.addEventListener('pointermove', onMove, { signal: ctl.signal });
    window.addEventListener('pointerup', onEnd, { signal: ctl.signal });
    window.addEventListener('pointercancel', onEnd, { signal: ctl.signal });
  };

  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    const step = e.shiftKey ? 0.05 : 0.01;
    const moves: Record<string, Partial<SignaturePlacement>> = {
      ArrowLeft: { x: place.x - step },
      ArrowRight: { x: place.x + step },
      ArrowUp: { y: place.y - step },
      ArrowDown: { y: place.y + step },
      '+': { width: place.width + 0.02 },
      '=': { width: place.width + 0.02 },
      '-': { width: place.width - 0.02 },
    };
    const by = moves[e.key];
    if (!by) return;
    e.preventDefault();
    change({ ...place, page, ...by });
  };

  /** The signature on page `index`, or null. */
  const overlay = (index: number): ReactNode => {
    // Right after Apply, a still copy stays put until the signed page itself is drawn.
    if (!open || !signature.url || !(placing || !fresh)) return null;
    if (index !== page && !allPages) return null;
    const style = {
      left: `${place.x * 100}%`,
      top: `${place.y * 100}%`,
      width: `${place.width * 100}%`,
    };
    if (index !== page || !placing || busy) {
      return (
        <div className="ws-sig-copy" style={style} aria-hidden="true">
          <img src={signature.url} alt="" draggable={false} />
        </div>
      );
    }
    return (
      <div
        ref={box}
        className="place-sig"
        role="slider"
        tabIndex={0}
        aria-label="Signature position. Arrow keys move it, plus and minus resize it."
        aria-valuetext={`Page ${page + 1}, ${Math.round(place.x * 100)}% from left, ${Math.round(place.y * 100)}% from top, ${Math.round(place.width * 100)}% wide`}
        aria-valuenow={Math.round(place.x * 100)}
        style={style}
        onPointerDown={onPointerDown}
        onKeyDown={onKeyDown}
      >
        <img
          src={signature.url}
          alt=""
          draggable={false}
          onLoad={() => change({ ...place, page })}
        />
      </div>
    );
  };

  const go = async () => {
    if (!signature.active) return;
    await signature.keep();
    const image = await signature.active.arrayBuffer();
    const pages = allPages ? [...Array(pageCount).keys()] : [page];
    apply(
      image,
      pages.map((p) => ({ ...place, page: p })),
      allPages ? 'Signature, every page' : `Signature, page ${page + 1}`,
    );
  };

  const panel = opened && (
    <div className="ws-panel-part" hidden={!open}>
      <p className="hint" role="note">
        {SIGN_NOTICE}
      </p>
      {!placing && (
        <>
          <p>Signed. Undo takes the signature off again.</p>
          <button
            type="button"
            className="button button-quiet"
            disabled={busy || !fresh}
            onClick={() => {
              setAnother(version);
              toPageInView();
            }}
          >
            Add another signature
          </button>
        </>
      )}
      <div className="ws-panel-part" hidden={!placing}>
        {signature.fields}
        {signature.active ? (
          <>
            <p className="hint">
              Drag the signature on the page to where it goes, or focus it and use the arrow keys.
            </p>
            <div className="fields">
              <label className="field">
                <span>Page</span>
                <select
                  value={page}
                  disabled={busy}
                  onChange={(e) => {
                    const next = Number(e.target.value);
                    setPlace((p) => ({ ...p, page: next }));
                    pageElements()[next]?.scrollIntoView({ block: 'end' });
                  }}
                >
                  {Array.from({ length: pageCount }, (_, i) => (
                    <option key={i} value={i}>
                      {i + 1} of {pageCount}
                    </option>
                  ))}
                </select>
              </label>
              <label className="field">
                <span>Size: {Math.round(place.width * 100)}% of the page width</span>
                <input
                  type="range"
                  min={MIN_WIDTH * 100}
                  max={100}
                  value={Math.round(place.width * 100)}
                  disabled={busy}
                  onChange={(e) => change({ ...place, page, width: Number(e.target.value) / 100 })}
                />
              </label>
              <label className="check field-wide">
                <input
                  type="checkbox"
                  checked={allPages}
                  disabled={busy}
                  onChange={(e) => setAllPages(e.target.checked)}
                />
                <span>Same place on every page</span>
              </label>
            </div>
          </>
        ) : (
          <p className="hint">Draw, type or upload a signature first.</p>
        )}
        {applyButton({
          disabled: !fresh || !signature.active || pageCount === 0,
          onClick: () => void go(),
        })}
      </div>
    </div>
  );

  return {
    panel,
    overlay,
    /** A signature is on the page but not in the document yet. */
    pending: open && placing && signature.active !== null,
    /** Put the signature on the page being looked at. Call when Sign opens. */
    toPageInView,
  };
}
