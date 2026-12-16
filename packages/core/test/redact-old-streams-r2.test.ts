// Round 2 of the review of PR #67 (d554219), with its false refusals fixed: attacks on "only cut-overlapped old streams are forbidden".
// Only the old streams that held something removed (a cut overlaps them in the joined content)
// count; a stream holding one of them inside it counts too.
import {
  PDFArray,
  PDFDict,
  PDFRef,
  PDFDocument,
  PDFName,
  PDFStream,
  StandardFonts,
  decodePDFRawStream,
  PDFRawStream,
} from 'pdf-lib';
import { describe, expect, it } from 'vitest';
import { runOp } from './run-op.ts';
import { READ_TWO_WAYS } from '../src/proof.ts';
import type { InspectTextResult } from '../src/ops/inspect-text.ts';
import { noopCtx, pageTexts } from './helpers.ts';

const enc = new TextEncoder();
const buf = (b: Uint8Array) => b.slice().buffer as ArrayBuffer;
const OLD = /an old copy of the page is still in the file/;

/** Every stream in the file, decoded where pdf-lib can, as latin1. */
async function allStreamText(bytes: Uint8Array): Promise<string> {
  const doc = await PDFDocument.load(bytes);
  let s = '';
  for (const [, obj] of doc.context.enumerateIndirectObjects()) {
    if (!(obj instanceof PDFStream)) continue;
    try {
      const raw =
        obj instanceof PDFRawStream ? decodePDFRawStream(obj).decode() : obj.getContents();
      s += new TextDecoder('latin1').decode(raw) + '\n';
    } catch {
      /* skip */
    }
  }
  return s + new TextDecoder('latin1').decode(bytes);
}

async function inspect(bytes: Uint8Array, page = 0) {
  const file = { name: 'in.pdf', bytes: buf(bytes) };
  return ((await runOp('inspectText', { file }, noopCtx)).data as InspectTextResult).pages[page]!;
}

/** Redact (painted unless `unpainted`) every run whose text matches `re`. */
async function redact(
  bytes: Uint8Array,
  re: RegExp,
  opts: { unpainted?: boolean; page?: number } = {},
) {
  const page = opts.page ?? 0;
  const info = await inspect(bytes, page);
  // SECRET is drawn at 700 pt, OTHER at 600 pt, Keep at 500 pt (all 14 pt).
  const band = re.source.includes('OTHER') ? [0.2, 0.3] : [0, 0.15];
  const runs = info.runs.filter(
    (r) => Math.abs(r.size - 14) < 0.01 && r.box.y >= band[0]! && r.box.y < band[1]!,
  );
  expect(
    runs.length,
    `runs for ${re}: ${JSON.stringify(info.runs.map((r) => [r.box, r.editable]))}`,
  ).toBeGreaterThan(0);
  const out = await runOp(
    'edit',
    {
      file: { name: 'in.pdf', bytes: buf(bytes) },
      images: [],
      ...(opts.unpainted ? { unpainted: true } : {}),
      edits: runs.map((run) => ({
        kind: 'redact' as const,
        page,
        hash: info.hash,
        x: run.box.x - 0.002,
        y: run.box.y - 0.002,
        width: run.box.width + 0.004,
        height: run.box.height + 0.004,
      })),
    },
    noopCtx,
  );
  return out.files[0]!.bytes;
}

async function watermark(bytes: Uint8Array) {
  const out = await runOp(
    'watermark',
    {
      file: { name: 'in.pdf', bytes: buf(bytes) },
      text: 'CONFIDENTIAL',
      fontSize: 48,
      opacity: 0.3,
      angle: 45,
      color: 'gray',
    },
    noopCtx,
  );
  return out.files[0]!.bytes;
}

/** removeText of the runs `pick` chooses (no box, no painting). */
async function removeText(
  bytes: Uint8Array,
  pick: (runs: InspectTextResult['pages'][number]['runs']) => number[],
  page = 0,
) {
  const info = await inspect(bytes, page);
  const ids = pick(info.runs);
  expect(ids.length).toBeGreaterThan(0);
  const out = await runOp(
    'edit',
    {
      file: { name: 'in.pdf', bytes: buf(bytes) },
      images: [],
      edits: [{ kind: 'removeText', page, hash: info.hash, runs: ids }],
    },
    noopCtx,
  );
  return out.files[0]!.bytes;
}

/** Like build, but `extra` may add objects to the document before saving. */
async function buildWith(
  pages: string[][],
  extra?: (doc: PDFDocument, font: PDFRef) => void,
): Promise<Uint8Array> {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const ctx = doc.context;
  for (const parts of pages) {
    const p = doc.addPage([612, 792]);
    p.node.set(
      PDFName.of('Contents'),
      ctx.obj(parts.map((ops) => ctx.register(ctx.flateStream(enc.encode(ops))))),
    );
    p.node.set(PDFName.of('Resources'), ctx.obj({ Font: { F1: font.ref } }));
  }
  extra?.(doc, font.ref);
  return doc.save();
}

function stamp(doc: PDFDocument, font: PDFRef, content: Uint8Array | string, flate = true) {
  const ctx = doc.context;
  const bytes = typeof content === 'string' ? enc.encode(content) : content;
  const dict = {
    Type: 'XObject',
    Subtype: 'Form',
    BBox: [0, 0, 612, 792],
    Resources: { Font: { F1: font } },
  };
  const ap = ctx.register(flate ? ctx.flateStream(bytes, dict) : ctx.stream(bytes, dict));
  const annot = ctx.register(
    ctx.obj({ Type: 'Annot', Subtype: 'Stamp', Rect: [400, 400, 410, 410], AP: { N: ap } }),
  );
  const page = doc.getPages()[0]!;
  page.node.set(PDFName.of('Annots'), ctx.obj([annot]));
}

const KEEP = 'BT /F1 14 Tf 72 500 Td (Keep this) Tj ET';
const SECRET_LINE = 'BT /F1 14 Tf 72 700 Td (SECRET 4711) Tj ET';
const secretRun = (runs: { id: number; box: { y: number }; size: number }[]) =>
  runs.filter((r) => r.box.y < 0.15 && Math.abs(r.size - 14) < 0.01).map((r) => r.id);

describe('r2: placement of streams in the joined content', () => {
  it('a dangling ref and empty streams before the cut stream: a copy of it is refused', async () => {
    const bytes = await buildWith([['q', '', SECRET_LINE, KEEP, 'Q']], (doc, font) => {
      const page = doc.getPages()[0]!;
      const arr = doc.context.lookup(page.node.get(PDFName.of('Contents'))) as PDFArray;
      arr.insert(0, PDFRef.of(9999, 0)); // dangling: skipped by us and by pdf.js
      stamp(doc, font, SECRET_LINE);
    });
    expect((await pageTexts(bytes))[0]).toContain('SECRET 4711');
    // Since 1.6.1 the first gate refuses any removal from a file with a dangling reference
    // (`checkRefs`), before the old-stream check runs.
    await expect(redact(bytes, /SECRET/)).rejects.toThrow(READ_TWO_WAYS);
  });

  it('a copy with the cut stream plus more around it (8+ bytes) is refused', async () => {
    const bytes = await buildWith([['q', SECRET_LINE, KEEP, 'Q']], (doc, font) =>
      stamp(doc, font, `q 1 0 0 1 0 -400 cm\n${SECRET_LINE}\nQ`),
    );
    await expect(redact(bytes, /SECRET/)).rejects.toThrow(OLD);
  });

  it('a copy of an untouched stream of the page saves, and holds nothing removed', async () => {
    const bytes = await buildWith([['q', SECRET_LINE, KEEP, 'Q']], (doc, font) =>
      stamp(doc, font, KEEP),
    );
    const out = await redact(bytes, /SECRET/);
    expect(await allStreamText(out)).not.toContain('SECRET 4711');
  });

  it('a string split across streams: every stream the cut runs through is forbidden', async () => {
    const parts = ['BT /F1 14 Tf 72 700 Td (SECRET', ' 4711) Tj ET', KEEP];
    for (const copy of parts.slice(0, 2)) {
      const bytes = await buildWith([parts], (doc, font) => stamp(doc, font, copy));
      await expect(redact(bytes, /SECRET/), copy).rejects.toThrow(OLD);
    }
    // The untouched third stream may be copied.
    const ok = await buildWith([parts], (doc, font) => stamp(doc, font, parts[2]!));
    expect(await allStreamText(await redact(ok, /SECRET/))).not.toContain('SECRET 4711');
  });
});

describe('r2: limits of the substring search (all accepted on main too)', () => {
  it('NIT: a secret split over cut streams under 8 bytes, copied inside a larger stream, saves', async () => {
    // Cut streams: "(SECRE", "T 47", "11) Tj": each under 8 bytes, so only whole copies count.
    const parts = ['BT /F1 14 Tf 72 700 Td', '(SECRE', 'T 47', '11) Tj', 'ET', KEEP];
    const copy = 'BT /F1 14 Tf 72 300 Td\n(SECRE\nT 47\n11) Tj\nET';
    const bytes = await buildWith([parts], (doc, font) => stamp(doc, font, copy));
    expect((await pageTexts(bytes))[0]).toContain('SECRE');
    const out = await redact(bytes, /SECRET/);
    expect((await pageTexts(out))[0]).not.toContain('SECRE');
    expect(await allStreamText(out)).toContain('(SECRE\nT 47\n11) Tj');
  });

  it('NIT: a copy padded past the search budget (1 MB) saves', async () => {
    const pad = new Uint8Array(9 * 1024 * 1024).fill(0x20);
    const body = enc.encode(`${SECRET_LINE}\n`);
    const copy = new Uint8Array(body.length + pad.length);
    copy.set(body);
    copy.set(pad, body.length);
    const bytes = await buildWith([['q', SECRET_LINE, KEEP, 'Q']], (doc, font) =>
      stamp(doc, font, copy),
    );
    expect(bytes.length).toBeLessThan(200_000); // the padding compresses away
    const out = await redact(bytes, /SECRET/);
    expect(await allStreamText(out)).toContain('SECRET 4711');
  });

  it('NIT: an unedited page whose own stream holds the cut stream inside it is not searched', async () => {
    const bytes = await buildWith([
      ['q', SECRET_LINE, KEEP, 'Q'],
      [`q\n${SECRET_LINE}\nBT /F1 14 Tf 72 400 Td (page two) Tj ET\nQ`],
    ]);
    const out = await redact(bytes, /SECRET/);
    const t = await pageTexts(out);
    expect(t[0]).not.toContain('SECRET');
    expect(t[1]).toContain('SECRET 4711'); // page 2's own text, visible
  });
});

describe('r2: false refusals', () => {
  it('two identical streams in /Contents, removing the text of only the first', async () => {
    // [A, A] with A drawing the line at the same place: remove only the first run.
    const A = 'BT /F1 14 Tf 72 700 Td (SECRET 4711) Tj ET';
    const bytes = await buildWith([[A, A, KEEP]]);
    const res = await removeText(bytes, (runs) => secretRun(runs).slice(0, 1)).catch(
      (e: Error) => e,
    );
    // Saved: the second A stays on the page untouched, so its bytes are visible on purpose and
    // A is not forbidden; the page still shows the line, drawn by the second A.
    expect(res instanceof Error ? String(res) : 'saved').toBe('saved');
    expect((await pageTexts(res as Uint8Array))[0]).toContain('SECRET 4711');
  });

  it('the same A as two separate objects, one shown at a different place', async () => {
    const A = 'BT /F1 14 Tf 72 700 Td (SECRET 4711) Tj ET';
    const bytes = await buildWith([[A, 'q 1 0 0 1 0 -300 cm', A, 'Q', KEEP]]);
    const res = await removeText(bytes, (runs) => secretRun(runs)).catch((e: Error) => e);
    expect(res instanceof Error ? String(res) : 'saved').toBe('saved');
  });

  it('watermarked multi-stream page (6 streams), cut in the middle', async () => {
    const bytes = await watermark(
      await buildWith([
        [
          'q',
          'BT /F1 14 Tf 72 650 Td (head) Tj ET',
          SECRET_LINE,
          'BT /F1 14 Tf 72 600 Td (OTHER 42) Tj ET',
          KEEP,
          'Q',
        ],
      ]),
    );
    for (const unpainted of [false, true]) {
      const out = await redact(bytes, /SECRET/, { unpainted });
      const [t] = await pageTexts(out);
      expect(t).not.toContain('SECRET');
      expect(t).toContain('OTHER 42');
      expect(t).toContain('CONFIDENTIAL');
      const twice = await redact(out, /OTHER/);
      expect((await pageTexts(twice))[0]).not.toContain('OTHER');
    }
  });

  it('watermarked one page and many pages, every page redacted in turn', async () => {
    const bytes = await watermark(
      await buildWith([
        [SECRET_LINE, KEEP],
        [SECRET_LINE, KEEP],
        [SECRET_LINE, KEEP],
      ]),
    );
    let cur = bytes;
    for (const page of [2, 0, 1]) cur = await redact(cur, /SECRET/, { page });
    const t = await pageTexts(cur);
    for (const p of t) {
      expect(p).not.toContain('SECRET');
      expect(p).toContain('CONFIDENTIAL');
    }
  });

  it('time: a file with 20 Flate images of 4 MB each', async () => {
    const bytes = await buildWith([['q', SECRET_LINE, KEEP, 'Q']], (doc) => {
      const ctx = doc.context;
      const img = new Uint8Array(4 * 1024 * 1024);
      for (let i = 0; i < img.length; i++) img[i] = (i * 2654435761) >>> 24;
      const refs: Record<string, PDFRef> = {};
      for (let k = 0; k < 20; k++) {
        refs[`Im${k}`] = ctx.register(
          ctx.flateStream(img, {
            Type: 'XObject',
            Subtype: 'Image',
            Width: 1024,
            Height: 1024,
            ColorSpace: 'DeviceRGB',
            BitsPerComponent: 8,
          }),
        );
      }
      const page = doc.getPages()[0]!;
      page.node.set(
        PDFName.of('Resources'),
        ctx.obj({
          Font: (ctx.lookup(page.node.get(PDFName.of('Resources'))) as PDFDict).get(
            PDFName.of('Font'),
          )!,
          XObject: refs,
        }),
      );
    });
    const t0 = performance.now();
    await redact(bytes, /SECRET/);
    process.stderr.write(
      `TIMING redact with 20 x 4 MB images: ${Math.round(performance.now() - t0)} ms\n`,
    );
  }, 120_000);
});

describe('r2: false refusals across edited pages', () => {
  /** Redact runs on several pages in one edit. */
  async function redactMany(
    bytes: Uint8Array,
    picks: {
      page: number;
      pick: (
        r: InspectTextResult['pages'][number]['runs'],
      ) => InspectTextResult['pages'][number]['runs'];
    }[],
  ) {
    const file = { name: 'in.pdf', bytes: buf(bytes) };
    const info = ((await runOp('inspectText', { file }, noopCtx)).data as InspectTextResult).pages;
    const edits = picks.flatMap(({ page, pick }) =>
      pick(info[page]!.runs).map((run) => ({
        kind: 'redact' as const,
        page,
        hash: info[page]!.hash,
        x: run.box.x - 0.002,
        y: run.box.y - 0.002,
        width: run.box.width + 0.004,
        height: run.box.height + 0.004,
      })),
    );
    expect(edits.length).toBe(picks.length);
    return (await runOp('edit', { file, images: [], edits }, noopCtx)).files[0]!.bytes;
  }
  const HEADER = 'BT /F1 14 Tf 72 750 Td (ACME header line) Tj ET';
  const header = (r: InspectTextResult['pages'][number]['runs']) =>
    r.filter((x) => x.box.y < 0.07 && Math.abs(x.size - 14) < 0.01);
  const secret = (r: InspectTextResult['pages'][number]['runs']) =>
    r.filter((x) => x.box.y > 0.07 && x.box.y < 0.15 && Math.abs(x.size - 14) < 0.01);

  it('the same header bytes as a separate stream on each page; header on page 1, secret on page 2', async () => {
    const bytes = await buildWith([
      [HEADER, SECRET_LINE, KEEP],
      [HEADER, SECRET_LINE, KEEP],
    ]);
    const res = await redactMany(bytes, [
      { page: 0, pick: header },
      { page: 1, pick: secret },
    ]).catch((e: Error) => e);
    expect(res instanceof Error ? String(res) : 'saved').toBe('saved');
  });

  it('watermarked 2 pages: the watermark on page 1, the secret on page 2', async () => {
    const bytes = await watermark(
      await buildWith([
        [SECRET_LINE, KEEP],
        [SECRET_LINE, KEEP],
      ]),
    );
    const info = await inspect(bytes, 0);
    const wm = (r: InspectTextResult['pages'][number]['runs']) => r.filter((x) => x.size > 40);
    expect(wm(info.runs).length).toBe(1);
    const res = await redactMany(bytes, [
      { page: 0, pick: wm },
      { page: 1, pick: secret },
    ]).catch((e: Error) => e);
    expect(res instanceof Error ? String(res) : 'saved').toBe('saved');
  });
});
