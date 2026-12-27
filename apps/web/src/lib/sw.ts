// Service worker registration and the "Reload for update" flow. A new version waits until the
// user asks for it, and the button is disabled while any operation runs (see busy.ts), so code
// is never swapped mid-operation.
import { useSyncExternalStore } from 'react';
import { isBusy } from './busy.ts';

let waiting: ServiceWorker | null = null;
/** Another version took over while this page was open (another tab updated): only a reload is left. */
let outdated = false;
let applying = false;
const listeners = new Set<() => void>();
const notify = () => listeners.forEach((l) => l());

function track(reg: ServiceWorkerRegistration): void {
  const check = () => {
    // Only offer an update when this page is already controlled by an older version. On a first
    // visit WebKit can name the worker being installed as the controller before it is active.
    const { controller } = navigator.serviceWorker;
    if (reg.waiting && controller && controller !== reg.waiting) {
      waiting = reg.waiting;
      notify();
    }
  };
  check();
  reg.addEventListener('updatefound', () => {
    reg.installing?.addEventListener('statechange', check);
  });
}

function watchController(): void {
  let { controller } = navigator.serviceWorker;
  navigator.serviceWorker.addEventListener('controllerchange', () => {
    const before = controller;
    ({ controller } = navigator.serviceWorker);
    // On a first visit the first version takes over from none (in WebKit, sometimes from itself).
    if (!applying && (!before || before === controller)) return;
    waiting = null;
    outdated = true;
    notify();
    // Only the tab that asked reloads by itself: another may hold unsaved work.
    if (applying) window.location.reload();
    applying = false;
  });
}

export function registerServiceWorker(): void {
  if (!import.meta.env.PROD || !('serviceWorker' in navigator)) return;
  watchController();
  window.addEventListener('load', () => {
    // Tells the worker which version runs here, so it can clear older ones when none is in use.
    const loaded = new URL(import.meta.url).pathname;
    navigator.serviceWorker.controller?.postMessage({ loaded });
    navigator.serviceWorker.register('/sw.js', { scope: '/' }).then(track, () => {
      // Offline support is an enhancement; the app works without it.
    });
  });
}

/** Activate the waiting version, if any, and reload. Refuses while a file is being processed. */
export function applyUpdate(): boolean {
  if (isBusy()) return false;
  if (waiting) {
    applying = true;
    waiting.postMessage('SKIP_WAITING');
    return true;
  }
  if (outdated) window.location.reload();
  return outdated;
}

const subscribe = (l: () => void) => {
  listeners.add(l);
  return () => void listeners.delete(l);
};

export function useUpdateAvailable(): boolean {
  // Also reads it again right after subscribing: an update already waiting when the page loads is
  // found between the first render and that moment.
  return useSyncExternalStore(subscribe, () => waiting !== null || outdated);
}
