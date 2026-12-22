import {
  PDFButton,
  PDFCheckBox,
  PDFDict,
  type PDFDocument,
  PDFDropdown,
  PDFName,
  PDFNumber,
  PDFOptionList,
  PDFRadioGroup,
  PDFSignature,
  PDFTextField,
  StandardFonts,
  type PDFField,
} from 'pdf-lib';
import { PdfToolsError } from '../errors.ts';
import { baseName, PDF_MIME } from '../output.ts';
import { forFile, loadPdf, savePdf } from '../pdf.ts';
import type { OpContext, OpOutput } from '../protocol.ts';
import { fromUserSpace, visualPage } from '../stamp.ts';

type FileArg = { name: string; bytes: ArrayBuffer };

export type FormField =
  | {
      name: string;
      type: 'text';
      value: string;
      multiline: boolean;
      maxLength?: number;
      readOnly: boolean;
    }
  | { name: string; type: 'checkbox'; value: boolean; readOnly: boolean }
  | {
      name: string;
      type: 'dropdown' | 'radio';
      value: string;
      options: string[];
      readOnly: boolean;
    }
  | { name: string; type: 'list'; value: string[]; options: string[]; readOnly: boolean }
  | {
      name: string;
      type: 'unsupported';
      kind: 'button' | 'signature' | 'other';
      readOnly: boolean;
    };

/** Where one box of a field shows, as fractions of the page as displayed, from its top left. */
export interface FieldPlace {
  /** 0-based page index. */
  page: number;
  x: number;
  y: number;
  width: number;
  height: number;
  /** The height in points, so text can be shown near its printed size. */
  points: number;
  /** For a radio group: the option this button chooses. */
  option?: string;
}

/** What `inspectForm` returns for each field when asked for `places`. */
export type PlacedField = FormField & { places: FieldPlace[] };

export interface InspectFormArgs {
  file: FileArg;
  /** Also say where each field shows, so it can be filled in on the page. */
  places?: boolean;
}

export type FieldValue = string | boolean | string[];

export interface FillFormArgs {
  file: FileArg;
  values: Record<string, FieldValue>;
  /** Bake field values into the page so they can no longer be edited. */
  flatten: boolean;
}

/** Field names come from the file: cap what we hand back so a hostile form cannot flood the UI. */
const MAX_FIELDS = 2_000;

function describe(field: PDFField): FormField {
  const name = field.getName();
  const readOnly = field.isReadOnly();
  if (field instanceof PDFTextField) {
    const maxLength = field.getMaxLength();
    return {
      name,
      type: 'text',
      value: field.getText() ?? '',
      multiline: field.isMultiline(),
      ...(maxLength === undefined ? {} : { maxLength }),
      readOnly,
    };
  }
  if (field instanceof PDFCheckBox)
    return { name, type: 'checkbox', value: field.isChecked(), readOnly };
  if (field instanceof PDFDropdown) {
    return {
      name,
      type: 'dropdown',
      value: field.getSelected()[0] ?? '',
      options: field.getOptions(),
      readOnly,
    };
  }
  if (field instanceof PDFRadioGroup) {
    return {
      name,
      type: 'radio',
      value: field.getSelected() ?? '',
      // Several buttons can give one answer (a page used twice).
      options: [...new Set(field.getOptions())],
      readOnly,
    };
  }
  if (field instanceof PDFOptionList) {
    return {
      name,
      type: 'list',
      value: field.getSelected(),
      options: field.getOptions(),
      readOnly,
    };
  }
  const kind =
    field instanceof PDFButton ? 'button' : field instanceof PDFSignature ? 'signature' : 'other';
  return { name, type: 'unsupported', kind, readOnly };
}

/** Annotation flags: Hidden, NoView. */
const NOT_SHOWN = 2 | 32;

/** Where every field shows. A box that can't be placed is left out: the field is still listed. */
function placer(doc: PDFDocument): (field: PDFField) => FieldPlace[] {
  const pages = doc.getPages();
  // Widgets often leave out /P, so ask each page for its own annotations instead.
  const pageOf = new Map<PDFDict, number>();
  pages.forEach((page, i) => {
    try {
      const annots = page.node.Annots();
      for (let n = 0; annots && n < annots.size(); n++) {
        const annot = annots.lookup(n);
        if (annot instanceof PDFDict && !pageOf.has(annot)) pageOf.set(annot, i);
      }
    } catch {
      // A damaged list of annotations places nothing on this page.
    }
  });
  let left = MAX_FIELDS;
  return (field) => {
    const places: FieldPlace[] = [];
    try {
      const options = field instanceof PDFRadioGroup ? field.getOptions() : null;
      let button = -1;
      for (const widget of field.acroField.getWidgets()) {
        // pdf-lib numbers a group's options by its buttons that have an "on" state.
        const on = options ? widget.getOnValue() : undefined;
        if (on) button++;
        const option = on ? options?.[button] : undefined;
        if (options && option === undefined) continue;
        const index = pageOf.get(widget.dict);
        if (index === undefined || left <= 0) continue;
        const flags = widget.dict.lookup(PDFName.of('F'));
        if (flags instanceof PDFNumber && flags.asNumber() & NOT_SHOWN) continue;
        const page = pages[index]!;
        const { width: W, height: H } = visualPage(page);
        const box = widget.getRectangle();
        const a = fromUserSpace(page, box.x, box.y);
        const b = fromUserSpace(page, box.x + box.width, box.y + box.height);
        const x1 = Math.max(0, Math.min(a.vx, b.vx) / W);
        const x2 = Math.min(1, Math.max(a.vx, b.vx) / W);
        const y1 = Math.max(0, 1 - Math.max(a.vy, b.vy) / H);
        const y2 = Math.min(1, 1 - Math.min(a.vy, b.vy) / H);
        // Also false for NaN.
        if (!(x2 > x1 && y2 > y1)) continue;
        left--;
        places.push({
          page: index,
          x: x1,
          y: y1,
          width: x2 - x1,
          height: y2 - y1,
          points: (y2 - y1) * H,
          ...(option === undefined ? {} : { option }),
        });
      }
    } catch {
      return places;
    }
    return places;
  };
}

export async function inspectForm(args: InspectFormArgs, ctx: OpContext): Promise<OpOutput> {
  return forFile(args.file.name, async () => {
    const doc = await loadPdf(args.file.bytes);
    const fields = doc.getForm().getFields().slice(0, MAX_FIELDS).map(describe);
    if (args.places) {
      const placesOf = placer(doc);
      const all = doc.getForm().getFields();
      fields.forEach((f, i) => Object.assign(f, { places: placesOf(all[i]!) }));
    }
    ctx.progress(1);
    return { files: [], data: fields };
  });
}

export async function fillForm(args: FillFormArgs, ctx: OpContext): Promise<OpOutput> {
  if (typeof args.values !== 'object' || args.values === null)
    throw new PdfToolsError('invalid_input');
  return forFile(args.file.name, async () => {
    const doc = await loadPdf(args.file.bytes);
    const form = doc.getForm();
    const font = await doc.embedFont(StandardFonts.Helvetica);
    for (const [name, value] of Object.entries(args.values)) {
      const field = form.getFields().find((f) => f.getName() === name);
      if (!field) throw new PdfToolsError('invalid_input', `There is no field called "${name}".`);
      if (field.isReadOnly()) continue;
      const bad = () =>
        new PdfToolsError('invalid_input', `"${name}" cannot be set to that value.`);
      if (field instanceof PDFTextField) {
        if (typeof value !== 'string') throw bad();
        const max = field.getMaxLength();
        if (max !== undefined && value.length > max) {
          throw new PdfToolsError('invalid_input', `"${name}" allows at most ${max} characters.`);
        }
        try {
          for (const line of value.split(/\r?\n/)) font.encodeText(line);
        } catch {
          throw new PdfToolsError(
            'invalid_input',
            `"${name}" can only contain Latin characters for now (letters, digits and common punctuation).`,
          );
        }
        field.setText(value || undefined);
      } else if (field instanceof PDFCheckBox) {
        if (typeof value !== 'boolean') throw bad();
        if (value) field.check();
        else field.uncheck();
      } else if (field instanceof PDFDropdown || field instanceof PDFRadioGroup) {
        if (typeof value !== 'string') throw bad();
        if (value === '') field.clear();
        else if (!field.getOptions().includes(value)) throw bad();
        else field.select(value);
      } else if (field instanceof PDFOptionList) {
        if (!Array.isArray(value) || value.some((v) => !field.getOptions().includes(v)))
          throw bad();
        if (value.length === 0) field.clear();
        else field.select(value);
      }
    }
    ctx.progress(0.6);
    form.updateFieldAppearances(font);
    if (args.flatten) form.flatten();
    const bytes = await savePdf(doc);
    ctx.progress(1);
    const suffix = args.flatten ? 'flattened' : 'filled';
    return {
      files: [{ name: `${baseName(args.file.name)}-${suffix}.pdf`, mime: PDF_MIME, bytes }],
    };
  });
}
