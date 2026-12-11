// ADR 0010 step 0: how often can a line of existing text take a realistic edit in the font that
// is already in the file (route 1)? For every PDF in a folder, every text chain core can remove
// is checked: is it eligible for an in-place rewrite at all (one font and size throughout, level,
// visible, the font maps characters and allows editing), and can its font show each edit below?
// Usage: node packages/core/scripts/edit-in-place-coverage.ts <folder> [--fonts]
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { PDFDict, PDFName, PDFRef } from 'pdf-lib';
import { encodeInFont, type FontFacts, fontFacts } from '../src/content/fontmap.ts';
import { pageResources, readPageText } from '../src/content/page.ts';
import { loadPdf } from '../src/pdf.ts';

const dir = process.argv[2];
const listFonts = process.argv.includes('--fonts');
if (!dir) throw new Error('Usage: edit-in-place-coverage.ts <folder> [--fonts]');

/** Realistic edits: each is feasible when the font can show every character of every text. */
const EDITS: Record<string, string[]> = {
  'any digit': ['0123456789'],
  date: ['December 11, 2026', '12/11/2026'],
  amount: ['$1,234.50', '£98.75'],
  name: ['Jordan Lee', 'Maria Gonzalez', 'Wei Zhang', 'Fatima Khan', 'Sam O’Brien'],
  word: ['approved', 'total', 'paid', 'draft', 'signed', 'final'],
  'A–Z a–z': ['ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz'],
};

interface Row {
  file: string;
  runs: number;
  eligible: number;
  why: Map<string, number>;
  ok: Map<string, number>;
  fonts: Set<string>;
  /** Sums over eligible lines: digits (of 10) and lower-case letters (of 26) the font shows. */
  digits: number;
  letters: number;
  error?: string;
}

const level = (m: number[]) =>
  Math.abs(m[1]!) < 1e-6 && Math.abs(m[2]!) < 1e-6 && m[0]! > 0 && m[3]! > 0;
const bump = (m: Map<string, number>, k: string) => m.set(k, (m.get(k) ?? 0) + 1);

const rows: Row[] = [];
for (const name of readdirSync(dir)
  .filter((f) => f.toLowerCase().endsWith('.pdf'))
  .sort()) {
  const row: Row = {
    file: name,
    runs: 0,
    eligible: 0,
    why: new Map(),
    ok: new Map(),
    fonts: new Set(),
    digits: 0,
    letters: 0,
  };
  rows.push(row);
  try {
    const doc = await loadPdf(new Uint8Array(readFileSync(join(dir, name))));
    for (const page of doc.getPages()) {
      const text = readPageText(page);
      const res = pageResources(page);
      const fontDicts = page.node.Resources()?.get(PDFName.of('Font'));
      const fonts =
        fontDicts instanceof PDFRef ? doc.context.lookup(fontDicts) : (fontDicts as unknown);
      const cache = new Map<string, FontFacts | null>();
      const factsFor = (n: string): FontFacts | null => {
        if (cache.has(n)) return cache.get(n)!;
        let f: FontFacts | null = null;
        const raw = fonts instanceof PDFDict ? fonts.get(PDFName.of(n)) : undefined;
        const d = raw instanceof PDFRef ? doc.context.lookup(raw) : raw;
        const info = res.font(n);
        if (d instanceof PDFDict && info)
          f = fontFacts(doc.context, d, info, text.interpretation.used.get(n));
        cache.set(n, f);
        return f;
      };
      for (const run of text.interpretation.runs) {
        if (run.refuse !== null || run.hidden) continue;
        row.runs++;
        const facts = run.font === null ? null : factsFor(run.font);
        if (facts)
          row.fonts.add(
            `${facts.name} (${facts.embedded}${facts.fsType !== undefined ? `, fsType ${facts.fsType}` : ''}): ${facts.refuse ?? `${facts.codes.size} chars`}`,
          );
        const why = !run.uniform
          ? 'font or spacing changes in the line'
          : !level(run.matrix)
            ? 'rotated or skewed'
            : !facts
              ? 'font unreadable'
              : facts.refuse;
        if (why) {
          bump(row.why, why);
          continue;
        }
        row.eligible++;
        for (const c of '0123456789') if (facts.codes.has(c)) row.digits++;
        for (const c of 'abcdefghijklmnopqrstuvwxyz') if (facts.codes.has(c)) row.letters++;
        for (const [edit, texts] of Object.entries(EDITS)) {
          if (texts.every((t) => 'codes' in encodeInFont(facts!, t))) bump(row.ok, edit);
        }
      }
    }
  } catch (e) {
    row.error = String(e);
  }
}

const pct = (a: number, b: number) => (b === 0 ? '-' : `${Math.round((100 * a) / b)}%`);
const head = ['File', 'Lines', 'Eligible', ...Object.keys(EDITS)];
console.info(`| ${head.join(' | ')} |`);
console.info(`| ${head.map(() => '---').join(' | ')} |`);
const total: Row = {
  file: 'All',
  runs: 0,
  eligible: 0,
  why: new Map(),
  ok: new Map(),
  fonts: new Set(),
  digits: 0,
  letters: 0,
};
for (const r of rows) {
  total.runs += r.runs;
  total.eligible += r.eligible;
  total.digits += r.digits;
  total.letters += r.letters;
  for (const [k, v] of r.why) total.why.set(k, (total.why.get(k) ?? 0) + v);
  for (const [k, v] of r.ok) total.ok.set(k, (total.ok.get(k) ?? 0) + v);
  const cells = r.error
    ? [r.file, 'error', r.error.slice(0, 60)]
    : [
        r.file,
        String(r.runs),
        pct(r.eligible, r.runs),
        ...Object.keys(EDITS).map((e) => pct(r.ok.get(e) ?? 0, r.runs)),
      ];
  console.info(`| ${cells.join(' | ')} |`);
}
console.info(
  `| **All** | ${total.runs} | ${pct(total.eligible, total.runs)} | ${Object.keys(EDITS)
    .map((e) => pct(total.ok.get(e) ?? 0, total.runs))
    .join(' | ')} |`,
);
console.info(
  `\nPer eligible line, on average: ${(total.digits / Math.max(1, total.eligible)).toFixed(1)} of 10 digits, ${(total.letters / Math.max(1, total.eligible)).toFixed(1)} of 26 lower-case letters.`,
);
console.info('Not eligible:', [...total.why].map(([k, v]) => `${k} ${v}`).join(', '));
if (listFonts) for (const r of rows) console.info(`\n${r.file}\n  ${[...r.fonts].join('\n  ')}`);
