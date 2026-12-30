# 0004: HEIC/HEIF decoding with libheif-js (LGPL-3.0), self-hosted WASM

- Status: accepted
- Date: 2026-11-23

## Context

SPEC.md asks for HEIC support in Images to PDF via a WASM decoder. Only Safari decodes HEIC
natively. Candidates on npm: `heic2any` (MIT, unmaintained since 2023, bundles an old libheif
build), `heic-decode` (ISC wrapper around libheif-js), `libheif-js` (LGPL-3.0, Emscripten build
of libheif 1.2x with libde265 for HEVC, maintained).

## Decision

Use `libheif-js` directly, loading `libheif-wasm/libheif.js` (91 KB) lazily in the ops worker
and fetching `libheif.wasm` (1.46 MB, 490 KB gzipped) from our own origin as a Vite asset, only
when the user adds a HEIC/HEIF file. It contains no `eval`; the CSP's `'wasm-unsafe-eval'`
is enough. Decoding is capped at 100 megapixels.

LGPL-3.0 is on the licence allowlist and compatible with AGPL-3.0. We ship the library
unmodified as a separate, replaceable WASM file and JS loader, and list it in
`THIRD_PARTY_NOTICES.md`.

## Consequences

- One more parser on the attack surface (libde265). It runs in the ops worker under the
  same timeout/terminate rules and CSP as every other op.
- No HEVC sample can be generated (the build has no HEVC encoder), so the HEVC path needs a
  licence-clean sample from the owner to be covered by an automated test.

## Addendum (2026-12-15): colour profiles

libheif-js returns raw RGB and ignores the image's colour profile, and iPhone HEICs carry a
Display P3 ICC profile (`colr` box, type `prof`). Read as sRGB, those pixels look dull.
`packages/core/src/icc.ts` reads the profile from the HEIF container itself (the primary item's
`colr` property, or the first `dimg` tile's when a grid has none), and from JPEG APP2 and PNG
`iCCP`. Images to PDF attaches it to the image as `/ICCBased` (with the device space as
`/Alternate`), one shared stream per distinct profile. Viewers then colour-manage the image.

- Chosen over converting P3 to sRGB in the worker: no gamut clipping, no per-pixel work, and
  the same code fixes JPEG and PNG, which reach the PDF without passing through a canvas.
- Profiles are only attached when valid (header, `acsp`, tag table in bounds, at most 1 MiB, a
  PNG `iCCP` inflated in pieces that stop at that cap), of a class and version PDF allows
  (input, display, output or colour space; ICC v2 to v4), RGB or grey, and matching the image's components. Matrix profiles with sRGB primaries are
  skipped, so sRGB and profile-less images are unchanged.
- The parser is ours, not libheif's `heif_image_handle_get_raw_color_profile`, which libheif-js
  exposes only as a raw export on a private handle. Ours runs in core and is unit-tested
  without WASM.
- Not handled: `nclx`-only colour, which would need a generated profile, and
  HDR (PQ/HLG) transfer functions.

## Addendum (2026-12-29): AVIF is the browser's

This record used to say that libheif-js also decodes AVIF, with dav1d. It doesn't: the build has
no AV1 decoder, so every AVIF file ended in an error. AVIF now goes to the browser's own decoder
(`createImageBitmap`), as WebP, GIF and BMP do. Current Chrome, Edge, Firefox and Safari have one.

- Browsers don't agree on what `createImageBitmap` does with an AVIF. Chromium turns it upright
  (`irot`, `imir`) and converts it from its ICC profile to sRGB. Playwright's
  WebKit on Linux leaves out the turn, and Firefox the profile when its colour management is off,
  as Playwright ships it. Firefox can also convert to the screen's colours instead of sRGB. So the worker first decodes a tiny sample
  (`worker/avif.ts`) to see what this browser does, then does the rest: it turns the picture in
  the canvas, and core attaches the profile as for HEIC. Never both, which would be wrong twice.
- The picture is stored as a JPEG on white, as HEIC photos are. As a PNG, a 12-megapixel photo of
  1.3 MB grew to 15 MB.
- The size the file claims is checked before decoding. A file can lie: Chromium decodes the real
  picture and reports the claimed size. There the browser's own limits apply, and the worker's
  timeout.
- A browser without AV1 gives an error that says so. Chosen over shipping a second decoder, which
  would add another parser and download for browsers that are already rare.
- The HEVC path has an automated test after all: `fixtures/photos/four-colours.heic` was made with
  the encoder in Windows.
