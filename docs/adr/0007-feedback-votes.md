# 0007: Feedback votes (the one thing the site sends)

- Status: accepted
- Date: 2026-11-29

## Context

Paperhold has no analytics or telemetry (ADR 0006), so the maintainer cannot tell whether a tool
works for real people or quietly broke in a new release. People rarely file issues on their own.

## Decision

After a tool finishes, and on its error panel, show a quiet thumbs up / down
(`apps/web/src/components/Feedback.tsx`). After a success it is asked once per tool and version;
after a failure it is always offered (except for cancels and mistyped passwords).

1. **Nothing is sent without a click.** A click POSTs exactly `{tool, vote, version, error?}` to
   `/api/vote` on the same origin, so the CSP stays `connect-src 'self'`.
2. **One validator** (`apps/web/src/lib/vote.ts`) is shared by the page, the Cloudflare Pages
   Function (`functions/api/vote.ts`), the preview server and the e2e network guard: fixed tool
   list, `up`/`down`, digits-only version, a fixed list of error codes, under 200 bytes, and no
   other keys. Never add a field that could describe the user's file or device.
3. **Aggregate storage only.** D1 (`paperhold-votes`, schema in `migrations/0001_votes.sql`)
   keeps daily totals per tool, version, vote and error. No IP, user agent or timestamp.
   Read them in the Cloudflare dashboard (D1 → paperhold-votes → Console):
   `SELECT tool, version, vote, error, SUM(n) FROM votes GROUP BY 1,2,3,4 ORDER BY 1;`
4. **Reports stay in the user's hands.** Thumbs down offers a pre-filled GitHub issue or email to
   the `feedback` contact; the user reads, edits and sends it.
5. **Tests.** The network guard still fails every non-GET request except a valid vote, and a
   self-test proves a vote with any extra field fails. `_routes.json` limits the Function to
   `/api/*`, so every other path stays a static file.

## Alternatives rejected

- Links only (no counts): nearly nobody reports, so breakage would go unnoticed.
- Third-party feedback widgets: need a looser CSP and send data elsewhere.
- Automatic error reporting: sends data without consent, against the core promise.

## Consequences

The privacy story becomes "the only thing this site ever sends is a vote you click", still
checkable in DevTools and in the tests. Self-hosted copies have no endpoint; their buttons fail
silently. The deploy job now checks out `functions/` and `wrangler.toml` (sparse, no install).
