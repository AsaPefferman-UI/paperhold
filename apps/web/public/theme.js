// Sets <html data-theme> before first paint: the visitor's saved light/dark choice, or else light
// (the default for everyone, whatever the system setting). Loaded from <head> as a file because
// the CSP allows only same-origin scripts, never inline ones. The toggle in the header saves the
// choice.
(() => {
  let saved = null;
  try {
    saved = window.localStorage.getItem('theme');
  } catch {
    // Storage blocked: light.
  }
  document.documentElement.dataset.theme = saved === 'dark' ? 'dark' : 'light';
})();
