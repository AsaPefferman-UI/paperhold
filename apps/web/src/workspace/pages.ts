/** The page elements the workspace shows, in order (one per page). */
export const pageElements = () => [...document.querySelectorAll<HTMLElement>('.ws-page')];

/** The page nearest the middle of the window: where the person is looking. */
export function pageInView(): number {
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
