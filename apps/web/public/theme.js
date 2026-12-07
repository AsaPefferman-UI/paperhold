// Sets <html data-theme> before first paint: the visitor's saved light/dark choice, or else the
// system setting (followed live until they choose). Loaded from <head> as a file because the CSP
// allows only same-origin scripts, never inline ones. The toggle in the header saves the choice.
(() => {
  const root = document.documentElement;
  const system = window.matchMedia('(prefers-color-scheme: dark)');
  const saved = () => {
    try {
      const value = window.localStorage.getItem('theme');
      return value === 'light' || value === 'dark' ? value : null;
    } catch {
      return null; // Storage blocked: follow the system.
    }
  };
  const apply = () => {
    root.dataset.theme = saved() ?? (system.matches ? 'dark' : 'light');
  };
  apply();
  system.addEventListener('change', apply);
})();
