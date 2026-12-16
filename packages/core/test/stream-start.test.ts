// Where a stream's data starts (PR #61 review 14 F). pdf-lib starts it after `stream` and SP CR
// LF, CR LF, CR or LF, if there; pdf.js after the next line end, wherever it is. The first gate
// refuses a stream unless the two start at the same byte.
import { describe, expect, it } from 'vitest';
import { loadPdf } from '../src/pdf.ts';
import { pdfLibStreamData, pdfjsStreamData } from '../src/content/pdfjs-syntax.ts';

const latin = (s: string) => Uint8Array.from(s, (c) => c.charCodeAt(0));

/**
 * A one-page file whose content stream follows `stream` with `after`, then its data. Its
 * /Length is pdf-lib's length (bytes from where pdf-lib starts), so `lengthProblem` passes.
 */
function file(after: string, data = 'BT /F1 24 Tf 72 700 Td (Hello) Tj ET'): Uint8Array {
  const lead = /^( \r\n|\r\n|\r|\n)/.exec(after)?.[0] ?? '';
  const length = after.length - lead.length + data.length;
  let out = '%PDF-1.7\n%\xe2\xe3\xcf\xd3\n';
  const at: number[] = [];
  for (const [n, body] of [
    [1, '<< /Type /Catalog /Pages 2 0 R >>'],
    [2, '<< /Type /Pages /Kids [3 0 R] /Count 1 >>'],
    [
      3,
      '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>',
    ],
    [4, '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>'],
    [5, `<< /Length ${length} >>\nstream${after}${data}\nendstream`],
  ] as [number, string][]) {
    at[n] = out.length;
    out += `${n} 0 obj\n${body}\nendobj\n`;
  }
  const xref = out.length;
  out += `xref\n0 ${at.length}\n0000000000 65535 f \n${at
    .slice(1)
    .map((o) => `${String(o).padStart(10, '0')} 00000 n \n`)
    .join('')}trailer\n<< /Size ${at.length} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return latin(out);
}

async function gate(bytes: Uint8Array): Promise<string | null> {
  let why: string | null = null;
  await loadPdf(bytes.slice(), { onReaders: (w) => (why = w) });
  return why;
}

describe('stream data start: pdf-lib and pdf.js', () => {
  const at = (s: string) => {
    const b = latin(`stream${s}DATA`);
    return [pdfLibStreamData(b, 0), pdfjsStreamData(b, 0)];
  };
  it('agree after CR LF, LF, CR and SP CR LF', () => {
    expect(at('\r\n')).toEqual([8, 8]);
    expect(at('\n')).toEqual([7, 7]);
    expect(at('\r')).toEqual([7, 7]);
    expect(at(' \r\n')).toEqual([9, 9]);
    expect(at('\r\r\n')).toEqual([7, 7]);
  });
  it('differ after SP LF, a tab, or no line end', () => {
    expect(at(' \n')).toEqual([6, 8]);
    expect(at('\t\r\n')).toEqual([6, 9]);
    expect(at('(x\n')).toEqual([6, 9]);
  });

  for (const [what, after] of [
    ['CR LF', '\r\n'],
    ['LF', '\n'],
    ['CR', '\r'],
    ['SP CR LF', ' \r\n'],
  ] as const) {
    it(`a stream after ${what} passes the gate`, async () => {
      expect(await gate(file(after))).toBe(null);
    });
  }
  for (const [what, after] of [
    ['SP LF', ' \n'],
    ['two spaces and LF', '  \n'],
    ['a tab and CR LF', '\t\r\n'],
  ] as const) {
    it(`a stream after ${what} is refused`, async () => {
      expect(await gate(file(after))).toMatch(/object 5: its data starts at another byte/);
    });
  }
  it('a stream whose data follows `stream` directly is refused', async () => {
    expect(await gate(file('', '(x) Tj\nBT /F1 24 Tf 72 700 Td (Hello) Tj ET'))).toMatch(
      /object 5: its data starts at another byte/,
    );
  });
});
