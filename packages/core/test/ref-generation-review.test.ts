// Independent review of PR #61 (references with a wrong generation). Its BREAK tests are turned
// into refusals (see refusedOrGone), and its debug logging removed for lint. Files are built by hand,
// so the cross-reference data can say something pdf-lib's linear parse does not.
import { PDFDocument } from 'pdf-lib';
import { describe, expect, it } from 'vitest';
import { checkRefs } from '../src/content/refs.ts';
import { readersDisagree, versionsDisagree } from '../src/content/versions.ts';
import { runOp } from '../src/dispatch.ts';
import type { EditItem } from '../src/ops/edit.ts';
import type { InspectTextResult } from '../src/ops/inspect-text.ts';
import { noopCtx, openWithPdfjs, proofOf } from './helpers.ts';

const latin1 = new TextDecoder('latin1');
const buf = (b: Uint8Array) => b.slice().buffer as ArrayBuffer;

/** One object: `body` is the text after "N G obj" (without endobj). */
interface Obj {
  num: number;
  gen: number;
  body: string;
  /** Put it in the object stream instead of the body (gen must be 0). */
  inStream?: boolean;
  /** Write it in the body after the object stream. */
  after?: boolean;
  /** Point the xref entry for this number at a "N G obj" header inside this object's body. */
  hides?: [number, number];
}

const stream = (data: string, dict = '') =>
  `<< ${dict} /Length ${data.length} >>\nstream\n${data}\nendstream`;

/**
 * A PDF with one object stream (if any object asks for it) and an uncompressed xref stream.
 * `xref` overrides entries: [num, type, field2, field3].
 */
function rawPdf(
  objs: Obj[],
  opts: { root: string; xref?: [number, number, number, number][]; size?: number } = {
    root: '1 0 R',
  },
): Uint8Array {
  let out = '%PDF-1.7\n%\xe2\xe3\xcf\xd3\n';
  const entries = new Map<number, [number, number, number]>();
  const hidden: [number, number, number][] = [];
  for (const o of objs.filter((o) => !o.inStream && !o.after)) {
    entries.set(o.num, [1, out.length, o.gen]);
    const head = `${o.num} ${o.gen} obj\n`;
    if (o.hides) {
      const at = o.body.indexOf(`${o.hides[0]} ${o.hides[1]} obj`);
      hidden.push([o.hides[0], out.length + head.length + at, o.hides[1]]);
    }
    out += `${head}${o.body}\nendobj\n`;
  }
  for (const [n, off, g] of hidden) entries.set(n, [1, off, g]);
  const packed = objs.filter((o) => o.inStream);
  const maxNum = Math.max(...objs.map((o) => o.num));
  let next = maxNum + 1;
  if (packed.length > 0) {
    const stmNum = next++;
    let head = '';
    let data = '';
    packed.forEach((o, i) => {
      head += `${o.num} ${data.length} `;
      data += `${o.body}\n`;
      entries.set(o.num, [2, stmNum, i]);
    });
    const all = head + '\n' + data;
    entries.set(stmNum, [1, out.length, 0]);
    out += `${stmNum} 0 obj\n${stream(all, `/Type /ObjStm /N ${packed.length} /First ${head.length + 1}`)}\nendobj\n`;
  }
  for (const o of objs.filter((o) => o.after)) {
    if (!entries.has(o.num)) entries.set(o.num, [1, out.length, o.gen]);
    out += `${o.num} ${o.gen} obj\n${o.body}\nendobj\n`;
  }
  const xrefNum = next++;
  entries.set(xrefNum, [1, out.length, 0]);
  for (const [n, t, a, b] of opts.xref ?? []) entries.set(n, [t, a, b]);
  const size = opts.size ?? next;
  const rows: number[] = [];
  for (let n = 0; n < size; n++) {
    const e = entries.get(n) ?? (n === 0 ? [0, 0, 65535] : [0, 0, 0]);
    rows.push(
      e[0],
      (e[1] >>> 24) & 255,
      (e[1] >>> 16) & 255,
      (e[1] >>> 8) & 255,
      e[1] & 255,
      (e[2] >>> 8) & 255,
      e[2] & 255,
    );
  }
  const data = String.fromCharCode(...rows);
  const xrefAt = out.length;
  out += `${xrefNum} 0 obj\n${stream(data, `/Type /XRef /Size ${size} /W [1 4 2] /Root ${opts.root}`)}\nendobj\n`;
  out += `startxref\n${xrefAt}\n%%EOF\n`;
  return Uint8Array.from(out, (c) => c.charCodeAt(0));
}

const FONT = '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>';
const text = (y: number, s: string) => `BT /F1 14 Tf 72 ${y} Td (${s}) Tj ET`;
/** A box (normalized, from the top) over a 14pt line with baseline `y`. */
const boxAt = (y: number) => ({
  x: 70 / 612,
  y: (792 - y - 12) / 792,
  width: 200 / 612,
  height: 24 / 792,
});

async function viewer(bytes: Uint8Array) {
  const task = openWithPdfjs(bytes);
  const doc = await task.promise;
  const pages: { text: string; links: string[]; rects: number[][] }[] = [];
  for (let i = 1; i <= doc.numPages; i++) {
    const page = await doc.getPage(i);
    const content = await page.getTextContent();
    const annots = await page.getAnnotations();
    pages.push({
      text: content.items
        .map((it) => ('str' in it ? `${it.str}@${Math.round(it.transform[5])}` : ''))
        .join(' '),
      links: annots.map((a: { url?: string; subtype: string }) => a.url ?? a.subtype),
      rects: annots.map((a: { rect: number[] }) => a.rect),
    });
  }
  await task.destroy();
  return pages;
}

async function inspect(bytes: Uint8Array) {
  const out = await runOp('inspectText', { file: { name: 'in.pdf', bytes: buf(bytes) } }, noopCtx);
  return (out.data as InspectTextResult).pages;
}

async function redactBox(bytes: Uint8Array, page: number, box: ReturnType<typeof boxAt>) {
  const info = await inspect(bytes);
  const edits: EditItem[] = [{ kind: 'redact', page, hash: info[page]!.hash, ...box }];
  const out = await runOp(
    'edit',
    { file: { name: 'in.pdf', bytes: buf(bytes) }, images: [], edits, unpainted: false },
    noopCtx,
  );
  return out.files[0]!.bytes;
}

/**
 * Turned from BREAK tests (which passed when the attack worked) into the fix's requirement: the
 * op refuses, or the saved file holds no copy of the secret for pdf.js or in its bytes.
 */
async function refusedOrGone(
  bytes: Uint8Array,
  page: number,
  box: ReturnType<typeof boxAt>,
  secrets = ['SECRET 4711'],
): Promise<'refused' | 'removed'> {
  let out: Uint8Array;
  try {
    out = await redactBox(bytes, page, box);
  } catch (e) {
    expect((e as { code?: string }).code, String(e)).toBe('invalid_input');
    return 'refused';
  }
  const after = await viewer(out);
  for (const s of secrets) {
    expect(after.map((p) => p.text + p.links.join(' ')).join(' ')).not.toContain(s.split(' ')[0]);
    expect(latin1.decode(out)).not.toContain(s);
  }
  return 'removed';
}

describe('review: a stale twin in an object stream (pdf.js ignores the generation there)', () => {
  // Object 3 is a page twice: "3 2 obj" in the body (what pdf-lib reads for `3 2 R`) and object
  // 3 in an object stream (what the xref stream says, and what pdf.js reads for `3 2 R`, since
  // fetchCompressed never compares generations). pdf-lib keeps the packed one as `3 0`, which
  // nothing names exactly, so every reference resolves and checkRefs finds nothing. Only one
  // "3 G obj" header exists, so versionsDisagree has nothing to compare either.
  function twinPage(): Uint8Array {
    return rawPdf([
      { num: 1, gen: 0, body: '<< /Type /Catalog /Pages 2 0 R >>' },
      { num: 2, gen: 0, body: '<< /Type /Pages /Kids [3 2 R] /Count 1 >>' },
      // What core reads: the secret low on the page.
      {
        num: 3,
        gen: 2,
        body: '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 7 0 R >> >> /Contents 4 0 R >>',
      },
      {
        num: 4,
        gen: 0,
        body: stream(`${text(100, 'SECRET 4711')}\n${text(500, 'Keep this line')}`),
      },
      // What the viewer shows: the secret high on the page, nothing low.
      {
        num: 5,
        gen: 0,
        body: stream(`${text(700, 'SECRET 4711')}\n${text(500, 'Keep this line')}`),
      },
      { num: 7, gen: 0, body: FONT },
      {
        num: 3,
        gen: 0,
        inStream: true,
        body: '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 7 0 R >> >> /Contents 5 0 R >>',
      },
    ]);
  }

  it('was a BREAK: the box over the secret the viewer shows is refused now', async () => {
    const bytes = twinPage();
    // Preconditions: the readers disagree and no existing check notices.
    const view = await viewer(bytes);
    expect(view[0]!.text).toContain('SECRET 4711@700');
    expect(view[0]!.text).not.toContain('@100');
    const core = await PDFDocument.load(bytes);
    expect(checkRefs(core.context)).toEqual({ wrongGeneration: 0, missing: 0, tooLarge: false });
    expect(versionsDisagree(bytes)).toBe(false);

    // The comparison with the cross-reference table sees it: object 3 is defined twice.
    expect(readersDisagree(bytes, core.context)).toMatch(/object 3/);
    // The user boxes the one SECRET they see (y = 700). Core reads the other page.
    expect(await refusedOrGone(bytes, 0, boxAt(700))).toBe('refused');
    // And the editor's proof would refuse pdf-lib's rewrite of it (see ref-generation-review2).
    expect(
      await proofOf(
        bytes,
        await (await PDFDocument.load(bytes, { updateMetadata: false })).save(),
        new Map([[0, []]]),
      ),
    ).not.toBeNull();
  });

  it('was a DIVERGENCE (annotation): a link core could not see over the secret; refused now', async () => {
    // Same trick on /Annots: core sees a harmless link far away; pdf.js sees a link over SECRET.
    const bytes = rawPdf([
      { num: 1, gen: 0, body: '<< /Type /Catalog /Pages 2 0 R >>' },
      { num: 2, gen: 0, body: '<< /Type /Pages /Kids [3 0 R] /Count 1 >>' },
      {
        num: 3,
        gen: 0,
        body: '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 7 0 R >> >> /Contents 4 0 R /Annots [6 2 R] >>',
      },
      {
        num: 4,
        gen: 0,
        body: stream(`${text(700, 'SECRET 4711')}\n${text(500, 'Keep this line')}`),
      },
      { num: 7, gen: 0, body: FONT },
      {
        num: 6,
        gen: 2,
        body: '<< /Type /Annot /Subtype /Link /Rect [400 20 420 40] /Border [0 0 0] /A << /S /URI /URI (https://example.invalid/harmless) >> >>',
      },
      {
        num: 6,
        gen: 0,
        inStream: true,
        body: '<< /Type /Annot /Subtype /Link /Rect [70 690 280 715] /Border [0 0 0] /A << /S /URI /URI (https://example.invalid/LINKSECRET) >> >>',
      },
    ]);
    const view = await viewer(bytes);
    expect(view[0]!.links).toEqual(['https://example.invalid/LINKSECRET']);
    const info = await inspect(bytes);
    // Core's blocker list does not contain anything under the box.
    expect(info[0]!.annotations).toHaveLength(1);
    expect(info[0]!.annotations[0]!.y).toBeGreaterThan(0.9); // the harmless one, at the bottom
    // Was accepted on the text-only way though the user saw a link under the box.
    expect(await refusedOrGone(bytes, 0, boxAt(700), ['SECRET 4711', 'LINKSECRET'])).toBe(
      'refused',
    );
  });
});

const PAGE = (contents: string, extra = '') =>
  `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 7 0 R >> >> /Contents ${contents} ${extra} >>`;

describe('review: same number, same generation, packed and plain (related, not generation-specific)', () => {
  it('was a BREAK: a plain "3 0 obj" written after the object stream that also holds object 3', async () => {
    // pdf-lib keeps the later definition (the plain one); the xref stream says object 3 is
    // packed, so pdf.js reads the packed one. One "3 0 obj" header: versionsDisagree only looks
    // at numbers with two headers, so it says nothing.
    const bytes = rawPdf([
      { num: 1, gen: 0, body: '<< /Type /Catalog /Pages 2 0 R >>' },
      { num: 2, gen: 0, body: '<< /Type /Pages /Kids [3 0 R] /Count 1 >>' },
      {
        num: 4,
        gen: 0,
        body: stream(`${text(100, 'SECRET 4711')}\n${text(500, 'Keep this line')}`),
      },
      {
        num: 5,
        gen: 0,
        body: stream(`${text(700, 'SECRET 4711')}\n${text(500, 'Keep this line')}`),
      },
      { num: 7, gen: 0, body: FONT },
      { num: 3, gen: 0, inStream: true, body: PAGE('5 0 R') },
      { num: 3, gen: 0, after: true, body: PAGE('4 0 R') },
    ]);
    const view = await viewer(bytes);
    expect(view[0]!.text).toContain('SECRET 4711@700');
    expect(versionsDisagree(bytes)).toBe(false);
    expect(
      readersDisagree(bytes, (await PDFDocument.load(bytes, { updateMetadata: false })).context),
    ).toMatch(/object 3/);
    expect(await refusedOrGone(bytes, 0, boxAt(700))).toBe('refused');
    // And the editor's proof would refuse pdf-lib's rewrite of it (see ref-generation-review2).
    expect(
      await proofOf(
        bytes,
        await (await PDFDocument.load(bytes, { updateMetadata: false })).save(),
        new Map([[0, []]]),
      ),
    ).not.toBeNull();
  });
});

describe('review: an object pdf-lib never parses (related, not generation-specific)', () => {
  it("was a BREAK: the xref points into the data of a stream; versionsDisagree counts that header as pdf-lib's", async () => {
    // pdf-lib skips stream data by /Length, so it keeps the plain "3 0 obj" (secret low on the
    // page). The xref points at a "3 0 obj" inside object 9's data (secret high), which pdf.js
    // reads. versionsDisagree scans raw bytes, sees two headers, and takes the last one (the
    // hidden one, which the xref names) for pdf-lib's, so it reports agreement.
    const hiddenPage = `3 0 obj\n${PAGE('5 0 R')}\nendobj`;
    const bytes = rawPdf([
      { num: 1, gen: 0, body: '<< /Type /Catalog /Pages 2 0 R >>' },
      { num: 2, gen: 0, body: '<< /Type /Pages /Kids [3 0 R] /Count 1 >>' },
      { num: 3, gen: 0, body: PAGE('4 0 R') },
      {
        num: 4,
        gen: 0,
        body: stream(`${text(100, 'SECRET 4711')}\n${text(500, 'Keep this line')}`),
      },
      {
        num: 5,
        gen: 0,
        body: stream(`${text(700, 'SECRET 4711')}\n${text(500, 'Keep this line')}`),
      },
      { num: 7, gen: 0, body: FONT },
      { num: 9, gen: 0, body: stream(hiddenPage), hides: [3, 0] },
    ]);
    const view = await viewer(bytes);
    expect(view[0]!.text).toContain('SECRET 4711@700');
    expect(view[0]!.text).not.toContain('@100');
    expect(versionsDisagree(bytes)).toBe(false);
    expect(
      readersDisagree(bytes, (await PDFDocument.load(bytes, { updateMetadata: false })).context),
    ).toMatch(/object 3/);
    expect(await refusedOrGone(bytes, 0, boxAt(700))).toBe('refused');
    // And the editor's proof would refuse pdf-lib's rewrite of it (see ref-generation-review2).
    expect(
      await proofOf(
        bytes,
        await (await PDFDocument.load(bytes, { updateMetadata: false })).save(),
        new Map([[0, []]]),
      ),
    ).not.toBeNull();
  });
});

describe('review: references pdf.js reads as nothing but pdf-lib reads as an object', () => {
  // pdf-lib reads every "N G obj" in the body; pdf.js reads N through the xref. A free entry, or
  // a number past /Size, is null to pdf.js. Core sees more, which is safe for annotations, but
  // in /Kids it moves every later page by one.
  for (const how of ['free', 'pastSize'] as const) {
    it(`/Kids entry whose object is ${how} in the xref`, async () => {
      const kid = how === 'free' ? 8 : 20;
      const bytes = rawPdf(
        [
          { num: 1, gen: 0, body: '<< /Type /Catalog /Pages 2 0 R >>' },
          { num: 2, gen: 0, body: `<< /Type /Pages /Kids [${kid} 0 R 3 0 R] /Count 2 >>` },
          { num: 3, gen: 0, body: PAGE('5 0 R') },
          { num: kid, gen: 0, body: PAGE('4 0 R') },
          { num: 4, gen: 0, body: stream(text(500, 'Keep this line')) },
          {
            num: 5,
            gen: 0,
            body: stream(`${text(700, 'SECRET 4711')}\n${text(500, 'Keep this line')}`),
          },
          { num: 7, gen: 0, body: FONT },
        ],
        how === 'free' ? { root: '1 0 R', xref: [[8, 0, 0, 1]] } : { root: '1 0 R', size: 10 },
      );
      let view: Awaited<ReturnType<typeof viewer>> | string;
      try {
        view = await viewer(bytes);
      } catch (e) {
        view = String(e);
      }
      const info = await inspect(bytes).catch((e: unknown) => String(e));
      // pdf.js can't open the page tree at all ("kid reference points to wrong type"): the
      // editor would not open the file, so there is nothing to mislead.
      expect(view).toMatch(/kid reference points to wrong type/);
      if (typeof view === 'string' || typeof info === 'string') return;
      // pdf.js page index of the SECRET page, and core's.
      const vIdx = view.findIndex((p) => p.text.includes('SECRET'));
      const cIdx = info.findIndex((p) => p.runs.length === 2);
      if (vIdx === cIdx) return;
      // They disagree: a box on the viewer's page vIdx goes to core's page vIdx.
      let out: Uint8Array;
      try {
        out = await redactBox(bytes, vIdx, boxAt(700));
      } catch (e) {
        expect((e as { code?: string }).code, String(e)).toBe('invalid_input');
        return;
      }
      const after = await viewer(out);
      expect(after.map((p) => p.text).join(' ')).not.toContain('SECRET');
    });
  }
});

describe('review: odd references do not crash the walk or slip past it', () => {
  it('generation 65535, a huge number and a wrong generation for a packed object', async () => {
    const bytes = rawPdf([
      { num: 1, gen: 0, body: '<< /Type /Catalog /Pages 2 0 R /X [9 65535 R 99999999 0 R] >>' },
      { num: 2, gen: 0, body: '<< /Type /Pages /Kids [3 0 R] /Count 1 >>' },
      { num: 3, gen: 0, body: PAGE('4 0 R', '/Annots [6 65535 R]') },
      {
        num: 4,
        gen: 0,
        body: stream(`${text(700, 'SECRET 4711')}\n${text(500, 'Keep this line')}`),
      },
      { num: 7, gen: 0, body: FONT },
      { num: 9, gen: 0, body: '<< /Foo 1 >>' },
      {
        num: 6,
        gen: 0,
        inStream: true,
        body: '<< /Type /Annot /Subtype /Link /Rect [70 690 280 715] /A << /S /URI /URI (https://example.invalid/LINKSECRET) >> >>',
      },
    ]);
    const view = await viewer(bytes);
    expect(view[0]!.links).toEqual(['https://example.invalid/LINKSECRET']);
    const info = await inspect(bytes);
    // The page's annotations can't be read the way the viewer may read them: the whole page.
    expect(info[0]!.annotations).toEqual([expect.objectContaining({ x: 0, width: 1 })]);
    let refused = false;
    try {
      const out = await redactBox(bytes, 0, boxAt(700));
      const after = await viewer(out);
      expect(after[0]!.text).not.toContain('SECRET');
      expect(after[0]!.links).toEqual([]);
      expect(latin1.decode(out)).not.toContain('LINKSECRET');
    } catch (e) {
      refused = true;
      // Refused: the link is named `6 65535 R` and pdf-lib has only `6 0`.
      expect((e as { code?: string }).code).toBe('invalid_input');
    }
    // With ADR 0009 amendment 1 (PR #57) a standalone link under a text-only box is taken out
    // instead of refusing; either outcome keeps the secret out of the saved file.
    expect(typeof refused).toBe('boolean');
  });
});

describe('review: normal edits on a file with a wrong generation still work', () => {
  it('adding text to a page whose /Contents has a wrong generation is not refused', async () => {
    const bytes = rawPdf([
      { num: 1, gen: 0, body: '<< /Type /Catalog /Pages 2 0 R >>' },
      { num: 2, gen: 0, body: '<< /Type /Pages /Kids [3 0 R] /Count 1 >>' },
      { num: 3, gen: 0, body: PAGE('4 3 R') },
      { num: 4, gen: 0, body: stream(text(500, 'Keep this line')) },
      { num: 7, gen: 0, body: FONT },
    ]);
    // (pdf.js itself fails on this page: an uncompressed object's generation is checked.)
    const edits: EditItem[] = [
      {
        kind: 'text',
        page: 0,
        x: 0.1,
        y: 0.1,
        text: 'Added',
        font: 'sans',
        bold: false,
        italic: false,
        size: 12,
        color: '#000000',
      } as EditItem,
    ];
    const out = await runOp(
      'edit',
      { file: { name: 'in.pdf', bytes: buf(bytes) }, images: [], edits, unpainted: false },
      noopCtx,
    );
    // Nothing is removed, so the file isn't refused; references are left as they are (as in
    // 1.6.0). pdf.js can't read the old content in the input either.
    expect(out.files[0]!.bytes.length).toBeGreaterThan(0);
  });
});
