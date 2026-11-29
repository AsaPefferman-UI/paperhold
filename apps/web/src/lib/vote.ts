// The one thing Paperhold ever sends: a thumbs up or down that the user clicks after a tool
// runs. Shared by the page, the Cloudflare Pages Function (functions/api/vote.ts), the preview
// server and the e2e network guard, so all four agree on exactly what a vote may contain.
// Never add anything about the user's file (name, size, content) or their device.
import { TOOLS } from '../tools.ts';

export const VOTE_PATH = '/api/vote';
/** A real vote is about 80 bytes; anything larger is refused. */
export const VOTE_MAX_BYTES = 200;

export const VOTE_ERRORS = [
  'damaged',
  'encrypted',
  'wrong_password',
  'too_large',
  'too_many_pages',
  'timeout',
  'unsupported',
  'invalid_input',
  'internal',
] as const;

export interface Vote {
  /** Tool path, e.g. "/merge". */
  tool: string;
  vote: 'up' | 'down';
  /** App version, e.g. "1.0.1". */
  version: string;
  /** Error code when the vote follows a failure. */
  error?: (typeof VOTE_ERRORS)[number];
}

const KEYS = new Set(['tool', 'vote', 'version', 'error']);

/** The vote if `body` is exactly a valid vote, otherwise null. */
export function parseVote(body: string): Vote | null {
  if (body.length > VOTE_MAX_BYTES) return null;
  let v: unknown;
  try {
    v = JSON.parse(body);
  } catch {
    return null;
  }
  if (typeof v !== 'object' || v === null || Array.isArray(v)) return null;
  const o = v as Record<string, unknown>;
  if (!Object.keys(o).every((k) => KEYS.has(k))) return null;
  if (typeof o.tool !== 'string' || !TOOLS.some((t) => t.path === o.tool)) return null;
  if (o.vote !== 'up' && o.vote !== 'down') return null;
  if (typeof o.version !== 'string' || !/^\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(o.version)) return null;
  if (o.error !== undefined && !VOTE_ERRORS.includes(o.error as Vote['error'] & string))
    return null;
  return {
    tool: o.tool,
    vote: o.vote,
    version: o.version,
    ...(o.error ? { error: o.error as Vote['error'] } : {}),
  };
}
