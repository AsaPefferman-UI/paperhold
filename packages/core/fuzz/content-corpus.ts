// Small PDFs whose page content is stored uncompressed, for the text-removal fuzz cases: byte
// mutations then land on content-stream tokens (operators, strings, marked content, inline
// images) instead of on compressed data that fails to inflate.
import {
  PDFArray,
  PDFDict,
  PDFDocument,
  PDFName,
  type PDFObject,
  PDFRef,
  PDFStream,
  PDFString,
  StandardFonts,
} from 'pdf-lib';

const CONTENTS = [
  // Chains, TJ arrays, ' and ", spacing state, colours, rotation.
  [
    'q 1 0 0 1 0 0 cm BT /F1 12 Tf 14 TL 72 720 Td (Plain line) Tj',
    '[(Kerned) -250 (words) 120 (here)] TJ (Next line) \' 2 1 (Spaced) " ET',
    'BT 0.2 0.4 0.6 rg /F1 10 Tf 0.866 0.5 -0.5 0.866 300 400 Tm (Rotated) Tj ET',
    'BT /F1 9 Tf 3 Tr 72 100 Td (Hidden OCR layer) Tj 0 Tr ET',
    'BT /F1 9 Tf 7 Tr 72 80 Td (Clipping) Tj ET Q',
  ].join('\n'),
  // Marked content: inline ActualText spans (one across two chains), MCIDs, a /Properties name.
  [
    '/Span <</ActualText (fi)>> BDC BT /F1 12 Tf 72 700 Td (fi) Tj ET EMC',
    '/Span <</Alt (both)>> BDC BT /F1 12 Tf 72 680 Td (one) Tj ET BT /F1 12 Tf 72 660 Td (two) Tj ET EMC',
    '/P <</MCID 0>> BDC BT /F1 12 Tf 72 640 Td (Tagged with alt) Tj ET EMC',
    '/P <</MCID 1>> BDC BT /F1 12 Tf 72 620 Td (Tagged plain) Tj ET EMC',
    '/Span /P1 BDC BT /F1 12 Tf 72 600 Td (Via properties) Tj ET EMC',
    '/Artifact BMC BT /F1 8 Tf 72 40 Td (Page 1) Tj ET EMC',
  ].join('\n'),
  // An inline image between text, a form XObject, and a string with escapes.
  [
    'BT /F1 12 Tf 72 700 Td (Before \\(image\\) \\101) Tj ET',
    'q 20 0 0 20 72 650 cm BI /W 2 /H 2 /BPC 8 /CS /G ID \x00\xff\xff\x00 EI Q',
    'BT /F1 12 Tf 72 620 Td <48656c6c6f> Tj ET',
    'q 1 0 0 1 72 500 cm /X1 Do Q',
  ].join('\n'),
];

/** A one-page PDF drawing `content` uncompressed, with /F1, /X1, /P1 and a structure tree. */
export async function contentPdf(content: string): Promise<Uint8Array> {
  const enc = new TextEncoder();
  const doc = await PDFDocument.create();
  const ctx = doc.context;
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const page = doc.addPage([612, 792]);
  const bytes = Uint8Array.from(content, (c) => c.charCodeAt(0) & 255);
  page.node.set(PDFName.of('Contents'), ctx.register(ctx.stream(bytes)));
  const form = ctx.stream(enc.encode('BT /F1 10 Tf 0 0 Td (In a form) Tj ET'), {
    Type: 'XObject',
    Subtype: 'Form',
    BBox: [0, 0, 100, 20],
    Resources: { Font: { F1: font.ref } },
  });
  const props = ctx.obj({}) as PDFDict;
  const p1 = ctx.obj({}) as PDFDict;
  p1.set(PDFName.of('ActualText'), PDFString.of('replacement'));
  props.set(PDFName.of('P1'), p1);
  page.node.set(
    PDFName.of('Resources'),
    ctx.obj({ Font: { F1: font.ref }, XObject: { X1: ctx.register(form) }, Properties: props }),
  );
  // MCID 0 is described on this page; MCID 2 by an element that names no page.
  const elem = ctx.obj({ Type: 'StructElem', S: 'Figure', Pg: page.ref, K: 0 }) as PDFDict;
  elem.set(PDFName.of('Alt'), PDFString.of('described'));
  const loose = ctx.obj({ Type: 'StructElem', S: 'Span', K: 2 }) as PDFDict;
  loose.set(PDFName.of('ActualText'), PDFString.of('loose'));
  const root = ctx.obj({ Type: 'StructTreeRoot', K: [ctx.register(elem), ctx.register(loose)] });
  doc.catalog.set(PDFName.of('StructTreeRoot'), ctx.register(root));
  return doc.save({ useObjectStreams: false });
}

export async function contentPdfs(): Promise<{ name: string; bytes: Uint8Array }[]> {
  return Promise.all(
    CONTENTS.map(async (c, i) => ({ name: `content-${i}.pdf`, bytes: await contentPdf(c) })),
  );
}

/**
 * A random but well-formed-looking content stream: nested q/Q and marked content (inline
 * /ActualText and /Alt spans, MCIDs, /Properties names, sometimes left open or nested past the
 * limits), text objects with Tj, TJ arrays, ' and ", state operators, inline images (some with
 * a stray "EI" in their data) and form XObjects.
 */
export function generateContent(random: () => number): string {
  const int = (n: number) => Math.floor(random() * n);
  const pick = <T>(list: readonly T[]): T => list[int(list.length)]!;
  const num = () => (random() < 0.1 ? pick(['-0', '1e5', '.5', '99999999']) : String(int(600)));
  const str = () => {
    if (random() < 0.3) {
      return `<${Array.from({ length: int(8) * 2 }, () => pick('0123456789abcdef'.split(''))).join('')}>`;
    }
    const chars = Array.from({ length: int(12) }, () =>
      pick(['a', 'B', ' ', '\\(', '\\)', '\\n', '\\101', 'x', '\xe9']),
    );
    return `(${chars.join('')})`;
  };
  const textOp = () =>
    pick([
      () => `${str()} Tj`,
      () =>
        `[${Array.from({ length: int(6) }, () => (random() < 0.5 ? str() : `-${int(500)}`)).join(' ')}] TJ`,
      () => `${str()} '`,
      () => `${int(5)} ${int(5)} ${str()} "`,
      () => `${pick(['/F1', '/F1', '/F9'])} ${1 + int(30)} Tf`,
      () => `${num()} ${num()} Td`,
      () => `${num()} ${num()} TD`,
      () => `1 0 0 1 ${num()} ${num()} Tm`,
      () => 'T*',
      () => `${int(20)} TL`,
      () => `${int(3)} Tc ${int(3)} Tw ${50 + int(100)} Tz ${int(5)} Ts`,
      () => `${int(8)} Tr`,
      () => `${random()} ${random()} ${random()} rg`,
    ])();
  const marked = () =>
    pick([
      '/Span <</ActualText (alt)>> BDC',
      '/Figure <</Alt (pic)>> BDC',
      `/P <</MCID ${int(4)}>> BDC`,
      '/Span /P1 BDC',
      '/Span /P9 BDC',
      '/Artifact BMC',
    ]);
  const out: string[] = [];
  const block = (depth: number, inText: boolean): void => {
    const count = 1 + int(6);
    for (let i = 0; i < count; i++) {
      const r = random();
      if (r < 0.15 && depth < 80) {
        // Marked content, closed most of the time.
        out.push(marked());
        block(depth + 1, inText);
        if (random() < 0.9) out.push('EMC');
      } else if (r < 0.25 && depth < 80 && !inText) {
        out.push('q', `1 0 0 1 ${num()} ${num()} cm`);
        block(depth + 1, false);
        if (random() < 0.95) out.push('Q');
      } else if (r < 0.55 && !inText) {
        out.push('BT', '/F1 12 Tf', `${num()} ${num()} Td`);
        block(depth + 1, true);
        out.push('ET');
      } else if (r < 0.6 && !inText) {
        const data = random() < 0.2 ? '\x00 EI \xff\x00' : '\x00\xff\xff\x00';
        out.push(`BI /W 2 /H 2 /BPC 8 /CS /G ID ${data} EI`);
      } else if (r < 0.63 && !inText) {
        out.push('/X1 Do');
      } else {
        out.push(inText || random() < 0.1 ? textOp() : `${str()} Tj`);
      }
    }
  };
  // Sometimes nest deeply in one go, to reach the nesting and save-depth limits.
  if (random() < 0.1) out.push(Array.from({ length: 65 }, marked).join(' '));
  if (random() < 0.05) out.push('q '.repeat(260));
  block(0, false);
  return out.join('\n');
}

/**
 * The same file with some references naming the wrong generation (`N 2 R` for `N 0 obj`), and
 * sometimes a second object under a number already used, saved with or without object streams.
 * pdf.js reads such references by object number; pdf-lib reads them exactly (see
 * src/content/refs.ts).
 */
export async function wrongGenerations(
  bytes: Uint8Array,
  random: () => number,
): Promise<Uint8Array> {
  const doc = await PDFDocument.load(bytes, { updateMetadata: false });
  const ctx = doc.context;
  const bump = (v: PDFObject | undefined): PDFRef | null =>
    v instanceof PDFRef && random() < 0.25
      ? PDFRef.of(v.objectNumber, v.generationNumber + 1 + Math.floor(random() * 3))
      : null;
  for (const [, obj] of ctx.enumerateIndirectObjects()) {
    const dict = obj instanceof PDFStream ? obj.dict : obj instanceof PDFDict ? obj : null;
    if (dict) {
      for (const [k, v] of dict.entries()) {
        const w = bump(v);
        if (w) dict.set(k, w);
      }
    } else if (obj instanceof PDFArray) {
      for (let i = 0; i < obj.size(); i++) {
        const w = bump(obj.get(i));
        if (w) obj.set(i, w);
      }
    }
  }
  if (random() < 0.2) {
    const refs = ctx.enumerateIndirectObjects().map(([r]) => r);
    const r = refs[Math.floor(random() * refs.length)]!;
    ctx.assign(PDFRef.of(r.objectNumber, r.generationNumber + 1), ctx.obj({ Twin: true }));
  }
  return doc.save({
    useObjectStreams: random() < 0.5,
    addDefaultPage: false,
    updateFieldAppearances: false,
  });
}
