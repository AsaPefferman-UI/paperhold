import { describe, expect, it } from 'vitest';
import { type Draft, isDraft, KEEP_DAYS } from './drafts.ts';

const NOW = Date.UTC(2026, 11, 13);
const DAY = 24 * 60 * 60 * 1000;

const draft = (over: Partial<Record<keyof Draft, unknown>> = {}): Record<string, unknown> => ({
  v: 1,
  hash: 'ab'.repeat(32),
  at: NOW - DAY,
  pageCount: 3,
  items: [
    { id: 1, page: 0, kind: 'text', x: 0.1, y: 0.1, text: 'Hi' },
    { id: 4, page: 2, kind: 'image', x: 0.1, y: 0.1, width: 0.2, height: 0.2, image: 1 },
  ],
  images: [null, { type: 'image/png', bytes: new ArrayBuffer(8), aspect: 1.5 }],
  ...over,
});

describe('kept edits (drafts)', () => {
  it('accepts a draft for the same page count, written within KEEP_DAYS', () => {
    expect(isDraft(draft(), 3, NOW)).toBe(true);
    expect(isDraft(draft({ at: NOW - KEEP_DAYS * DAY + 1 }), 3, NOW)).toBe(true);
  });

  it('refuses one past KEEP_DAYS, or for a file with another page count', () => {
    expect(isDraft(draft({ at: NOW - KEEP_DAYS * DAY - 1 }), 3, NOW)).toBe(false);
    expect(isDraft(draft(), 4, NOW)).toBe(false);
  });

  it('refuses items the editor could not show', () => {
    const items = (extra: Record<string, unknown>) =>
      draft({ items: [{ id: 1, page: 0, kind: 'text', ...extra }] });
    expect(isDraft(items({ page: 3 }), 3, NOW)).toBe(false);
    expect(isDraft(items({ kind: 'redactPage' }), 3, NOW)).toBe(false);
    expect(isDraft(items({ id: 0 }), 3, NOW)).toBe(false);
    expect(isDraft(items({ id: 1.5 }), 3, NOW)).toBe(false);
    expect(
      isDraft(
        draft({
          items: [
            { id: 1, page: 0, kind: 'text' },
            { id: 1, page: 1, kind: 'text' },
          ],
        }),
        3,
        NOW,
      ),
    ).toBe(false);
    expect(isDraft(draft({ items: [] }), 3, NOW)).toBe(false);
  });

  it('refuses an image item without its image, or an image of another type', () => {
    expect(isDraft(draft({ images: [null, null] }), 3, NOW)).toBe(false);
    expect(
      isDraft(
        draft({ images: [null, { type: 'image/svg+xml', bytes: new ArrayBuffer(8), aspect: 1 }] }),
        3,
        NOW,
      ),
    ).toBe(false);
    expect(
      isDraft(
        draft({ images: [null, { type: 'image/png', bytes: new ArrayBuffer(8), aspect: 0 }] }),
        3,
        NOW,
      ),
    ).toBe(false);
  });

  it('refuses anything that is not a draft', () => {
    expect(isDraft(null, 3, NOW)).toBe(false);
    expect(isDraft('x', 3, NOW)).toBe(false);
    expect(isDraft(draft({ v: 2 }), 3, NOW)).toBe(false);
  });
});
