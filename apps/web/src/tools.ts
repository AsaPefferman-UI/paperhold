// Tool metadata. Plain data so the build can also read it (per-route HTML titles, sitemap).
export interface ToolMeta {
  path: `/${string}`;
  name: string;
  /** Short label for the tool (its home index icon is in components/ToolIcon.tsx). */
  tab: string;
  /** One sentence, used on the page and as the meta description. */
  description: string;
  /** What the tool accepts, for the file picker. */
  accept: string;
  /** What the user chooses, in words (for /llms.txt and the per-tool Markdown docs). */
  input: string;
  /**
   * Settings a link can pre-fill, e.g. /split?mode=ranges&pages=1-3,4-6. Read once when the page
   * opens (src/lib/params.ts) and documented in /llms.txt and /<tool>.md. Options only: never
   * passwords, file names or anything personal.
   */
  params?: readonly ToolParam[];
  /** The tool's own steps after the file is chosen, for /<tool>.md (default: a generic list). */
  steps?: readonly string[];
  /** What the tool does and does not do, for /<tool>.md. */
  notes?: readonly string[];
}

export type ToolParam = { name: string; description: string } & (
  | { kind: 'choice'; values: readonly string[] }
  | { kind: 'list'; values: readonly string[] }
  | { kind: 'int'; min: number; max: number }
  | { kind: 'pages' }
  | { kind: 'text'; max: number }
);

const PAGES_PARAM = {
  name: 'pages',
  kind: 'pages',
  description: 'Page numbers and ranges, e.g. 1-3,7,10- (empty means every page)',
} as const;

/**
 * The tools a result that is one PDF can be opened in (components/OpenIn.tsx): those that take
 * exactly one PDF. Unlock is left out: only a protected file needs it, and Protect's result is
 * not offered to any tool.
 */
export const OPEN_IN_TOOLS: readonly string[] = [
  '/edit',
  '/organize',
  '/page-numbers',
  '/watermark',
  '/fill-form',
  '/sign',
  '/ocr',
  '/compress',
  '/split',
  '/pdf-to-images',
  '/protect',
];

export const TOOLS: readonly ToolMeta[] = [
  {
    path: '/edit',
    name: 'Edit PDF',
    tab: 'Edit',
    description:
      'Add text, images, shapes and highlights to a PDF, and edit or delete text that is already there.',
    accept: 'application/pdf,.pdf',
    input:
      'One PDF file, then the text you type, images you choose and shapes you place on its pages',
    params: [{ name: 'page', kind: 'int', min: 1, max: 10000, description: 'Page shown first' }],
    steps: [
      'To add something, choose Text, Rectangle, Ellipse, Line, Highlight or Cover, then click the page where it goes, or drag to set its size. With the keyboard, press Enter on the button to put it in the middle of the page. Image asks for a PNG or JPG first.',
      'Type text straight on the page, or in the Text field of the settings. Drag an item to move it, and drag its handles to resize it; with the keyboard, use the arrow keys (Alt with the arrow keys resizes).',
      'To remove or edit text already in the PDF, choose Existing text, pick the text on the page or in the "Text on this page" list, then Remove or Edit text. Shift-click, or drag a box, to pick several pieces; Whole line picks the rest of the line.',
      'To remove a name or number everywhere, choose Existing text, type it in "Find in this PDF", check the list, then Remove all. Each match removes the whole piece of text it is in.',
      'To fill in a form that has no fields, use Tick, Cross, Today’s date and Signature. Signature adds a picture of a drawn, typed or uploaded signature; it is not a certified digital signature.',
      'To work on several items, Shift-click them or tick them in "Items on this page". Duplicate, copy and paste (Ctrl+D, Ctrl+C, Ctrl+V), or Repeat on pages, copy them to other pages.',
      'Choose Result to see the page exactly as it will be saved, then Save edited PDF and download it. Keep editing goes back to your edits; Edit the saved file starts again from the saved copy.',
    ],
    notes: [
      'Removing text takes it out of the page itself. The saved file is read back to check it is gone, and the other pages are searched for copies of the same words.',
      'It does not reach words in pictures (such as scans), embedded graphics, form fields, comments, bookmarks, attachments, the document properties or hidden application data, and the fonts may still hold the letter shapes they used.',
      'A cover box only hides what is under it: covered text can still be selected, copied or found by search, and links and form fields under it still show and work.',
      'Redact area takes out what is under a box: removable text, and links and simple comments (whole), directly; anything else (form fields, comments with pop-up notes or replies, as most sticky notes and highlights made in Acrobat have, attachments) by turning the page into a picture of itself with the box burned in (that page then has no selectable text, links, comments or form fields, and the document loses its accessibility tags). It reaches only that page, and neither removal, redaction nor a cover is certified redaction.',
      'New text uses the standard PDF fonts (Helvetica, Times, Courier): Latin letters, digits and common punctuation only.',
      'Any edit makes an existing digital signature invalid.',
    ],
  },
  {
    path: '/merge',
    name: 'Merge PDFs',
    tab: 'Merge',
    description: 'Combine several PDFs into one file, in the order you choose.',
    accept: 'application/pdf,.pdf',
    input: 'Two or more PDF files',
  },
  {
    path: '/split',
    name: 'Split PDF',
    tab: 'Split',
    description: 'Extract pages or split a PDF into several files by ranges or every few pages.',
    accept: 'application/pdf,.pdf',
    input: 'One PDF file',
    params: [
      {
        name: 'mode',
        kind: 'choice',
        values: ['extract', 'ranges', 'every'],
        description:
          'extract: chosen pages into one PDF; ranges: one PDF per range; every: a new file every N pages',
      },
      {
        ...PAGES_PARAM,
        description:
          'Pages to extract, or the ranges to split into (mode extract or ranges), e.g. 1-3,4-6',
      },
      {
        name: 'every',
        kind: 'int',
        min: 1,
        max: 10000,
        description: 'Pages per file (mode every)',
      },
    ],
  },
  {
    path: '/organize',
    name: 'Organize pages',
    tab: 'Organize',
    description: 'Reorder, rotate and delete pages, with a thumbnail of every page.',
    accept: 'application/pdf,.pdf',
    input: 'One PDF file',
  },
  {
    path: '/page-numbers',
    name: 'Page numbers',
    tab: 'Numbers',
    description: 'Add page numbers in the corner or centre you choose.',
    accept: 'application/pdf,.pdf',
    input: 'One PDF file',
    params: [
      {
        name: 'position',
        kind: 'choice',
        values: [
          'bottom-center',
          'bottom-right',
          'bottom-left',
          'top-center',
          'top-right',
          'top-left',
        ],
        description: 'Where the number goes',
      },
      {
        name: 'format',
        kind: 'choice',
        values: ['{n}', 'Page {n}', '{n} of {total}', 'Page {n} of {total}'],
        description: 'How the number reads ({n} is the page number, {total} the page count)',
      },
      {
        name: 'start',
        kind: 'int',
        min: 0,
        max: 100000,
        description: 'Number on the first numbered page',
      },
      { ...PAGES_PARAM, description: 'Which pages get a number, e.g. 2- to skip a cover' },
    ],
  },
  {
    path: '/watermark',
    name: 'Watermark',
    tab: 'Watermark',
    description: 'Stamp text such as DRAFT or CONFIDENTIAL across your pages.',
    accept: 'application/pdf,.pdf',
    input: 'One PDF file',
    params: [
      { name: 'text', kind: 'text', max: 60, description: 'The watermark text, e.g. DRAFT' },
      {
        name: 'color',
        kind: 'choice',
        values: ['gray', 'red', 'blue'],
        description: 'Text colour',
      },
      { name: 'opacity', kind: 'int', min: 5, max: 100, description: 'Opacity in percent' },
      {
        name: 'angle',
        kind: 'choice',
        values: ['45', '-45', '0'],
        description: 'Direction: 45 rising diagonal, -45 falling diagonal, 0 horizontal',
      },
      PAGES_PARAM,
    ],
  },
  {
    path: '/compress',
    name: 'Compress PDF',
    tab: 'Compress',
    description: 'Make a PDF smaller by re-encoding its images, with three quality levels.',
    accept: 'application/pdf,.pdf',
    input: 'One PDF file',
    params: [
      {
        name: 'level',
        kind: 'choice',
        values: ['high', 'balanced', 'smallest'],
        description: 'high quality, balanced, or smallest file',
      },
    ],
  },
  {
    path: '/images-to-pdf',
    name: 'Images to PDF',
    tab: 'Images to PDF',
    description: 'Turn JPG, PNG, HEIC (iPhone) and other images into one PDF.',
    accept: 'image/*,.heic,.heif,.avif',
    input: 'One or more images: JPG, PNG, HEIC/HEIF (iPhone), AVIF, WebP, GIF or BMP',
    params: [
      {
        name: 'size',
        kind: 'choice',
        values: ['fit', 'a4', 'letter'],
        description: 'Page size: fit each image, A4, or US Letter',
      },
      {
        name: 'margin',
        kind: 'choice',
        values: ['yes', 'no'],
        description: 'White margin around each image (A4 and Letter)',
      },
    ],
  },
  {
    path: '/pdf-to-images',
    name: 'PDF to images',
    tab: 'PDF to images',
    description: 'Save each page of a PDF as a PNG or JPG image.',
    accept: 'application/pdf,.pdf',
    input: 'One PDF file',
    params: [
      { name: 'format', kind: 'choice', values: ['png', 'jpeg'], description: 'Image format' },
      {
        name: 'dpi',
        kind: 'choice',
        values: ['72', '150', '300'],
        description: 'Resolution: 72 screen, 150 standard, 300 print',
      },
      PAGES_PARAM,
    ],
  },
  {
    path: '/fill-form',
    name: 'Fill form',
    tab: 'Fill form',
    description: 'Fill in a PDF form and optionally flatten it so the answers cannot be changed.',
    accept: 'application/pdf,.pdf',
    input: 'One PDF with form fields',
    params: [
      {
        name: 'flatten',
        kind: 'choice',
        values: ['yes', 'no'],
        description: 'Flatten so the answers can no longer be changed',
      },
    ],
  },
  {
    path: '/sign',
    name: 'Sign',
    tab: 'Sign',
    description:
      'Draw, type or upload your signature and place it on the page (a visual signature).',
    accept: 'application/pdf,.pdf',
    input: 'One PDF file, plus a signature you draw, type or upload',
  },
  {
    path: '/protect',
    name: 'Protect PDF',
    tab: 'Protect',
    description: 'Add a password to a PDF with AES-256 encryption.',
    accept: 'application/pdf,.pdf',
    input: 'One PDF file and a password you type (never pre-filled from a link)',
  },
  {
    path: '/unlock',
    name: 'Unlock PDF',
    tab: 'Unlock',
    description: 'Remove the password from a PDF you can open.',
    accept: 'application/pdf,.pdf',
    input: 'One password-protected PDF and its password',
  },
  {
    path: '/ocr',
    name: 'OCR: make searchable',
    tab: 'OCR',
    description: 'Recognise the text in a scanned PDF so you can search, select and copy it.',
    accept: 'application/pdf,.pdf',
    input: 'One scanned PDF',
    params: [
      {
        name: 'lang',
        kind: 'list',
        values: ['eng', 'deu', 'fra', 'spa'],
        description:
          'Languages in the document, comma-separated: eng English, deu German, fra French, spa Spanish',
      },
    ],
  },
];

/** How tools are grouped, on the home index and in the header menus. Every tool is in one group. */
export interface ToolGroup {
  title: string;
  /** Label on the header's folder tab. */
  tab: string;
  tools: readonly ToolMeta[];
}

const group = (title: string, tab: string, paths: readonly ToolMeta['path'][]): ToolGroup => ({
  title,
  tab,
  tools: paths.map((p) => {
    const tool = TOOLS.find((t) => t.path === p);
    if (!tool) throw new Error(`Unknown tool in group ${title}: ${p}`);
    return tool;
  }),
});

export const TOOL_GROUPS: readonly ToolGroup[] = [
  group('Edit', 'Edit', ['/edit']),
  group('Arrange', 'Arrange', ['/merge', '/split', '/organize', '/page-numbers', '/watermark']),
  group('Convert', 'Convert', ['/compress', '/images-to-pdf', '/pdf-to-images', '/ocr']),
  group('Sign and secure', 'Sign & secure', ['/fill-form', '/sign', '/protect', '/unlock']),
];

/** Non-tool pages with their own route, title, and description (for SEO and the sitemap). */
export interface PageMeta {
  path: `/${string}`;
  /** Page title; the site name is appended (the home page uses the tagline instead). */
  name: string;
  description: string;
}

export const PAGES: readonly PageMeta[] = [
  {
    path: '/',
    name: 'Free PDF tools that never upload your files',
    description:
      'Merge, split, compress, convert, sign and OCR PDFs in your browser. Your files never leave your device.',
  },
  {
    path: '/workspace',
    name: 'Workspace: use several tools on one PDF',
    description:
      'Open a PDF once, then organize, number, watermark and compress it without opening it again. Undo any step.',
  },
  {
    path: '/privacy',
    name: 'How to verify we never upload your files',
    description:
      'Check for yourself, in two minutes, that no file you open here is ever sent anywhere.',
  },
];

/** Slug for per-route assets such as Open Graph images. */
export const slugOf = (path: string) => (path === '/' ? 'home' : path.slice(1));
