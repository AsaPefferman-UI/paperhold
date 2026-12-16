// Which old content streams verifyRemovals forbids after text is removed.
// Only the old streams that held something removed (a cut overlaps them in the joined content)
// count; a stream holding one of them inside it counts too.
import {
  PDFDocument,
  PDFName,
  PDFStream,
  StandardFonts,
  decodePDFRawStream,
  PDFRawStream,
} from 'pdf-lib';
import { describe, expect, it } from 'vitest';
import { runOp } from '../src/dispatch.ts';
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

/** A page drawn from `parts`, with a stamp whose appearance stream has the bytes `copy`. */
async function build(parts: string[], copy?: string, pages = 1) {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const ctx = doc.context;
  for (let n = 0; n < pages; n++) {
    const p = doc.addPage([612, 792]);
    const part = (ops: string) => ctx.register(ctx.stream(enc.encode(ops)));
    p.node.set(PDFName.of('Contents'), ctx.obj(parts.map(part)));
    p.node.set(PDFName.of('Resources'), ctx.obj({ Font: { F1: font.ref } }));
  }
  if (copy !== undefined) {
    const ap = ctx.register(
      ctx.stream(enc.encode(copy), {
        Type: 'XObject',
        Subtype: 'Form',
        BBox: [0, 0, 10, 10],
        Resources: { Font: { F1: font.ref } },
      }),
    );
    const annot = ctx.register(
      ctx.obj({ Type: 'Annot', Subtype: 'Stamp', Rect: [400, 400, 410, 410], AP: { N: ap } }),
    );
    doc.getPages()[0]!.node.set(PDFName.of('Annots'), ctx.obj([annot]));
  }
  return doc.save();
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
        kind: 'redact',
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

const KEEP = 'BT /F1 14 Tf 72 500 Td (Keep this) Tj ET';

describe('a stream a cut runs through: a copy of it is refused', () => {
  it('BLOCKER: a "q + comment" stream that sits inside a string of the joined content', async () => {
    // Joined, the page reads: BT ... ( \n q %SECRET 4711 \n ) Tj ET  -> the string is shown.
    // Alone, the middle stream reads as q and a comment, so it is exempt.
    const mid = 'q %SECRET 4711';
    const parts = ['BT /F1 14 Tf 72 700 Td (', mid, ') Tj ET', KEEP];
    const plain = await build(parts);
    expect((await pageTexts(plain))[0]).toContain('SECRET 4711'); // pdf.js shows it
    const withCopy = await build(parts, mid);
    // Control: the PR's own unpainted/painted redaction on the file without the copy.
    const ok = await redact(plain, /SECRET/);
    expect((await pageTexts(ok))[0]).not.toContain('SECRET');
    expect(await allStreamText(ok)).not.toContain('SECRET 4711');
    // With a byte copy of the middle stream in a stamp's appearance: the cut (the Tj, whose
    // string runs through it) overlaps it, so the copy is refused, as on main.
    await expect(redact(withCopy, /SECRET/)).rejects.toThrow(OLD);
  });

  it('same, unpainted (removeRuns path without box painting)', async () => {
    const mid = 'q %SECRET 4711';
    const withCopy = await build(['BT /F1 14 Tf 72 700 Td (', mid, ') Tj ET', KEEP], mid);
    await expect(redact(withCopy, /SECRET/, { unpainted: true })).rejects.toThrow(OLD);
  });

  it('same, through removeText', async () => {
    const mid = 'q %SECRET 4711';
    const bytes = await build(['BT /F1 14 Tf 72 700 Td (', mid, ') Tj ET', KEEP], mid);
    const info = await inspect(bytes);
    const run = info.runs.find((r) => r.box.y < 0.15 && Math.abs(r.size - 14) < 0.01)!;
    await expect(
      runOp(
        'edit',
        {
          file: { name: 'in.pdf', bytes: buf(bytes) },
          images: [],
          edits: [{ kind: 'removeText', page: 0, hash: info.hash, runs: [run.id] }],
        },
        noopCtx,
      ),
    ).rejects.toThrow(OLD);
  });
});

describe('a copy of an untouched first stream, kept in an appearance, saves', () => {
  // Each prefix is the page's first stream, with the secret in its own stream after it and
  // a Q at the end. The prefix's bytes are copied into an appearance.
  const page = (prefix: string) =>
    build([prefix, 'BT /F1 14 Tf 72 700 Td (SECRET 4711) Tj ET', KEEP, 'Q'], prefix);

  for (const [label, prefix] of [
    ['q + binary', 'q\x80\x81'],
    ['qQ no space', 'qQ'],
    ['q string Q', 'q (secret) Q'],
    ['q hex string', 'q <41>'],
    ['q inline image', 'q BI /W 1 /H 1 /CS /G /BPC 8 ID \x00 EI'],
    ['q BT (split)', 'q BT'],
    ['q stray )', 'q )'],
    ['q name', 'q /X'],
    ['q number', 'q 1'],
    ['q array', 'q [ ]'],
    ['very long q/Q run (10,002 ops)', 'q Q '.repeat(5_001)],
  ] as const) {
    it(`a copy of a stream holding nothing removed: ${label}`, async () => {
      // The prefix is not cut (the secret is in its own stream), so a copy of it holds nothing
      // that goes: it saves, and the secret is in no stream of the result.
      const out = await redact(await page(prefix), /SECRET/);
      expect((await pageTexts(out))[0]).not.toContain('SECRET');
      expect(await allStreamText(out)).not.toContain('SECRET 4711');
    });
  }

  for (const [label, prefix] of [
    ['q%comment, no newline', 'q%comment'],
    ['q CR Q', 'q\rQ'],
    ['q FF Q', 'q\fQ'],
    ['q NUL Q', 'q\0Q'],
    ['q TAB Q', 'q\tQ'],
    ['empty-ish whitespace', ' \n '],
  ] as const) {
    it(`saves, a copy of an untouched stream: ${label}`, async () => {
      const out = await redact(await page(prefix), /SECRET/);
      expect((await pageTexts(out))[0]).not.toContain('SECRET');
      expect(await allStreamText(out)).not.toContain('SECRET 4711');
    });
  }
});

describe('the joined content, and copies of some of its streams', () => {
  it('a byte copy of the joined old content stays forbidden', async () => {
    const parts = ['q', 'BT /F1 14 Tf 72 700 Td (SECRET 4711) Tj ET', KEEP, 'Q'];
    await expect(redact(await build(parts, parts.join('\n')), /SECRET/)).rejects.toThrow(OLD);
  });
  it('FIXED (pre-existing on main): a copy of only some of the joined streams', async () => {
    const parts = ['q', 'BT /F1 14 Tf 72 700 Td (SECRET 4711) Tj ET', KEEP, 'Q'];
    const copy = parts.slice(0, 2).join('\n');
    await expect(redact(await build(parts, copy), /SECRET/)).rejects.toThrow(OLD);
  });
});

describe('watermarked pages do not falsely refuse', () => {
  const base = () => build(['BT /F1 14 Tf 72 700 Td (SECRET 4711) Tj ET', KEEP]);
  it('one page, painted and unpainted', async () => {
    const w = await watermark(await base());
    for (const unpainted of [false, true]) {
      const out = await redact(w, /SECRET/, { unpainted });
      const [t] = await pageTexts(out);
      expect(t).not.toContain('SECRET');
      expect(t).toContain('Keep this');
      expect(t).toContain('CONFIDENTIAL');
      expect(await allStreamText(out)).not.toContain('SECRET 4711');
    }
  });
  it('watermarked twice', async () => {
    const w = await watermark(await watermark(await base()));
    const out = await redact(w, /SECRET/);
    expect((await pageTexts(out))[0]).not.toContain('SECRET');
  });
  it('redacted twice in a row (second pass on painted output)', async () => {
    const w = await watermark(
      await build([
        'BT /F1 14 Tf 72 700 Td (SECRET 4711) Tj ET',
        'BT /F1 14 Tf 72 600 Td (OTHER 42) Tj ET',
        KEEP,
      ]),
    );
    const once = await redact(w, /SECRET/);
    const twice = await redact(once, /OTHER/);
    const [t] = await pageTexts(twice);
    expect(t).not.toContain('OTHER');
    expect(t).toContain('Keep this');
  });
  it('three pages, last page redacted', async () => {
    const doc = await PDFDocument.load(await base());
    const [p] = await doc.copyPages(doc, [0]);
    doc.addPage(p);
    const w = await watermark(await doc.save());
    const out = await redact(w, /SECRET/, { page: 1 });
    const t = await pageTexts(out);
    expect(t[1]).not.toContain('SECRET');
    expect(t[0]).toContain('SECRET');
  });
});
