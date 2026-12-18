import { afterEach, describe, expect, it } from 'vitest';
import { clearHandoff, setHandoff, takeHandoff } from './handoff.ts';

const at = (pathname: string) => {
  (globalThis as { window?: unknown }).window = { location: { pathname } };
};
const file = (name: string) => new File(['%PDF-1.7'], name, { type: 'application/pdf' });

afterEach(() => {
  clearHandoff();
  delete (globalThis as { window?: unknown }).window;
});

describe('handoff', () => {
  it('gives the file to the tool it was meant for, once', () => {
    setHandoff(file('a.pdf'), '/organize');
    at('/organize');
    expect(takeHandoff()?.name).toBe('a.pdf');
    expect(takeHandoff()).toBeNull();
  });

  it('never gives it to another page, and is gone after that page looked', () => {
    setHandoff(file('a.pdf'), '/organize');
    at('/watermark');
    expect(takeHandoff()).toBeNull();
    at('/organize');
    expect(takeHandoff()).toBeNull();
  });

  it('holds only the latest file, and can be cleared', () => {
    setHandoff(file('a.pdf'), '/sign');
    setHandoff(file('b.pdf'), '/sign');
    at('/sign');
    expect(takeHandoff()?.name).toBe('b.pdf');
    setHandoff(file('c.pdf'), '/sign');
    clearHandoff();
    expect(takeHandoff()).toBeNull();
  });
});
