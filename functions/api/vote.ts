// Cloudflare Pages Function: POST /api/vote. The only endpoint Paperhold has.
// Stores daily totals per tool, version and vote; never the request's IP, user agent or time.
// Self-hosted copies have no endpoint: the page ignores the failed request.
import { parseVote, VOTE_MAX_BYTES } from '../../apps/web/src/lib/vote.ts';

interface D1Database {
  prepare(query: string): { bind(...values: unknown[]): { run(): Promise<unknown> } };
}

interface Context {
  request: Request;
  env: { VOTES?: D1Database };
}

const reply = (status: number) =>
  new Response(null, { status, headers: { 'Cache-Control': 'no-store' } });

export async function onRequestPost({ request, env }: Context): Promise<Response> {
  if (Number(request.headers.get('content-length') ?? 0) > VOTE_MAX_BYTES) return reply(413);
  const vote = parseVote(await request.text());
  if (!vote) return reply(400);
  await env.VOTES?.prepare(
    `INSERT INTO votes (day, tool, version, vote, error, n)
     VALUES (date('now'), ?1, ?2, ?3, ?4, 1)
     ON CONFLICT (day, tool, version, vote, error) DO UPDATE SET n = n + 1`,
  )
    .bind(vote.tool, vote.version, vote.vote, vote.error ?? '')
    .run();
  return reply(204);
}
