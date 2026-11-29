import { describe, expect, it } from 'vitest';
import { TOOLS, type ToolMeta } from '../tools.ts';
import { urlParam, validParam } from './params.ts';

const tool = (path: string) => TOOLS.find((t) => t.path === path) as ToolMeta;

describe('urlParam', () => {
  it('reads declared, valid settings', () => {
    const split = tool('/split');
    expect(urlParam(split, 'mode', '?mode=ranges&pages=1-3,4-6')).toBe('ranges');
    expect(urlParam(split, 'pages', '?mode=ranges&pages=1-3,4-6')).toBe('1-3,4-6');
    expect(urlParam(tool('/ocr'), 'lang', '?lang=eng,deu')).toBe('eng,deu');
    expect(urlParam(tool('/watermark'), 'text', '?text=DRAFT%20COPY')).toBe('DRAFT COPY');
    expect(urlParam(tool('/watermark'), 'angle', '?angle=-45')).toBe('-45');
  });

  it('ignores missing or invalid values', () => {
    const split = tool('/split');
    expect(urlParam(split, 'mode', '')).toBeUndefined();
    expect(urlParam(split, 'mode', '?mode=delete')).toBeUndefined();
    expect(urlParam(split, 'every', '?every=0')).toBeUndefined();
    expect(urlParam(split, 'every', '?every=1e3')).toBeUndefined();
    expect(urlParam(split, 'pages', '?pages=<script>')).toBeUndefined();
    expect(urlParam(tool('/ocr'), 'lang', '?lang=eng,xxx')).toBeUndefined();
    expect(urlParam(tool('/watermark'), 'text', `?text=${'A'.repeat(61)}`)).toBeUndefined();
    expect(urlParam(tool('/watermark'), 'text', '?text=a%0Ab')).toBeUndefined();
  });

  it('refuses parameters a tool does not declare', () => {
    expect(() => urlParam(tool('/protect'), 'password', '?password=x')).toThrow();
  });
});

describe('declared parameters', () => {
  it('never include anything secret, and every example default is valid', () => {
    for (const t of TOOLS) {
      for (const p of t.params ?? []) {
        expect(p.name, t.path).not.toMatch(/pass|secret|token|name|email/i);
        if (p.kind === 'choice' || p.kind === 'list')
          for (const v of p.values) expect(validParam(p, v), `${t.path} ${p.name}=${v}`).toBe(true);
      }
    }
    expect(tool('/protect').params).toBeUndefined();
    expect(tool('/unlock').params).toBeUndefined();
  });
});
