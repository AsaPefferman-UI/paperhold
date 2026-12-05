import { useSyncExternalStore, type AnchorHTMLAttributes, type MouseEvent } from 'react';

const subscribe = (cb: () => void) => {
  window.addEventListener('popstate', cb);
  return () => window.removeEventListener('popstate', cb);
};

export function usePath(): string {
  return useSyncExternalStore(subscribe, () => window.location.pathname);
}

// A page with unsaved work can ask before the app moves to another route. Links go through
// navigate(); Back and Forward arrive as popstate, so the guard puts the route back if the user
// chooses to stay. Closing or reloading the tab is the page's own beforeunload handler.
type LeaveGuard = () => string | null;
let leaveGuard: LeaveGuard | null = null;
let shownPath = typeof window === 'undefined' ? '' : window.location.pathname;
let shownUrl = typeof window === 'undefined' ? '' : window.location.href;

/** Ask before leaving the current route while `guard` returns a message. Returns the remover. */
export function setLeaveGuard(guard: LeaveGuard): () => void {
  leaveGuard = guard;
  return () => {
    if (leaveGuard === guard) leaveGuard = null;
  };
}

function mayLeave(): boolean {
  const message = leaveGuard?.();
  return !message || window.confirm(message);
}

if (typeof window !== 'undefined') {
  // Registered at import, so it runs before usePath's listener reads the new location.
  window.addEventListener('popstate', () => {
    const path = window.location.pathname;
    if (path !== shownPath && !mayLeave()) {
      window.history.pushState(null, '', shownUrl);
      return;
    }
    shownPath = path;
    shownUrl = window.location.href;
  });
}

export function navigate(to: string): void {
  const path = new URL(to, window.location.href).pathname;
  if (path !== shownPath && !mayLeave()) return;
  window.history.pushState(null, '', to);
  shownPath = path;
  shownUrl = window.location.href;
  window.dispatchEvent(new PopStateEvent('popstate'));
  window.scrollTo(0, 0);
}

/** Same-origin link with client-side navigation; plain <a> semantics for keyboard and middle-click. */
export function Link({
  href,
  onClick,
  ...rest
}: AnchorHTMLAttributes<HTMLAnchorElement> & { href: string }) {
  const handle = (e: MouseEvent<HTMLAnchorElement>) => {
    onClick?.(e);
    if (e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey)
      return;
    e.preventDefault();
    navigate(href);
  };
  return <a href={href} onClick={handle} {...rest} />;
}
