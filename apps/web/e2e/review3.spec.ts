// Review 3 of PR #61: a page tree whose /Count hides a page from pdf.js. pdf.js shows [A, B];
// pdf-lib walks [A, B, C], and C draws B's content stream. Removing B's line by "Existing text"
// was offered with no warning, and the line stayed in the download, on C. Now refused.
import { getDocument } from 'pdfjs-dist/legacy/build/pdf.mjs';
import { expect, test } from './fixtures.ts';

const DONE = 'Done on this device. Nothing was uploaded.';
const PICK = 'Choose a PDF or drop it here';

function classicPdf(bodies: string[]): Buffer {
  let out = '%PDF-1.7\n%\xe2\xe3\xcf\xd3\n';
  const offs: number[] = [];
  bodies.forEach((b, i) => {
    offs.push(out.length);
    out += `${i + 1} 0 obj\n${b}\nendobj\n`;
  });
  const xref = out.length;
  out += `xref\n0 ${bodies.length + 1}\n0000000000 65535 f \n`;
  for (const o of offs) out += `${String(o).padStart(10, '0')} 00000 n \n`;
  out += `trailer\n<< /Size ${bodies.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(out, 'latin1');
}
const stream = (d: string) => `<< /Length ${d.length} >>\nstream\n${d}\nendstream`;
const line = (y: number, s: string) => `BT /F1 14 Tf 72 ${y} Td (${s}) Tj ET`;
const RES = '/Resources << /Font << /F1 3 0 R >> >>';

const hiddenPage = classicPdf([
  '<< /Type /Catalog /Pages 2 0 R >>',
  '<< /Type /Pages /Kids [4 0 R] /Count 2 >>',
  '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>',
  '<< /Type /Pages /Parent 2 0 R /Kids [5 0 R 7 0 R 9 0 R] /Count 2 >>',
  `<< /Type /Page /Parent 4 0 R /MediaBox [0 0 612 792] ${RES} /Contents 6 0 R >>`,
  stream(line(700, 'Cover page')),
  `<< /Type /Page /Parent 4 0 R /MediaBox [0 0 612 792] ${RES} /Contents 8 0 R >>`,
  stream(`${line(700, 'Account SECRET4711')}\n${line(500, 'Keep this line')}`),
  `<< /Type /Page /Parent 4 0 R /MediaBox [0 0 612 792] ${RES} /Contents 8 0 R >>`,
]);

async function pdfjsPages(bytes: Buffer): Promise<string[]> {
  const task = getDocument({ data: new Uint8Array(bytes), verbosity: 0 });
  const doc = await task.promise;
  const out: string[] = [];
  for (let i = 1; i <= doc.numPages; i++) {
    const c = await (await doc.getPage(i)).getTextContent();
    out.push(c.items.map((it) => ('str' in it ? it.str : '')).join(' '));
  }
  await task.destroy();
  return out;
}

test('review3 (was BREAK): removing text from a file whose page tree hides a page from pdf.js is refused', async ({
  page,
}) => {
  await page.goto('/edit');
  await page
    .getByLabel(PICK)
    .setInputFiles({ name: 'hidden.pdf', mimeType: 'application/pdf', buffer: hiddenPage });
  await expect(page.getByRole('img', { name: 'Page 1 of 2' })).toBeVisible();
  expect(await pdfjsPages(hiddenPage)).toEqual(['Cover page', 'Account SECRET4711 Keep this line']);
  await page.getByRole('button', { name: 'Next page' }).click();
  await expect(page.getByRole('img', { name: 'Page 2 of 2' })).toBeVisible();
  await page.getByRole('button', { name: 'Existing text', exact: true }).click();
  await page
    .getByRole('list', { name: 'Text on this page' })
    .getByRole('button', { name: 'Account SECRET4711' })
    .click();
  await page.locator('#edit-properties').getByRole('button', { name: 'Remove' }).click();
  await page.getByRole('button', { name: 'Save edited PDF' }).click();
  await expect(page.getByRole('alert')).toContainText(/more than one way/, { timeout: 30_000 });
  await expect(page.getByText(DONE)).toHaveCount(0);
  await expect(page.getByRole('link', { name: /Download hidden-edited\.pdf/ })).toHaveCount(0);
});
