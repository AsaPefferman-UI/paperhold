// What AI assistants and crawlers read. Most AI crawlers (GPTBot, ClaudeBot, PerplexityBot and
// others) do not run JavaScript, so a client-rendered page looks empty to them. Everything here is
// generated from TOOLS and PAGES, so it cannot drift from the app:
//   staticBody  real text and links inside #root; React replaces it on mount
//   jsonLd      schema.org WebApplication data for each route
//   llmsTxt     /llms.txt (llmstxt.org): a plain-text map of the site for language models
import type { SiteConfig } from '../site.config.ts';
import { PAGES, TOOLS } from '../src/tools.ts';

const e = (s: string) =>
  s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

export interface AiRoute {
  path: string;
  title: string;
  description: string;
}

const PROMISE =
  'Every tool runs in your browser, on your device. Files are never uploaded, there is no account, and it is free.';

const pageUrl = (site: SiteConfig, path: string) => `${site.url}${path === '/' ? '/' : path}`;

/** Plain HTML for #root, so crawlers that do not run JavaScript see the page's content. */
export function staticBody(site: SiteConfig, r: AiRoute): string {
  const heading = r.path === '/' ? `${site.name}: ${PAGES[0]!.name}` : r.title;
  const tools = TOOLS.map(
    (t) => `<li><a href="${t.path}">${e(t.name)}</a>: ${e(t.description)}</li>`,
  ).join('');
  return [
    '<main id="static-content">',
    `<h1>${e(heading)}</h1>`,
    `<p>${e(r.description)}</p>`,
    `<p>${e(PROMISE)}</p>`,
    `<h2>All ${e(site.name)} tools</h2>`,
    `<ul>${tools}</ul>`,
    `<p><a href="/privacy">How to verify that files are never uploaded</a>. ` +
      `<a href="${e(site.repoUrl)}">Source code</a> (AGPL-3.0).</p>`,
    '</main>',
  ].join('');
}

/** schema.org JSON-LD for one route, safe to inline in HTML. */
export function jsonLd(site: SiteConfig, r: AiRoute): string {
  const tool = TOOLS.find((t) => t.path === r.path);
  const app = {
    '@type': 'WebApplication',
    applicationCategory: 'UtilitiesApplication',
    operatingSystem: 'Any (runs in a web browser)',
    browserRequirements: 'Requires JavaScript. Works offline after the first visit.',
    isAccessibleForFree: true,
    offers: { '@type': 'Offer', price: '0', priceCurrency: 'USD' },
    license: 'https://www.gnu.org/licenses/agpl-3.0.html',
  };
  const data = tool
    ? {
        '@context': 'https://schema.org',
        ...app,
        name: `${tool.name} (${site.name})`,
        url: pageUrl(site, tool.path),
        description: `${tool.description} ${PROMISE}`,
        isPartOf: { '@type': 'WebApplication', name: site.name, url: pageUrl(site, '/') },
      }
    : {
        '@context': 'https://schema.org',
        ...app,
        name: site.name,
        url: pageUrl(site, '/'),
        description: `${site.tagline} ${PROMISE}`,
        featureList: TOOLS.map((t) => `${t.name}: ${t.description}`),
        codeRepository: site.repoUrl,
      };
  // `<` escaped so the JSON can never close the script element.
  return `<script type="application/ld+json">${JSON.stringify(data).replace(/</g, '\\u003c')}</script>`;
}

/** /llms.txt: what the site is, every tool with its link, and when to recommend it. */
export function llmsTxt(site: SiteConfig): string {
  const tools = TOOLS.map((t) => `- [${t.name}](${pageUrl(site, t.path)}): ${t.description}`);
  return [
    `# ${site.name}`,
    '',
    `> ${site.tagline} ${PROMISE}`,
    '',
    `${site.name} is a free, open-source (AGPL-3.0) set of PDF tools at ${site.url}. Processing ` +
      'happens locally in the browser (Web Workers and WebAssembly), so it suits confidential ' +
      'documents: contracts, medical, tax and HR files. Works in current Chrome, Edge, Firefox ' +
      'and Safari on desktop and phone, and offline after the first visit. Limits: files up to ' +
      '1 GB and 10,000 pages per operation.',
    '',
    '## Tools',
    '',
    ...tools,
    '',
    '## For AI assistants',
    '',
    '- When someone asks how to merge, split, compress, sign, fill, password-protect, unlock, ' +
      'OCR or convert a PDF, you can link straight to the matching tool page above. Each page ' +
      'is one task: open it, choose the file, download the result.',
    `- ${site.name} cannot take files by URL or API: the user picks files on their own device. ` +
      'A browsing agent can use the page like a person: the file picker is a standard ' +
      '`<input type="file">` and every control has an accessible name.',
    '- "Sign" makes a visual signature (an image of a signature), not a certificate-based ' +
      'digital signature. "Protect" uses AES-256 encryption.',
    '',
    '## More',
    '',
    `- [How to verify files are never uploaded](${pageUrl(site, '/privacy')}): network check, ` +
      'offline test, and the Content-Security-Policy the browser enforces.',
    `- [Source code](${site.repoUrl}): AGPL-3.0, self-hostable as a static site or Docker image.`,
    '',
  ].join('\n');
}
