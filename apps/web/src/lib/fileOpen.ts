// Whether the workspace has a file open. The header, which is outside it, then shows no tools of
// its own (components/Layout.tsx).
import { useLayoutEffect, useSyncExternalStore } from 'react';

let open = false;
const listeners = new Set<() => void>();

function set(next: boolean): void {
  open = next;
  for (const listener of listeners) listener();
}

const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => void listeners.delete(listener);
};

export const useFileOpen = (): boolean => useSyncExternalStore(subscribe, () => open);

/** Say a file is open for as long as the calling component is shown. */
export function useMarkFileOpen(): void {
  useLayoutEffect(() => {
    set(true);
    return () => set(false);
  }, []);
}
