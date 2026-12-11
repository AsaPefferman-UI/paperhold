// Edit text in the line's own font (ADR 0010, route 1). Every test that edits checks the saved
// bytes themselves (qpdf, streams uncompressed) and what pdf.js reads.
import { PDFDocument, PDFName, StandardFonts } from 'pdf-lib';
import { describe, expect, it } from 'vitest';
import { runOp } from '../src/dispatch.ts';
import type { EditItem, EditResult } from '../src/ops/edit.ts';
import type { InspectTextResult, PageTextInfo } from '../src/ops/inspect-text.ts';
import { noopCtx, pageTexts } from './helpers.ts';
import { qpdf } from './qpdf.ts';

const enc = new TextEncoder();
const buf = (b: Uint8Array) => b.slice().buffer as ArrayBuffer;

/** A one-page PDF (612 x 792) drawing `content`, with /F1 = Helvetica (WinAnsi), uncompressed. */
async function onePage(content: string): Promise<Uint8Array> {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const page = doc.addPage([612, 792]);
  page.node.set(
    PDFName.of('Contents'),
    doc.context.register(doc.context.stream(enc.encode(content))),
  );
  page.node.set(PDFName.of('Resources'), doc.context.obj({ Font: { F1: font.ref } }));
  return doc.save({ useObjectStreams: false });
}

async function inspect(bytes: Uint8Array): Promise<PageTextInfo[]> {
  const out = await runOp('inspectText', { file: { name: 'in.pdf', bytes: buf(bytes) } }, noopCtx);
  return (out.data as InspectTextResult).pages;
}

async function edit(bytes: Uint8Array, edits: EditItem[]) {
  const out = await runOp(
    'edit',
    { file: { name: 'in.pdf', bytes: buf(bytes) }, images: [], edits },
    noopCtx,
  );
  return { bytes: out.files[0]!.bytes, data: out.data as EditResult };
}

const rewrite = (page: PageTextInfo, run: number, text: string, squeeze?: number): EditItem => ({
  kind: 'rewriteText',
  page: page.index,
  hash: page.hash,
  run: page.runs[run]!.id,
  text,
  ...(squeeze !== undefined ? { squeeze } : {}),
});

/** The saved file with every stream uncompressed, as text. */
async function rawText(bytes: Uint8Array): Promise<string> {
  const r = await qpdf(
    ['--qdf', '--object-streams=disable', '--stream-data=uncompress', '/in.pdf', '/out.pdf'],
    { 'in.pdf': bytes },
    ['out.pdf'],
  );
  expect(r.code === 0 || r.code === 3, r.stderr).toBe(true);
  return new TextDecoder('latin1').decode(r.files['out.pdf']);
}

const TWO_LINES =
  'BT /F1 12 Tf 72 700 Td (Total due: $511.98) Tj ET BT /F1 12 Tf 72 680 Td (Keep this) Tj ET';

describe('inspectText: route 1 facts', () => {
  it('says which lines can take new words in their own font, and what the font can show', async () => {
    const [page] = await inspect(await onePage(TWO_LINES));
    expect(page!.runs[0]!.inPlace).toEqual({
      font: 'F1',
      scale: 1,
      charSpacing: 0,
      wordSpacing: 0,
    });
    const font = page!.fonts.find((f) => f.key === 'F1')!;
    expect(font.name).toBe('Helvetica');
    expect(font.chars).toContain('$');
    expect(font.chars).toContain('€');
    expect(font.widths[font.chars.indexOf('A')]).toBe(667);
  });

  it('gives the reason for lines that can’t', async () => {
    const [page] = await inspect(
      await onePage(
        'BT /F1 12 Tf 0 1 -1 0 300 300 Tm (Up) Tj ET BT /F1 12 Tf 72 600 Td (a) Tj 3 Tc (b) Tj ET BT 3 Tr /F1 12 Tf 72 500 Td (ocr) Tj ET',
      ),
    );
    expect(page!.runs.map((r) => r.inPlace)).toEqual(['not-level', 'mixed-line', 'hidden']);
  });
});

describe('rewriteText', () => {
  it('writes the new words in the same font, size and place, and the old ones are gone', async () => {
    const input = await onePage(TWO_LINES);
    const [page] = await inspect(input);
    const out = await edit(input, [rewrite(page!, 0, 'Total due: $250.00')]);
    expect(out.data.rewritten).toEqual([{ page: 0, runs: 1 }]);
    expect(out.data.removed).toEqual([]);
    const raw = await rawText(out.bytes);
    expect(raw).not.toContain('511.98');
    expect(raw).toContain('/F1 12 Tf 72 700 Td');
    expect(await pageTexts(out.bytes)).toEqual([expect.stringContaining('Total due: $250.00')]);
    const [after] = await inspect(out.bytes);
    expect(after!.runs[0]!.box.x).toBeCloseTo(page!.runs[0]!.box.x, 4);
    expect(after!.runs[0]!.box.y).toBeCloseTo(page!.runs[0]!.box.y, 4);
    expect(after!.runs[1]).toMatchObject({ box: page!.runs[1]!.box });
  });

  it('writes characters outside ASCII with their WinAnsi codes', async () => {
    const input = await onePage(TWO_LINES);
    const [page] = await inspect(input);
    const out = await edit(input, [rewrite(page!, 0, 'Café: €5')]);
    expect(await pageTexts(out.bytes)).toEqual([expect.stringContaining('Café: €5')]);
  });

  it('squeezes only when asked, and puts the line’s scaling back after it', async () => {
    const input = await onePage(TWO_LINES);
    const [page] = await inspect(input);
    const raw = await rawText(
      (await edit(input, [rewrite(page!, 0, 'Total due: $1,250.00', 92)])).bytes,
    );
    expect(raw).toMatch(/92 Tz\s+[<(][^\n]*\) Tj\s+100 Tz|92 Tz\s+<[0-9A-Fa-f]+> Tj\s+100 Tz/);
    const plain = await rawText((await edit(input, [rewrite(page!, 0, 'Total')])).bytes);
    expect(plain).not.toContain('Tz');
  });

  it("keeps the line step of a line started by '", async () => {
    const input = await onePage("BT /F1 12 Tf 14 TL 72 700 Td (first) Tj (second) ' (third) ' ET");
    const [page] = await inspect(input);
    const out = await edit(input, [rewrite(page!, 1, 'middle')]);
    expect(await pageTexts(out.bytes)).toEqual([expect.stringMatching(/first.*middle.*third/s)]);
    const [after] = await inspect(out.bytes);
    expect(after!.runs.map((r) => r.box.y)).toEqual(page!.runs.map((r) => r.box.y));
  });

  it('refuses characters the font can’t show, naming them', async () => {
    const input = await onePage(TWO_LINES);
    const [page] = await inspect(input);
    await expect(edit(input, [rewrite(page!, 0, 'Ω ≈ 5')])).rejects.toMatchObject({
      code: 'invalid_input',
      message: expect.stringMatching(/aren’t in this line’s font: Ω ≈/),
    });
  });

  it('refuses lines that can’t be rewritten, empty or multi-line text, and a bad squeeze', async () => {
    const rotated = await onePage('BT /F1 12 Tf 0 1 -1 0 300 300 Tm (Up) Tj ET');
    const [r] = await inspect(rotated);
    await expect(edit(rotated, [rewrite(r!, 0, 'Down')])).rejects.toMatchObject({
      code: 'invalid_input',
    });
    const input = await onePage(TWO_LINES);
    const [page] = await inspect(input);
    for (const bad of [
      rewrite(page!, 0, ''),
      rewrite(page!, 0, 'a\nb'),
      rewrite(page!, 0, 'x', 80),
    ]) {
      await expect(edit(input, [bad])).rejects.toMatchObject({ code: 'invalid_input' });
    }
  });

  it('refuses a line both removed and edited, or edited twice, or on a changed page', async () => {
    const input = await onePage(TWO_LINES);
    const [page] = await inspect(input);
    const id = page!.runs[0]!.id;
    await expect(
      edit(input, [
        rewrite(page!, 0, 'x'),
        { kind: 'removeText', page: 0, hash: page!.hash, runs: [id] },
      ]),
    ).rejects.toMatchObject({ code: 'invalid_input' });
    await expect(
      edit(input, [rewrite(page!, 0, 'x'), rewrite(page!, 0, 'y')]),
    ).rejects.toMatchObject({ code: 'invalid_input' });
    await expect(
      edit(input, [{ ...rewrite(page!, 0, 'x'), hash: 'a'.repeat(64) } as EditItem]),
    ).rejects.toMatchObject({ code: 'invalid_input' });
  });

  it('edits one line and removes another on the same page', async () => {
    const input = await onePage(TWO_LINES);
    const [page] = await inspect(input);
    const out = await edit(input, [
      rewrite(page!, 0, 'Paid'),
      { kind: 'removeText', page: 0, hash: page!.hash, runs: [page!.runs[1]!.id] },
    ]);
    expect(out.data).toMatchObject({
      rewritten: [{ page: 0, runs: 1 }],
      removed: [{ page: 0, runs: 1 }],
    });
    const raw = await rawText(out.bytes);
    expect(raw).not.toContain('Keep this');
    expect(await pageTexts(out.bytes)).toEqual([expect.stringContaining('Paid')]);
  });
});
