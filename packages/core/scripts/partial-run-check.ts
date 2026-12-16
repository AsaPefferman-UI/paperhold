// D2 spike acceptance on real files: cutting one word out of a chain (partial-run.ts) changes
// nothing on the page outside that word. On each of the first MAX_PAGES pages of every PDF in a
// folder, up to WORDS_PER_PAGE seeded random words are cut, one per save, each from a different
// multi-word chain that can be cut exactly (same font, size and spacing throughout, level, and
// not the chain's last word, so glyphs after the cut must stay put). The page is rendered before
// and after with pdf.js: every changed pixel must lie inside the word's box plus a margin. A wrong
// advance would move the rest of the line and show as pixels outside. Prints counts only.
// Usage: node packages/core/scripts/partial-run-check.ts <folder>
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { PDFName } from 'pdf-lib';
import { getDocument } from 'pdfjs-dist/legacy/build/pdf.mjs';
import { apply } from '../src/content/interpreter.ts';
import { pageResources, readPageText } from '../src/content/page.ts';
import { loadPdf } from '../src/pdf.ts';
import { rng } from '../fuzz/mutate.ts';
import { pageTextMap } from './font-text.ts';
import { cutGlyphs, readChain, type Chain } from './partial-run.ts';

const dir = process.argv[2];
if (!dir) throw new Error('Usage: partial-run-check.ts <folder>');
const MAX_PAGES = 5;
const WORDS_PER_PAGE = 5;
const SCALE = 1;
/** Margin in pixels: antialiasing reaches a little past a glyph's box. */
const MARGIN = 3;
/** A TJ number at least this far back (thousandths of the font size) is a word gap. */
const WORD_GAP = 200;
const fonts = fileURLToPath(new URL('../node_modules/pdfjs-dist/standard_fonts/', import.meta.url));
const random = rng(20261215);

async function render(bytes: Uint8Array, pageNumber: number, box?: [number, number][]) {
  const task = getDocument({
    data: bytes.slice(),
    standardFontDataUrl: fonts.replaceAll('\\', '/'),
    verbosity: 0,
  });
  const doc = await task.promise;
  const page = await doc.getPage(pageNumber);
  const viewport = page.getViewport({ scale: SCALE });
  const { createCanvas } = await import('@napi-rs/canvas');
  const canvas = createCanvas(Math.ceil(viewport.width), Math.ceil(viewport.height));
  const context = canvas.getContext('2d');
  await page.render({
    canvas: canvas as unknown as HTMLCanvasElement,
    canvasContext: context as unknown as CanvasRenderingContext2D,
    viewport,
  }).promise;
  const image = context.getImageData(0, 0, canvas.width, canvas.height);
  const pixels = box?.map((p) => viewport.convertToViewportPoint(p[0], p[1]) as [number, number]);
  await task.destroy();
  return { image, pixels };
}

/** Words of a chain as glyph ranges, split at space glyphs and at TJ gaps; with x positions. */
function words(chain: Chain, size: number, scale: number) {
  const out: [number, number][] = [];
  const from: number[] = [];
  const to: number[] = [];
  let pos = 0;
  let g = 0;
  let start = -1;
  const close = () => {
    if (start >= 0) out.push([start, g]);
    start = -1;
  };
  for (const op of chain.ops) {
    for (const item of op.items) {
      if (typeof item === 'number') {
        if (item <= -WORD_GAP) close();
        pos += (-item / 1000) * size * scale;
        continue;
      }
      for (let k = 0; k < item.length; k++, g++) {
        const glyph = chain.glyphs[g]!;
        const ink = (glyph.width / 1000) * size * scale;
        const adv = (glyph.advance / 1000) * size * scale;
        from[g] = Math.min(pos, pos + ink, pos + adv);
        to[g] = Math.max(pos, pos + ink, pos + adv);
        pos += adv;
        if (/^\s*$/.test(glyph.text ?? '')) close();
        else if (start < 0) start = g;
      }
    }
  }
  close();
  return { words: out, from, to };
}

console.info(
  '| File | Pages | Words cut | Clean render diff | Skipped pages (no chain to cut) | Failed |',
);
console.info('| --- | --- | --- | --- | --- | --- |');
for (const name of readdirSync(dir)
  .filter((f) => f.toLowerCase().endsWith('.pdf'))
  .sort()) {
  const input = new Uint8Array(readFileSync(join(dir, name)));
  const row = { pages: 0, cut: 0, clean: 0, skipped: 0, failed: [] as string[] };
  try {
    const count = (await loadPdf(input)).getPageCount();
    for (let p = 0; p < Math.min(count, MAX_PAGES); p++) {
      row.pages++;
      const doc = await loadPdf(input);
      const page = doc.getPage(p);
      const text = readPageText(page);
      const res = pageResources(page);
      const textOf = pageTextMap(page);
      const pool = text.content
        ? text.interpretation.runs.filter(
            (r) =>
              r.refuse === null &&
              r.uniform &&
              r.spans.length === 0 &&
              Math.abs(r.matrix[1]) < 1e-9 &&
              Math.abs(r.matrix[2]) < 1e-9,
          )
        : [];
      let done = 0;
      while (done < WORDS_PER_PAGE && pool.length > 0) {
        const run = pool.splice(Math.floor(random() * pool.length), 1)[0]!;
        const chain = readChain(text.content!, run, res, textOf);
        if (chain.problem || chain.glyphs.some((g) => !g.exactWidth)) continue;
        const { words: list, from, to } = words(chain, run.fontSize, run.scale);
        if (list.length < 2) continue;
        // Never the last word: the point is that what follows the cut stays in place.
        const [a, b] = list[Math.floor(random() * (list.length - 1))]!;
        done++;
        try {
          const out = cutGlyphs(text.content!, chain, a, b);
          const fresh = await loadPdf(input);
          fresh
            .getPage(p)
            .node.set(
              PDFName.of('Contents'),
              fresh.context.register(fresh.context.flateStream(out)),
            );
          const bytes = await fresh.save();
          row.cut++;
          const lo = -0.35 * run.fontSize;
          const hi = 1.1 * run.fontSize;
          const x1 = from[a]!;
          const x2 = Math.max(...to.slice(a, b));
          const quad = [
            [x1, lo],
            [x2, lo],
            [x2, hi],
            [x1, hi],
          ].map(([x, y]) => apply(run.matrix, x!, y!));
          const before = await render(input, p + 1, quad);
          const after = await render(bytes, p + 1);
          const [A, B] = [before.image, after.image];
          if (A.width !== B.width || A.height !== B.height) throw new Error('page size changed');
          const xs = before.pixels!.map((q) => q[0]);
          const ys = before.pixels!.map((q) => q[1]);
          const [bx1, bx2] = [Math.min(...xs) - MARGIN, Math.max(...xs) + MARGIN];
          const [by1, by2] = [Math.min(...ys) - MARGIN, Math.max(...ys) + MARGIN];
          let outside = 0;
          let inside = 0;
          for (let y = 0; y < A.height; y++) {
            for (let x = 0; x < A.width; x++) {
              const i = (y * A.width + x) * 4;
              if (
                A.data[i] === B.data[i] &&
                A.data[i + 1] === B.data[i + 1] &&
                A.data[i + 2] === B.data[i + 2]
              ) {
                continue;
              }
              if (x < bx1 || x > bx2 || y < by1 || y > by2) outside++;
              else inside++;
            }
          }
          if (outside === 0) row.clean++;
          else row.failed.push(`p${p + 1}: ${outside} px outside (${inside} inside)`);
        } catch (err) {
          row.failed.push(`p${p + 1}: ${(err as Error).message.slice(0, 60)}`);
        }
      }
      if (done === 0) row.skipped++;
    }
  } catch (err) {
    row.failed.push(`file: ${(err as Error).message.slice(0, 60)}`);
  }
  console.info(
    `| ${name} | ${row.pages} | ${row.cut} | ${row.clean} | ${row.skipped} | ${row.failed.join('; ') || '-'} |`,
  );
}
