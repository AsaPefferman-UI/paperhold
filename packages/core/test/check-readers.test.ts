// checkReaders gives the verdict edit reaches before a removal (docs/plans/single-page-workspace.md,
// R2): the workspace decides from it whether a session may remove anything, so it must never call
// a file removable that edit would refuse at those checks.
import { readdirSync, readFileSync } from 'node:fs';
import { PDFDocument, PDFName, PDFRef, StandardFonts } from 'pdf-lib';
import { describe, expect, it } from 'vitest';
import type { CheckReadersResult } from '../src/ops/check-readers.ts';
import type { EditItem } from '../src/ops/edit.ts';
import type { InspectTextResult } from '../src/ops/inspect-text.ts';
import { READ_TWO_WAYS } from '../src/proof.ts';
import { noopCtx } from './helpers.ts';
import { runOp } from './run-op.ts';

const enc = new TextEncoder();
const lat = (s: string) => Uint8Array.from(s, (c) => c.charCodeAt(0) & 255);
const str = (b: Uint8Array) => new TextDecoder('latin1').decode(b);
const buf = (b: Uint8Array) => b.slice().buffer as ArrayBuffer;
const SECRET = 'BT /F1 14 Tf 72 700 Td (SECRET 4711) Tj ET';
/** The refusals of edit's own checks before a removal (ops/edit.ts). */
const GATE = /more than one way|two versions of some of its parts/;

async function check(bytes: Uint8Array): Promise<CheckReadersResult> {
  const out = await runOp('checkReaders', { file: { name: 'in.pdf', bytes: buf(bytes) } }, noopCtx);
  expect(out.files).toEqual([]);
  return out.data as CheckReadersResult;
}

type Shape =
  'plain' | 'wrongContents' | 'wrongKids' | 'missing' | 'twoVersions' | 'versionsOnly' | 'update';

/** One page drawing SECRET; `shape` damages it the way edit's checks look for. */
async function build(shape: Shape, objectStreams = false): Promise<Uint8Array> {
  const doc = await PDFDocument.create();
  const ctx = doc.context;
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const page = doc.addPage([612, 792]);
  const content = ctx.register(ctx.stream(enc.encode(SECRET)));
  // An object nothing refers to: a second definition of it is seen only by versionsDisagree.
  const spare = ctx.register(ctx.stream(enc.encode('% spare')));
  page.node.set(
    PDFName.of('Contents'),
    shape === 'wrongContents' ? PDFRef.of(content.objectNumber, 3) : content,
  );
  page.node.set(PDFName.of('Resources'), ctx.obj({ Font: { F1: font.ref } }));
  if (shape === 'missing') page.node.set(PDFName.of('Thumb'), PDFRef.of(9999, 0));
  if (shape === 'wrongKids') {
    const second = doc.addPage([612, 792]);
    second.node.set(PDFName.of('Contents'), ctx.register(ctx.stream(enc.encode(SECRET))));
    second.node.set(PDFName.of('Resources'), ctx.obj({ Font: { F1: font.ref } }));
    const pages = ctx.lookup(doc.catalog.get(PDFName.of('Pages'))) as never as {
      get(n: PDFName): { set(i: number, v: PDFRef): void };
    };
    pages.get(PDFName.of('Kids')).set(0, PDFRef.of(page.ref.objectNumber, 3));
    doc.catalog.set(PDFName.of('OpenAction'), ctx.obj([page.ref, PDFName.of('Fit')]));
  }
  const bytes = await doc.save({ useObjectStreams: objectStreams });
  if (shape === 'versionsOnly') {
    const body = '% spare, again';
    const def = `\n${spare.objectNumber} 0 obj\n<< /Length ${body.length} >>\nstream\n${body}\nendstream\nendobj\n`;
    return new Uint8Array([...bytes, ...lat(def)]);
  }
  if (shape !== 'twoVersions' && shape !== 'update') return bytes;
  // A second definition of the content object after the end of the file: listed in a new
  // table section (a real incremental update), or not (two versions readers may not agree on).
  const num = content.objectNumber;
  const body = 'BT /F1 14 Tf 72 700 Td (NEWER) Tj ET';
  const def = `\n${num} 0 obj\n<< /Length ${body.length} >>\nstream\n${body}\nendstream\nendobj\n`;
  if (shape === 'twoVersions') return new Uint8Array([...bytes, ...lat(def)]);
  const text = str(bytes);
  const prev = Number([...text.matchAll(/startxref\s+(\d+)/g)].at(-1)![1]);
  const root = /\/Root\s+(\d+ \d+ R)/.exec(text)![1];
  const size = Number(/\/Size\s+(\d+)/.exec(text)![1]);
  const at = bytes.length + 1;
  const xref = bytes.length + def.length;
  const tail =
    `${def}xref\n${num} 1\n${String(at).padStart(10, '0')} 00000 n \n` +
    `trailer\n<< /Size ${size} /Root ${root} /Prev ${prev} >>\nstartxref\n${xref}\n%%EOF\n`;
  return new Uint8Array([...bytes, ...lat(tail)]);
}

/**
 * A redaction over the first removable run of the first page that has one, or null when the
 * file has none (edit's checks before a removal are then not reached by this test).
 */
async function removal(bytes: Uint8Array): Promise<EditItem | null> {
  let pages: InspectTextResult['pages'];
  try {
    const out = await runOp(
      'inspectText',
      { file: { name: 'in.pdf', bytes: buf(bytes) } },
      noopCtx,
    );
    pages = (out.data as InspectTextResult).pages;
  } catch {
    return null;
  }
  for (const page of pages) {
    const run = page.runs.find((r) => r.editable === true);
    if (run) return { kind: 'removeText', page: page.index, hash: page.hash, runs: [run.id] };
  }
  // No run to remove: a box anywhere on the first page still reaches the checks.
  const first = pages[0];
  if (!first) return null;
  return {
    kind: 'redact',
    page: first.index,
    hash: first.hash,
    x: 0,
    y: 0,
    width: 0.1,
    height: 0.1,
  };
}

/** How edit answers a removal: done, refused by its checks before a removal, or refused otherwise. */
async function editOutcome(bytes: Uint8Array, item: EditItem): Promise<'done' | 'gate' | 'other'> {
  try {
    await runOp(
      'edit',
      { file: { name: 'in.pdf', bytes: buf(bytes) }, images: [], edits: [item], unpainted: false },
      noopCtx,
    );
    return 'done';
  } catch (err) {
    return GATE.test((err as Error).message) ? 'gate' : 'other';
  }
}

describe('checkReaders', () => {
  it('calls an ordinary file removable and changes nothing', async () => {
    const bytes = await build('plain');
    const before = bytes.slice();
    expect(await check(bytes)).toEqual({
      removable: true,
      faults: [],
      refs: { wrongGeneration: 0, missing: 0, tooLarge: false },
      readers: null,
    });
    expect(bytes).toEqual(before);
  });

  it('calls a real incremental update removable', async () => {
    expect((await check(await build('update'))).faults).toEqual([]);
  });

  for (const objectStreams of [false, true]) {
    it(`names a wrong generation the pages reach (object streams: ${objectStreams})`, async () => {
      for (const shape of ['wrongContents', 'wrongKids'] as const) {
        const result = await check(await build(shape, objectStreams));
        expect(result.removable).toBe(false);
        expect(result.faults).toContain('refs');
        expect(result.refs.wrongGeneration).toBeGreaterThan(0);
      }
    });
  }

  it('names a reference to an object the file doesn’t have', async () => {
    const result = await check(await build('missing'));
    expect(result.faults).toContain('refs');
    expect(result.refs.missing).toBe(1);
  });

  it('names two versions of one object', async () => {
    const result = await check(await build('twoVersions'));
    expect(result.removable).toBe(false);
    expect(result.faults).toContain('versions');
  });

  it('names two versions of an object only versionsDisagree sees, and edit refuses it there', async () => {
    // The other shapes also fail an earlier check, so edit's own versions check would never be
    // what refuses them.
    const bytes = await build('versionsOnly');
    const result = await check(bytes);
    expect(result.faults).toEqual(['versions']);
    const item = await removal(bytes);
    expect(item).not.toBeNull();
    await expect(
      runOp(
        'edit',
        {
          file: { name: 'in.pdf', bytes: buf(bytes) },
          images: [],
          edits: [item!],
          unpainted: false,
        },
        noopCtx,
      ),
    ).rejects.toThrow(/two versions of some of its parts/);
  });

  it('refuses what loadPdf refuses, with the same typed error', async () => {
    await expect(check(enc.encode('not a pdf'))).rejects.toMatchObject({ code: 'damaged' });
  });

  it('uses edit’s own message for the refusal it shares', () => {
    expect(READ_TWO_WAYS).toMatch(GATE);
  });
});

describe('checkReaders and edit agree', () => {
  const synthetic: [string, () => Promise<Uint8Array>][] = [
    ...(
      ['plain', 'update', 'wrongContents', 'wrongKids', 'missing', 'twoVersions'] as const
    ).flatMap((shape) =>
      [false, true].map(
        (os) =>
          [`${shape} (object streams: ${os})`, () => build(shape, os)] as [
            string,
            () => Promise<Uint8Array>,
          ],
      ),
    ),
  ];

  for (const [name, make] of synthetic) {
    it(`${name}: refused by checkReaders exactly when edit’s checks refuse`, async () => {
      const bytes = await make();
      const item = await removal(bytes);
      expect(item).not.toBeNull();
      const verdict = await check(bytes);
      const outcome = await editOutcome(bytes, item!);
      expect(outcome).toBe(verdict.removable ? 'done' : 'gate');
    });
  }

  const dirs = ['corpus', 'real', 'regressions'];
  for (const dir of dirs) {
    const url = new URL(`../fixtures/${dir}/`, import.meta.url);
    for (const file of readdirSync(url).filter((f) => f.endsWith('.pdf'))) {
      it(`fixtures/${dir}/${file}: never removable when edit’s checks refuse`, async () => {
        const bytes = new Uint8Array(readFileSync(new URL(file, url)));
        let verdict: CheckReadersResult | null;
        try {
          verdict = await check(bytes);
        } catch {
          verdict = null; // not a PDF pdf-lib opens: edit can't open it either
        }
        const item = await removal(bytes);
        if (item === null) return;
        const outcome = await editOutcome(bytes, item);
        if (outcome === 'gate') expect(verdict?.removable).toBe(false);
        if (verdict === null || !verdict.removable) expect(outcome).not.toBe('done');
      }, 60_000);
    }
  }
});
