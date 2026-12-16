Files from the second independent review of the 1.6.1 fix (PR #61), written by
`packages/core/test/ref-generation-review2.test.ts`: pdf.js shows the secret at the top of page 1,
pdf-lib reads a page with it at the bottom. `edit.spec.ts` checks that the editor refuses each.
