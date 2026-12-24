import { contentSecurityPolicy } from '../security-headers.ts';
import { resolveSite } from '../site.config.ts';
import { PAGES, slugOf, TOOL_GROUPS, TOOLS } from '../src/tools.ts';
import { expect, test } from './fixtures.ts';

const URL_BASE = resolveSite(process.env).url;

test('landing page: the promise, a link to every tool, and the real policy line', async ({
  page,
}) => {
  await page.goto('/');
  await expect(page.getByRole('heading', { level: 1 })).toHaveText(
    'Your PDFs never leave this tab',
  );
  for (const tool of TOOLS) {
    await expect(
      page
        .locator('#tools')
        .getByRole('link', { name: new RegExp(tool.name.replace(/[()]/g, '.')) })
        .first(),
    ).toHaveAttribute('href', tool.path);
  }
  await expect(page.locator('.proof code')).toHaveText("connect-src 'self'");
  // Replaced by the drop target, with the tools listed right below it.
  await expect(page.getByLabel('Choose a PDF or drop it here')).toBeAttached();
  await expect(
    page.locator('.hero').getByText(/Add your PDF|Choose a tool|Check it yourself/),
  ).toHaveCount(0);
  await page.getByRole('link', { name: 'all on your own device.' }).click();
  await expect(page).toHaveURL(/\/privacy$/);
});

test('the header opens the workspace, lists every tool in one menu, and links the privacy page', async ({
  page,
}) => {
  await page.goto('/');
  const nav = page.getByRole('navigation', { name: 'Main' });
  const menu = nav.locator('#all-tools');
  const all = nav.getByRole('button', { name: 'All tools' });
  await expect(menu).toBeHidden();
  await all.click();
  await expect(all).toHaveAttribute('aria-expanded', 'true');
  await expect(menu.getByRole('link')).toHaveCount(TOOLS.length);
  for (const g of TOOL_GROUPS) {
    await expect(menu.getByRole('list', { name: g.title }).getByRole('link')).toHaveText(
      g.tools.map((t) => t.name),
    );
  }

  // Escape closes it and gives focus back to its button; a click elsewhere closes it too.
  await menu.getByRole('link').first().focus();
  await page.keyboard.press('Escape');
  await expect(menu).toBeHidden();
  await expect(all).toBeFocused();
  await all.click();
  await page.mouse.click(5, 600);
  await expect(menu).toBeHidden();

  // Choosing a tool closes the menu and marks where you are.
  await all.click();
  await menu.getByRole('link', { name: 'Merge PDFs' }).click();
  await expect(page).toHaveURL(/\/merge$/);
  await expect(menu).toBeHidden();
  await expect(all).toHaveAttribute('data-current', 'true');
  await all.click();
  await expect(menu.getByRole('link', { name: 'Merge PDFs' })).toHaveAttribute(
    'aria-current',
    'page',
  );

  const open = nav.getByRole('link', { name: 'Open a PDF' });
  await open.click();
  await expect(page).toHaveURL(/\/workspace$/);
  await expect(open).toHaveAttribute('aria-current', 'page');
  await expect(menu).toBeHidden();
  await nav.getByRole('link', { name: 'Is it private?' }).click();
  await expect(page).toHaveURL(/\/privacy$/);
});

test('privacy page shows exactly the policy the server sends', async ({ page, request }) => {
  const header = (await request.get('/privacy')).headers()['content-security-policy'];
  expect(header).toBe(contentSecurityPolicy());
  await page.goto('/privacy');
  const shown = (await page.locator('.policy:not(.vote-sample) code').textContent())!.replace(
    /;\n/g,
    '; ',
  );
  expect(shown).toBe(header);
  await expect(page.getByText('This site runs no analytics at all.')).toBeVisible();
});

test('the server allows installed fonts to this site only, and denies other device features', async ({
  request,
}) => {
  const policy = (await request.get('/edit')).headers()['permissions-policy'];
  // Edit text may use installed fonts (ADR 0010, route 2); no embedded frame can ask for them.
  expect(policy).toContain('local-fonts=(self)');
  expect(policy).toContain('camera=()');
});

test('every route has its own title, description, canonical URL and OG image', async ({
  request,
}) => {
  for (const { path } of [...PAGES, ...TOOLS]) {
    const html = await (await request.get(path)).text();
    const title = /<title>([^<]+)<\/title>/.exec(html)?.[1];
    expect(title, path).toBeTruthy();
    expect(html, path).toMatch(/<meta name="description" content="[^"]{20,}"/);
    expect(html, path).toContain(`<link rel="canonical" href="${URL_BASE}${path}"`);
    expect(html, path).toContain(`/og/${slugOf(path)}.png`);
    const og = await request.get(`/og/${slugOf(path)}.png`);
    expect(og.headers()['content-type']).toContain('image/png');
  }
});

test('sitemap, robots and web manifest', async ({ request }) => {
  const sitemap = await (await request.get('/sitemap.xml')).text();
  for (const { path } of [...PAGES, ...TOOLS])
    expect(sitemap).toContain(`<loc>${URL_BASE}${path}</loc>`);
  const robots = await (await request.get('/robots.txt')).text();
  expect(robots).toContain(`Sitemap: ${URL_BASE}/sitemap.xml`);
  const manifest = await (await request.get('/manifest.webmanifest')).json();
  expect(manifest).toMatchObject({ start_url: '/', display: 'standalone' });
  expect(manifest.icons.map((i: { sizes: string }) => i.sizes)).toEqual(
    expect.arrayContaining(['192x192', '512x512']),
  );
});

test('crawlers that do not run JavaScript still get content, links and structured data', async ({
  request,
}) => {
  for (const { path } of [...PAGES, ...TOOLS]) {
    const html = await (await request.get(path)).text();
    const body = /<div id="root">([\s\S]*?)<\/div>/.exec(html)?.[1] ?? '';
    expect(body, path).toMatch(/<h1>[^<]{5,}<\/h1>/);
    for (const tool of TOOLS) expect(body, path).toContain(`<a href="${tool.path}">`);
    const ld = /<script type="application\/ld\+json">([^<]+)<\/script>/.exec(html)?.[1];
    expect(JSON.parse(ld!), path).toMatchObject({
      '@type': 'WebApplication',
      isAccessibleForFree: true,
    });
  }
  const llms = await request.get('/llms.txt');
  expect(llms.headers()['content-type']).toContain('text/plain');
  const text = await llms.text();
  expect(text).toMatch(/^# \S/);
  for (const tool of TOOLS) expect(text).toContain(`(${URL_BASE}${tool.path})`);
  expect(await (await request.get('/robots.txt')).text()).toContain(`${URL_BASE}/llms.txt`);
});

test('every tool has Markdown details, linked from its page and from llms-full.txt', async ({
  request,
}) => {
  const full = await (await request.get('/llms-full.txt')).text();
  for (const tool of TOOLS) {
    const md = await request.get(`${tool.path}.md`);
    expect(md.status(), tool.path).toBe(200);
    expect(md.headers()['content-type'], tool.path).toContain('text/markdown');
    const text = await md.text();
    expect(text, tool.path).toContain(`# ${tool.name}`);
    for (const p of tool.params ?? []) expect(text, tool.path).toContain(`| \`${p.name}\` |`);
    for (const step of tool.steps ?? []) expect(text, tool.path).toContain(step);
    for (const note of tool.notes ?? []) expect(text, tool.path).toContain(`- ${note}`);
    expect(full).toContain(`# ${tool.name}`);
    const html = await (await request.get(tool.path)).text();
    expect(html).toContain(`<link rel="alternate" type="text/markdown" href="${tool.path}.md" />`);
  }
});

test('tool pages load at their clean URL with no redirect', async ({ request }) => {
  for (const { path } of [...PAGES, ...TOOLS]) {
    expect((await request.get(path, { maxRedirects: 0 })).status(), path).toBe(200);
  }
});

test('a link can pre-fill a tool, and invalid settings are ignored', async ({ page }) => {
  await page.goto('/split?mode=every&every=3');
  await expect(page.getByRole('radio', { name: /Split every N pages/ })).toBeChecked();
  await expect(page.getByLabel('Pages per file')).toHaveValue('3');
  await page.goto('/watermark?text=DRAFT&color=red&opacity=500');
  await expect(page.getByLabel('Text', { exact: true })).toHaveValue('DRAFT');
  await expect(page.getByLabel('Colour')).toHaveValue('red');
  await expect(page.getByText('Opacity: 25%')).toBeVisible();
});

test('the crawler content is replaced once the app runs', async ({ page }) => {
  await page.goto('/merge');
  await expect(page.getByRole('heading', { level: 1 })).toHaveCount(1);
  await expect(page.locator('#static-content')).toHaveCount(0);
});

test('unknown paths get the 404 page, marked noindex', async ({ page, request }) => {
  const res = await request.get('/definitely-not-here');
  expect(res.status()).toBe(404);
  expect(await res.text()).toContain('<meta name="robots" content="noindex" />');
  await page.goto('/definitely-not-here');
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('Page not found');
});

test('the theme is light by default, even on a dark system, until the header toggle picks dark', async ({
  page,
}) => {
  const html = page.locator('html');
  await page.emulateMedia({ colorScheme: 'dark' });
  await page.goto('/');
  await expect(html).toHaveAttribute('data-theme', 'light');

  await page.getByRole('button', { name: 'Switch to dark mode' }).click();
  await expect(html).toHaveAttribute('data-theme', 'dark');
  await page.reload();
  await expect(html).toHaveAttribute('data-theme', 'dark');
  await expect(page.getByRole('button', { name: 'Switch to light mode' })).toBeVisible();
});
