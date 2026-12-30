// UI-safe entry: types, errors and limits only. PDF libraries live behind '@pdf-tools/core/run'
// so they load in workers, never in the page bundle.
export * from './errors.ts';
export * from './limits.ts';
export * from './protocol.ts';
export * from './ranges.ts';
export * from './winansi.ts';
export { measureText } from './measure.ts';
export type { SplitMode } from './ops/split.ts';
export type { QuarterTurn } from './ops/organize.ts';
export type { NumberPosition } from './ops/stamp-ops.ts';
export type { CompressPreset } from './ops/compress.ts';
export type { PageSizeChoice } from './ops/images-to-pdf.ts';
export { pdfToImages, MAX_PIXELS, type PageRenderer, type ImageType } from './ops/pdf-to-images.ts';
export { pictureTurn, type PictureTurn } from './bmff.ts';
export { MAX_IMAGE_PIXELS, sniffImage, type ImageFormat } from './images.ts';
export type { FieldPlace, FieldValue, FormField, PlacedField } from './ops/forms.ts';
export type { SignaturePlacement } from './ops/sign.ts';
export type { EditArgs, EditItem, EditResult, FontFamily, HexColor } from './ops/edit.ts';
export type {
  FractionBox,
  InspectTextResult,
  PageAnnotationBox,
  PageTextInfo,
  TextRun,
  TextRunReason,
} from './ops/inspect-text.ts';
export type { FontRefusal, PreparedFontInfo } from './ops/prepare-font.ts';
export type { CheckReadersResult, ReaderFault } from './ops/check-readers.ts';
export type { HarfBuzzSubset } from './content/harfbuzz.ts';
export type { AnnotationKind } from './content/redact.ts';
export * from './ocr.ts';
export {
  PROOF,
  READ_TWO_WAYS,
  coveredAnnotations,
  renderChecks,
  pixelDifference,
  proofDifference,
  readDrawing,
  drawingDifference,
  inOrder,
  type DrawingTurn,
  type PdfjsDrawingPage,
  readPage,
  type PageReading,
  type PdfjsPage,
  type SeenAnnotation,
  type SeenItem,
} from './proof.ts';
export type { TextLayerPage } from './ops/text-layer.ts';
