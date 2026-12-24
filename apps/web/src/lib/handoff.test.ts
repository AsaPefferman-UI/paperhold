import { afterEach, describe, expect, it } from 'vitest';
import {
  clearHandoff,
  dropIfElsewhere,
  route,
  setHandoff,
  setPicked,
  takeForWorkspace,
  takeHandoff,
} from './handoff.ts';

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

  it('is dropped when the app shows another route before the tool takes it', () => {
    setHandoff(file('a.pdf'), '/organize');
    at('/organize');
    dropIfElsewhere();
    at('/');
    dropIfElsewhere();
    at('/organize');
    expect(takeHandoff()).toBeNull();
  });

  it('treats a trailing slash as the same route', () => {
    expect(route('/protect/')).toBe('/protect');
    expect(route('/')).toBe('/');
    setHandoff(file('a.pdf'), '/sign');
    at('/sign/');
    expect(takeHandoff()?.name).toBe('a.pdf');
  });

  // Only a result is offered back as a download ("The file from the tool before").
  it('keeps files picked from the device apart from a tool’s result', () => {
    at('/workspace');
    setPicked([file('a.pdf'), file('b.pdf')], '/workspace');
    expect(takeHandoff()).toBeNull();
    expect(takeForWorkspace()).toBeNull();
    setPicked([file('a.pdf'), file('b.pdf')], '/workspace');
    expect(takeForWorkspace()?.files.map((f) => f.name)).toEqual(['a.pdf', 'b.pdf']);
    // A tool's result comes marked as one: there is no copy of it on the device.
    const b = file('b.pdf');
    setHandoff(b, '/workspace');
    expect(takeForWorkspace()).toEqual({ files: [b], result: b });
    expect(takeForWorkspace()).toBeNull();
  });
});
