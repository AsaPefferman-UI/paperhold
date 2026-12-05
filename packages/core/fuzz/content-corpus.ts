// Small PDFs whose page content is stored uncompressed, for the text-removal fuzz cases: byte
// mutations then land on content-stream tokens (operators, strings, marked content, inline
// images) instead of on compressed data that fails to inflate.
import { PDFDict, PDFDocument, PDFName, PDFString, StandardFonts } from 'pdf-lib';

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

export async function contentPdfs(): Promise<{ name: string; bytes: Uint8Array }[]> {
  const out: { name: string; bytes: Uint8Array }[] = [];
  const enc = new TextEncoder();
  for (const [i, content] of CONTENTS.entries()) {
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
    if (i === 1) {
      const elem = ctx.obj({ Type: 'StructElem', S: 'Figure', Pg: page.ref, K: 0 }) as PDFDict;
      elem.set(PDFName.of('Alt'), PDFString.of('described'));
      const root = ctx.obj({ Type: 'StructTreeRoot', K: ctx.register(elem) });
      doc.catalog.set(PDFName.of('StructTreeRoot'), ctx.register(root));
    }
    out.push({ name: `content-${i}.pdf`, bytes: await doc.save({ useObjectStreams: false }) });
  }
  return out;
}
