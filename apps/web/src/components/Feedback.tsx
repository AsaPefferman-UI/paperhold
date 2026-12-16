// Thumbs up / down after a tool runs. Paperhold has no tracking, so this is how the maintainer
// learns a tool works or broke. Nothing is sent until the user clicks, and a click sends only
// the vote (tool, up or down, app version, error code): see src/lib/vote.ts and /privacy.
import type { ErrorCode } from '@pdf-tools/core';
import { useState } from 'react';
import { SITE } from '../site.ts';
import { TOOLS } from '../tools.ts';
import { VOTE_ERRORS, VOTE_PATH, type Vote } from '../lib/vote.ts';
import { Icon } from './Icon.tsx';
import './Feedback.css';

const storageKey = (tool: string) => `paperhold:voted:${tool}:${__APP_VERSION__}`;

const remembered = (tool: string) => {
  try {
    return localStorage.getItem(storageKey(tool)) !== null;
  } catch {
    return false;
  }
};

function send(vote: Vote) {
  try {
    localStorage.setItem(storageKey(vote.tool), vote.vote);
  } catch {
    // Private mode: the question may come back next time, which is fine.
  }
  // Fire and forget. Self-hosted copies have no endpoint; a failure changes nothing for the user.
  fetch(VOTE_PATH, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(vote),
    keepalive: true,
  }).catch(() => {});
}

function reportLinks(tool: string, name: string, error?: string) {
  const subject = `${name}: problem report (v${__APP_VERSION__})`;
  const body = [
    `Tool: ${name} (${tool})`,
    `Version: ${__APP_VERSION__}`,
    ...(error ? [`Error: ${error}`] : []),
    `Browser: ${navigator.userAgent}`,
    '',
    'What happened, and what did you expect?',
    '',
    "(Please don't attach your file unless you're happy for it to be public.)",
  ].join('\n');
  const q = (o: Record<string, string>) => new URLSearchParams(o).toString().replace(/\+/g, '%20');
  return {
    issue: `${SITE.repoUrl}/issues/new?${q({ title: subject, body })}`,
    email: `mailto:${SITE.contact.feedback}?${q({ subject, body })}`,
  };
}

/** Shown after a tool finishes (`error` unset) or fails (`error` set). */
export function Feedback({ error }: { error?: ErrorCode }) {
  const tool = TOOLS.find((t) => t.path === globalThis.location?.pathname.replace(/\/+$/, ''));
  const [voted, setVoted] = useState<Vote['vote'] | null>(null);
  // A cancel or a mistyped password is not a fault worth reporting.
  if (!tool || error === 'cancelled' || error === 'wrong_password') return null;
  // After a success, ask once per tool and version. After a failure, always offer to report it.
  if (!error && voted === null && remembered(tool.path)) return null;

  const errorCode = VOTE_ERRORS.find((e) => e === error);
  const vote = (v: Vote['vote']) => {
    setVoted(v);
    send({
      tool: tool.path,
      vote: v,
      version: __APP_VERSION__,
      ...(errorCode ? { error: errorCode } : {}),
    });
  };
  const links = reportLinks(tool.path, tool.name, errorCode);

  return (
    <aside className="feedback stack" aria-label="Feedback">
      {voted === null ? (
        <>
          <p className="feedback-ask">
            {error ? (
              <>
                <strong>Something went wrong?</strong> There's no tracking here, so we only find out
                if you tell us.
              </>
            ) : (
              <>
                <strong>No tracking runs here</strong>, so the only way we know this tool works is
                if you tell us.
              </>
            )}
          </p>
          <div className="cluster">
            {!error && (
              <button type="button" className="button button-quiet" onClick={() => vote('up')}>
                <Icon name="thumbUp" /> It worked
              </button>
            )}
            <button type="button" className="button button-quiet" onClick={() => vote('down')}>
              <Icon name="thumbDown" /> {error ? 'Report this problem' : "Something's wrong"}
            </button>
          </div>
          <p className="feedback-note">
            A click sends only the tool name, your vote and the app version
            {error ? ' and error type' : ''}. Nothing about your file.{' '}
            <a href="/privacy#feedback">Details</a>
          </p>
        </>
      ) : voted === 'up' ? (
        <p className="feedback-thanks" role="status">
          Thank you! If Paperhold helped, a <a href={SITE.repoUrl}>star on GitHub</a> helps others
          find it.
        </p>
      ) : (
        <div className="stack" role="status">
          <p className="feedback-thanks">
            Thanks, that's counted. Can you tell us what happened? It takes a minute and helps us
            fix it.
          </p>
          <div className="cluster">
            <a className="button button-quiet" href={links.issue} target="_blank" rel="noreferrer">
              Open a GitHub issue
            </a>
            <a className="button button-quiet" href={links.email}>
              Email {SITE.contact.feedback}
            </a>
          </div>
          <p className="feedback-note">
            Both open pre-filled so you can read and edit everything before sending. Please don't
            attach your file unless you're happy to share it.
          </p>
        </div>
      )}
    </aside>
  );
}
