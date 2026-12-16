// Second independent review of PR #61 (1.6.1 stopgap). Its BREAK tests are now refusals, by
// core's first gate and by the editor's proof (modelled with pdfjs-dist). Helpers from ref-generation-review.test.ts. Files are built by hand,
// so the cross-reference data can say something pdf-lib's linear parse does not.
import { PDFDocument } from 'pdf-lib';
import { describe, expect, it } from 'vitest';
import { checkRefs } from '../src/content/refs.ts';
import { definitions, readersDisagree, versionsDisagree } from '../src/content/versions.ts';
import { runOp } from '../src/dispatch.ts';
import type { EditItem } from '../src/ops/edit.ts';
import type { InspectTextResult } from '../src/ops/inspect-text.ts';
import { noopCtx, openWithPdfjs, proofOf } from './helpers.ts';
import { qpdf } from './qpdf.ts';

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
  opts: {
    root: string;
    xref?: [number, number, number, number][];
    size?: number;
    /** Extra entries in the xref stream dict. */
    dict?: string;
    /** Bytes after %%EOF. */
    tail?: string;
    /** Override the startxref number. */
    startxref?: number;
  } = {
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
  out += `${xrefNum} 0 obj\n${stream(data, `/Type /XRef /Size ${size} /W [1 4 2] /Root ${opts.root} ${opts.dict ?? ''}`)}\nendobj\n`;
  out += `startxref\n${opts.startxref ?? xrefAt}\n%%EOF\n${opts.tail ?? ''}`;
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

const PAGE = (contents: string, extra = '') =>
  `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 7 0 R >> >> /Contents ${contents} ${extra} >>`;

/** Accepted-and-leaked, or refused: returns what happened, with the viewer's view of the output. */
async function attempt(bytes: Uint8Array, page: number, box: ReturnType<typeof boxAt>) {
  try {
    const out = await redactBox(bytes, page, box);
    return { refused: false as const, out, after: await viewer(out) };
  } catch (e) {
    return { refused: true as const, error: String(e), code: (e as { code?: string }).code };
  }
}

/**
 * Both gates of the fix: core's first gate refuses the removal, and, were it to miss, the
 * editor's proof would refuse the result. The saved file is pdf-lib's full rewrite of what it
 * read, so pdf.js on the original against pdf.js on that rewrite must already differ.
 */
async function bothGatesRefuse(bytes: Uint8Array) {
  expect(readersDisagree(bytes, await load(bytes))).not.toBeNull();
  expect(await refusedOrGone(bytes, 0, boxAt(700))).toBe('refused');
  const rewrite = await (await PDFDocument.load(bytes, { updateMetadata: false })).save();
  // Page 1 is the edited page: its content is compared.
  expect(await proofOf(bytes, rewrite, new Map([[0, []]]))).not.toBeNull();
}

const load = async (bytes: Uint8Array) =>
  (await PDFDocument.load(bytes, { updateMetadata: false })).context;

/** The packed-and-plain file of the first review: pdf.js (via the xref) reads the packed page. */
const packedAndPlain = (opts: Partial<Parameters<typeof rawPdf>[1]> = {}) =>
  rawPdf(
    [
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
    ],
    { root: '1 0 R', ...opts },
  );

describe('review2: a table pdf.js reads but readTables does not', () => {
  // readersDisagree used to treat an unreadable table as "pdf.js rebuilds it by scanning". It now
  // refuses any table it can't read, and the editor's proof catches the rest.

  it('was BREAK: startxref more than 2048 bytes before the end (pdf.js searches the whole file)', async () => {
    const bytes = packedAndPlain({ tail: `%${' '.repeat(3000)}\n` });
    const view = await viewer(bytes);
    expect(view[0]!.text).toContain('SECRET 4711@700');
    expect(view[0]!.text).not.toContain('@100');
    await bothGatesRefuse(bytes);
  });

  it('was BREAK: a /Prev pointing past the end (pdf.js skips a bad /Prev; readTables gives up)', async () => {
    const bytes = packedAndPlain({ dict: '/Prev 999999999' });
    const view = await viewer(bytes);
    expect(view[0]!.text).toContain('SECRET 4711@700');
    await bothGatesRefuse(bytes);
  });
});

describe('review2: pdf.js in recovery mode', () => {
  it('was BREAK: startxref points at nothing; pdf.js indexes plain objects first, pdf-lib keeps the later packed one', async () => {
    // Plain "3 0 obj" before the object stream: pdf-lib keeps the packed page (written later).
    // pdf.js can't read the table, rebuilds it by scanning, and plain objects win over the xref
    // stream's type 2 entries (`entries[n] ??= entry`). Only one "3 0 obj" header: accepted.
    const bytes = rawPdf(
      [
        { num: 1, gen: 0, body: '<< /Type /Catalog /Pages 2 0 R >>' },
        { num: 2, gen: 0, body: '<< /Type /Pages /Kids [3 0 R] /Count 1 >>' },
        { num: 3, gen: 0, body: PAGE('5 0 R') },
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
        { num: 3, gen: 0, inStream: true, body: PAGE('4 0 R') },
      ],
      { root: '1 0 R', startxref: 9 },
    );
    const view = await viewer(bytes);
    expect(view[0]!.text).toContain('SECRET 4711@700');
    expect(view[0]!.text).not.toContain('@100');
    await bothGatesRefuse(bytes);
  });

  it('was BREAK: a readable, consistent table whose newest section has no /Root sends pdf.js to recovery', async () => {
    // Base file: the table points at pdf-lib's own page 3 (secret low). A "3 0 obj" hidden in the
    // data of stream 9 (secret high) is skipped by pdf-lib and by the table, so readersDisagree
    // agrees. An appended xref section with no /Root makes pdf.js's parse() throw
    // XRefParseException; indexObjects then stops at the "N G obj" inside stream 9's data and the
    // later definition of 3 wins.
    // The header's generation is written with six digits: pdf.js reads it as 0; definitions()
    // (and so versionsDisagree) only counts generations of 1-5 digits, so it sees one "3 0 obj".
    const hiddenPage = `3 000000 obj\n${PAGE('5 0 R')}\nendobj`;
    const base = rawPdf([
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
      { num: 9, gen: 0, body: stream(hiddenPage) },
    ]);
    const s = latin1.decode(base);
    const prev = Number(/startxref\n(\d+)/.exec(s)![1]);
    // A stray classic trailer that names the same /Root (pdf.js's recovery needs one with /ID),
    // then the newest section: a classic table with a trailer that has no /Root.
    const stray = `trailer\n<< /Size 12 /Root 1 0 R /ID [<00> <00>] >>\n`;
    const at = s.length + stray.length;
    const update =
      stray +
      `xref\n0 1\n0000000000 65535 f \ntrailer\n<< /Size 12 /Prev ${prev} >>\n` +
      `startxref\n${at}\n%%EOF\n`;
    const bytes = Uint8Array.from(s + update, (c) => c.charCodeAt(0));
    const view = await viewer(bytes);
    expect(view[0]!.text).toContain('SECRET 4711@700');
    expect(view[0]!.text).not.toContain('@100');
    await bothGatesRefuse(bytes);
  });
});

describe('review2: headers definitions() does not count', () => {
  it('was BREAK: startxref broken, and a "3 000000 obj" in stream data: pdf.js recovery reads it, the raw-duplicate check does not see it', async () => {
    const hiddenPage = `3 000000 obj\n${PAGE('5 0 R')}\nendobj`;
    const bytes = rawPdf(
      [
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
        { num: 9, gen: 0, body: stream(hiddenPage) },
      ],
      { root: '1 0 R', startxref: 9 },
    );
    expect(definitions(bytes).get(3)).toHaveLength(1);
    const view = await viewer(bytes);
    expect(view[0]!.text).toContain('SECRET 4711@700');
    expect(view[0]!.text).not.toContain('@100');
    await bothGatesRefuse(bytes);
  });
});

describe('review2: regressions on files producers write', () => {
  const SECRET_LINE = text(700, 'SECRET 4711');
  const KEEP_LINE = text(500, 'Keep this line');
  const plain = () =>
    rawPdf([
      { num: 1, gen: 0, body: '<< /Type /Catalog /Pages 2 0 R >>' },
      { num: 2, gen: 0, body: '<< /Type /Pages /Kids [3 0 R 6 0 R] /Count 2 >>' },
      { num: 3, gen: 0, body: PAGE('4 0 R') },
      { num: 6, gen: 0, body: PAGE('5 0 R') },
      { num: 4, gen: 0, body: stream(`${SECRET_LINE}\n${KEEP_LINE}`) },
      { num: 5, gen: 0, body: stream(KEEP_LINE) },
      { num: 7, gen: 0, body: FONT },
    ]);

  for (const args of [
    ['--linearize'],
    ['--linearize', '--object-streams=generate'],
    ['--object-streams=generate', '--compress-streams=y'],
    ['--qdf', '--object-streams=disable'],
  ]) {
    it(`qpdf ${args.join(' ')}: still redacts`, async () => {
      const r = await qpdf([...args, '/in.pdf', '/out.pdf'], { 'in.pdf': plain() }, ['out.pdf']);
      expect(r.code === 0 || r.code === 3, r.stderr).toBe(true);
      const bytes = r.files['out.pdf']!;
      const doc = await PDFDocument.load(bytes, { updateMetadata: false });
      expect(checkRefs(doc.context)).toEqual({ wrongGeneration: 0, missing: 0, tooLarge: false });
      expect(readersDisagree(bytes, doc.context)).toBeNull();
      const res = await attempt(bytes, 0, boxAt(700));
      expect(res.refused, res.refused ? res.error : '').toBe(false);
      if (res.refused) return;
      expect(res.after[0]!.text).not.toContain('SECRET');
      expect(res.after[0]!.text).toContain('Keep this line');
    });
  }

  it('a pdf-lib incremental-style update (new page content appended with its own xref stream) still redacts', async () => {
    const base = plain();
    const s = latin1.decode(base);
    const prev = Number(/startxref\n(\d+)/.exec(s)![1]);
    const content = `${SECRET_LINE}\n${KEEP_LINE}\n${text(300, 'Added later')}`;
    const objAt = s.length;
    let tail = `4 0 obj\n${stream(content)}\nendobj\n`;
    const xrefAt = s.length + tail.length;
    const row = (t: number, o: number, g: number) =>
      String.fromCharCode(
        t,
        (o >>> 24) & 255,
        (o >>> 16) & 255,
        (o >>> 8) & 255,
        o & 255,
        (g >>> 8) & 255,
        g & 255,
      );
    const data = row(1, objAt, 0) + row(1, xrefAt, 0);
    tail += `12 0 obj\n${stream(data, `/Type /XRef /Size 13 /W [1 4 2] /Index [4 1 12 1] /Root 1 0 R /Prev ${prev}`)}\nendobj\nstartxref\n${xrefAt}\n%%EOF\n`;
    const bytes = Uint8Array.from(s + tail, (c) => c.charCodeAt(0));
    expect(readersDisagree(bytes, await load(bytes))).toBeNull();
    const res = await attempt(bytes, 0, boxAt(700));
    expect(res.refused, res.refused ? res.error : '').toBe(false);
    if (res.refused) return;
    expect(res.after[0]!.text).not.toContain('SECRET');
    expect(res.after[0]!.text).toContain('Added later');
  });
});

describe('review2: bytes before %PDF shift every offset for pdf.js, not for readTables', () => {
  it('was BREAK: a readable, consistent table (to readTables) that pdf.js reads 12 bytes further on', async () => {
    // pdf.js moves the stream start to "%PDF-" (checkHeader -> moveStart): every xref offset,
    // and startxref, is read relative to it. readTables and plainAt read them as absolute. With
    // 12 bytes of junk first, each offset O names (for readTables) 12 spaces then a header, and
    // (for pdf.js) the header itself. Object 3's entry names "3 0 obj %XYZ3 000000 obj <<hidden>>\n
    // <<real>>": readTables and pdf-lib read the real page after the comment; pdf.js, 12 bytes on,
    // reads "3 000000 obj <<hidden>>" (gen 000000 = 0; definitions() ignores 6-digit generations).
    const P = 12;
    let out = 'JUNKJUNKJUN\n%PDF-1.7\n%\xe2\xe3\xcf\xd3\n';
    expect(out.indexOf('%PDF')).toBe(P);
    const at = new Map<number, number>();
    const put = (num: number, body: string) => {
      at.set(num, out.length);
      out += `${' '.repeat(P)}${num} 0 obj\n${body}\nendobj\n`;
    };
    put(1, '<< /Type /Catalog /Pages 2 0 R >>');
    put(2, '<< /Type /Pages /Kids [3 0 R] /Count 1 >>');
    at.set(3, out.length);
    const lead = '3 0 obj %XYZ';
    expect(lead.length).toBe(P);
    out += `${lead}3 000000 obj ${PAGE('5 0 R')}\n${PAGE('4 0 R')}\nendobj\n`;
    put(4, stream(`${text(100, 'SECRET 4711')}\n${text(500, 'Keep this line')}`));
    put(5, stream(`${text(700, 'SECRET 4711')}\n${text(500, 'Keep this line')}`));
    put(7, FONT);
    const xrefAt = out.length;
    at.set(8, xrefAt);
    const size = 9;
    let rows = '';
    for (let n = 0; n < size; n++) {
      const o = at.get(n);
      const e = o === undefined ? [0, 0, n === 0 ? 65535 : 0] : [1, o, 0];
      rows += String.fromCharCode(
        e[0]!,
        (e[1]! >>> 24) & 255,
        (e[1]! >>> 16) & 255,
        (e[1]! >>> 8) & 255,
        e[1]! & 255,
        (e[2]! >>> 8) & 255,
        e[2]! & 255,
      );
    }
    const xlead = '8 0 obj %XYZ';
    expect(xlead.length).toBe(P);
    out += `${xlead}8 0 obj\n${stream(rows, `/Type /XRef /Size ${size} /W [1 4 2] /Root 1 0 R`)}\nendobj\n`;
    out += `startxref\n${xrefAt}\n%%EOF\n`;
    const bytes = Uint8Array.from(out, (c) => c.charCodeAt(0));

    const view = await viewer(bytes);
    expect(view[0]!.text).toContain('SECRET 4711@700');
    expect(view[0]!.text).not.toContain('@100');
    expect(definitions(bytes).get(3)).toHaveLength(1);
    expect(versionsDisagree(bytes)).toBe(false);
    await bothGatesRefuse(bytes);
  });
});
