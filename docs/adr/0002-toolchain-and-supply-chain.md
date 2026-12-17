# 0002: Toolchain versions and supply-chain controls

- Status: accepted
- Date: 2026-11-22

## Decision

- **pnpm 12.29.0** (was 10.34.9; see the amendment below), pinned via `packageManager`. pnpm is
  not installed on the build machine, so it runs through `npx pnpm@12.29.0` or `corepack pnpm`
  (CI uses `pnpm/action-setup` 6.1+, which reads `packageManager`).
- **No install scripts**: `allowBuilds: {}` and `strictDepBuilds: true`. Native pieces
  (rolldown, lightningcss, @napi-rs/canvas) ship prebuilt optional packages and need none.
- **Node engines enforced**: `engineStrict: true` in `pnpm-workspace.yaml`, against the
  `engines` range in `package.json`.
- **minimumReleaseAge 7 days** in `pnpm-workspace.yaml` and in Renovate: fresh releases are where
  hijacked packages land.
- **Exact versions** for every dependency, lockfile committed, `--frozen-lockfile` in CI.
- **TypeScript 6.0.3**, not 7.x: typescript-eslint 8 supports `<6.1`.
- **pdfjs-dist 6.x** (latest). pdf.js 6 has removed its `eval` code path entirely (the
  `isEvalSupported` option no longer exists), and we never load `pdf.sandbox` (no scripting).
  The CSP has no `'unsafe-eval'`, so any eval would be blocked regardless.
- **License allowlist** (`scripts/check-licenses.ts`, run in CI): the STANDARDS list plus three
  permissive licenses equivalent to MIT/BSD found in dev tooling: `0BSD` (tslib), `BlueOak-1.0.0`
  (minimatch) and `Zlib` (pako, dual with MIT).
- GitHub Actions pinned to commit SHAs; Renovate keeps the digests current; CodeQL,
  dependency review, `pnpm audit --audit-level=high`, gitleaks (full history) and Trivy (on the
  self-host image) run in CI. Socket.dev (or similar) is a GitHub App the owner must install;
  it cannot be configured from the repository.

## Consequences

Major-version upgrades arrive as reviewed Renovate PRs. pdf.js updates are grouped and flagged
as security-sensitive so they are reviewed and shipped quickly.

## Amendment (December 2026): pnpm 12

pnpm 10 was chosen because it documented the build-script controls SPEC.md asks for. pnpm 11
replaced `onlyBuiltDependencies` with `allowBuilds` (an empty map: nothing may build) and made
`strictDepBuilds` the default, so an unapproved build script still fails the install. pnpm 11
also stopped reading `.npmrc` except for auth, registry and network settings: its only setting,
`engine-strict`, moved to `engineStrict` in `pnpm-workspace.yaml`, and `.npmrc` is gone.
`minimumReleaseAge` and `overrides` are unchanged; setting `minimumReleaseAge` now also makes
resolution fail when no version is old enough (`minimumReleaseAgeStrict`), and transitive git or
tarball sources are blocked by default. No control is weaker than in pnpm 10. The self-host
image still installs pnpm itself with `npm install -g`, which runs pnpm's own install script and
skips the lockfile and the age gate for pnpm, as it did with pnpm 10.
