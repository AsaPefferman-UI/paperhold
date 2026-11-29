// Pre-filled settings from the page URL, e.g. /split?mode=ranges&pages=1-3,4-6, so a person or an
// AI assistant can share a link that opens a tool ready to use. Only the settings a tool declares
// in TOOLS (tools.ts) are read, each is validated, and anything invalid is ignored.
import type { ToolMeta, ToolParam } from '../tools.ts';

const PAGES = /^[\d\s,-]{1,200}$/;
// Printable text only: no control characters.
const TEXT = /^[^\p{Cc}]*$/u;

/** True if `raw` is an acceptable value for the parameter. */
export function validParam(spec: ToolParam, raw: string): boolean {
  const v = raw.trim();
  switch (spec.kind) {
    case 'choice':
      return spec.values.includes(v);
    case 'list': {
      const items = v.split(',').map((x) => x.trim());
      return items.length > 0 && items.every((x) => spec.values.includes(x));
    }
    case 'int': {
      if (!/^-?\d{1,7}$/.test(v)) return false;
      const n = Number(v);
      return n >= spec.min && n <= spec.max;
    }
    case 'pages':
      return PAGES.test(v);
    case 'text':
      return v.length > 0 && v.length <= spec.max && TEXT.test(v);
  }
}

/** The validated value of a declared parameter from the current URL, or undefined. */
export function urlParam(tool: ToolMeta, name: string, search = globalThis.location?.search ?? '') {
  const spec = tool.params?.find((p) => p.name === name);
  if (!spec) throw new Error(`${tool.path} declares no parameter "${name}"`);
  const raw = new URLSearchParams(search).get(name);
  return raw !== null && validParam(spec, raw) ? raw.trim() : undefined;
}
