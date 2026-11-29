import { describe, expect, it } from 'vitest';
import { parseVote } from './vote.ts';

const ok = { tool: '/merge', vote: 'down', version: '1.0.1', error: 'damaged' };

describe('parseVote', () => {
  it('accepts exactly a vote', () => {
    expect(parseVote(JSON.stringify(ok))).toEqual(ok);
    expect(parseVote('{"tool":"/ocr","vote":"up","version":"1.2.3"}')).toEqual({
      tool: '/ocr',
      vote: 'up',
      version: '1.2.3',
    });
  });

  it('refuses anything else', () => {
    for (const bad of [
      '',
      'not json',
      '[]',
      'null',
      JSON.stringify({ ...ok, tool: '/nope' }),
      JSON.stringify({ ...ok, vote: 'maybe' }),
      JSON.stringify({ ...ok, version: 'latest' }),
      JSON.stringify({ ...ok, error: 'cancelled' }),
      JSON.stringify({ ...ok, fileName: 'contract.pdf' }),
      JSON.stringify({ ...ok, tool: `/merge${' '.repeat(300)}` }),
    ]) {
      expect(parseVote(bad), bad.slice(0, 60)).toBeNull();
    }
  });
});
