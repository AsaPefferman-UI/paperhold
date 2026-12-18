Inputs found by `pnpm fuzz` that made an operation hang or fail untyped. Each is a mutated copy of a synthetic
corpus file (same licence as the project). `test/fuzz-regressions.test.ts` checks that every
op now finishes quickly with a typed error.

- `xref-huge-field-width.pdf`: xref stream with `/W [1 2 999999999]` (pdf-lib spun on it).
- `png-truncated-idat.png`: PNG whose IDAT chunk claims more bytes than the file has (pdf-lib's
  PNG decoder spun on it).
- `gif-huge-frame.gif`: 1×1 GIF whose frame descriptor claims 4306×105174 pixels. Decoders
  allocated the full ~450-megapixel canvas before the size check ran (nightly fuzz, Dec 2026).
- `xref-huge-size-merge.pdf`, `xref-huge-size-unlock.pdf`: xref stream with `/Size 999999999`
  and no `/Index`, so pdf-lib walked a billion entries (about 8 s locally, over the CI budget)
  before failing.
- `xref-negative-width.pdf`: xref stream with `/W [1 -1 2147483648]`; the negative width put
  pdf-lib's parser in an endless loop (Fill form's inspection never finished).
- `remove-content-under-junk-key.pdf`: another page refers to page 1's content stream under an
  unknown key (`/Contents8`). Removing text from page 1 left the old stream in the file, and only
  the save-time verification caught it, as `internal` (nightly fuzz, Dec 9 2026).
- `remove-content-as-font.pdf`: page 1's font entry `/F1` is its own content stream. Same failure.
- `picture-no-mediabox.pdf`: page 1 has no usable MediaBox. The fuzz harness's own read of the
  page size threw a plain pdf-lib Error before the op ran (nightly fuzz, Dec 10 2026); the op
  itself refuses the file as `damaged`.
- `xref-width-nul-delimiter.pdf`: xref stream with `/W [ 999999999 2 2` and a NUL byte before
  `]`. NUL is PDF whitespace, so pdf-lib read the absurd width and spun, but the preflight's
  pattern only allowed `\s` and missed it (nightly fuzz, Dec 18 2026, Edit's text inspection).
