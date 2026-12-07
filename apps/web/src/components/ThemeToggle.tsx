import { useSyncExternalStore } from 'react';
import { Icon } from './Icon.tsx';

type Theme = 'light' | 'dark';

// public/theme.js sets <html data-theme> before first paint and follows the system until the
// visitor chooses; this button flips it and saves the choice in this browser.
const root = () => document.documentElement;
const current = (): Theme => (root().dataset.theme === 'dark' ? 'dark' : 'light');
const subscribe = (onChange: () => void) => {
  const observer = new MutationObserver(onChange);
  observer.observe(root(), { attributes: true, attributeFilter: ['data-theme'] });
  return () => observer.disconnect();
};

export function ThemeToggle() {
  const theme = useSyncExternalStore(subscribe, current, () => 'light' as Theme);
  const next: Theme = theme === 'dark' ? 'light' : 'dark';
  const choose = () => {
    root().dataset.theme = next;
    try {
      window.localStorage.setItem('theme', next);
    } catch {
      // Storage blocked: the choice lasts until the page is closed.
    }
  };
  return (
    <button
      type="button"
      className="theme-toggle"
      onClick={choose}
      aria-label={`Switch to ${next} mode`}
      title={`Switch to ${next} mode`}
    >
      <Icon name={next === 'dark' ? 'moon' : 'sun'} />
    </button>
  );
}
