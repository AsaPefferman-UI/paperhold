import { describe, expect, it } from 'vitest';
import { failedFile, isPdf, moveItem, pickFiles, shortName } from './files.ts';

const fakeFile = (name: string, size: number, type = 'application/pdf') =>
  ({ name, size, type }) as File;

describe('pickFiles', () => {
  it('accepts, warns on large files, and refuses oversized or wrong types', () => {
    const { picked, refused } = pickFiles(
      [
        fakeFile('a.pdf', 10),
        fakeFile('big.pdf', 300 * 1024 ** 2),
        fakeFile('huge.pdf', 2 * 1024 ** 3),
        fakeFile('x.txt', 1, 'text/plain'),
      ],
      isPdf,
    );
    expect(picked.map((p) => [p.file.name, p.size])).toEqual([
      ['a.pdf', 'ok'],
      ['big.pdf', 'warn'],
    ]);
    expect(refused).toHaveLength(2);
    expect(refused[0]).toMatch(/^huge\.pdf: .*limit/);
    expect(refused[1]).toMatch(/^x\.txt/);
    expect(new Set(picked.map((p) => p.id)).size).toBe(2);
  });

  it('recognises PDFs by type or extension', () => {
    expect(isPdf(fakeFile('A.PDF', 1, ''))).toBe(true);
    expect(isPdf(fakeFile('a.png', 1, 'image/png'))).toBe(false);
  });
});

describe('shortName', () => {
  it('keeps names up to the limit, and the start and ending of longer ones', () => {
    const most = `${'a'.repeat(28)}.pdf`;
    expect(shortName(most)).toBe(most);
    expect(shortName(`${'a'.repeat(200)}-page 12.pdf`)).toBe(`${'a'.repeat(19)}…-page 12.pdf`);
    // Cut between code points: never half an emoji's surrogate pair.
    expect(shortName('😀'.repeat(60))).toBe(`${'😀'.repeat(19)}…${'😀'.repeat(12)}`);
  });

  it('is used in messages only where asked for', () => {
    const long = [fakeFile(`${'a'.repeat(100)}.txt`, 1, 'text/plain')];
    expect(pickFiles(long, isPdf).refused[0]).toContain('a'.repeat(100));
    expect(pickFiles(long, isPdf, shortName).refused[0]).toMatch(/^a{19}…a{8}\.txt: /);
  });
});

describe('moveItem', () => {
  it('moves within bounds and ignores out-of-range targets', () => {
    expect(moveItem(['a', 'b', 'c'], 0, 2)).toEqual(['b', 'c', 'a']);
    expect(moveItem(['a', 'b', 'c'], 2, 0)).toEqual(['c', 'a', 'b']);
    expect(moveItem(['a', 'b'], 0, -1)).toEqual(['a', 'b']);
    expect(moveItem(['a', 'b'], 1, 2)).toEqual(['a', 'b']);
  });
});

describe('failedFile', () => {
  const { picked } = pickFiles(
    [fakeFile('a.pdf', 1), fakeFile('data.pdf', 1), fakeFile('my a.pdf', 1)],
    isPdf,
  );

  it('finds the file an error starts with, and the reason after its name', () => {
    expect(failedFile(picked, 'data.pdf: This file is not a PDF.')).toEqual({
      id: picked[1]!.id,
      reason: 'This file is not a PDF.',
    });
  });

  it('prefers the longest name, and ignores a name that is only part of another', () => {
    expect(failedFile(picked, 'my a.pdf: Damaged.')?.id).toBe(picked[2]!.id);
    expect(failedFile(picked, 'ta.pdf: Damaged.')).toBeUndefined();
  });

  it('marks nothing when two picked files share the name the error starts with', () => {
    const dup = pickFiles(
      [fakeFile('scan.pdf', 1), fakeFile('scan.pdf', 1, ''), fakeFile('other.pdf', 1)],
      isPdf,
    ).picked;
    expect(dup).toHaveLength(3);
    expect(failedFile(dup, 'scan.pdf: This file is not a PDF.')).toBeUndefined();
    // A unique name in the same list is still marked.
    expect(failedFile(dup, 'other.pdf: Damaged.')?.id).toBe(dup[2]!.id);
  });

  it('is undefined when the error names no file', () => {
    expect(failedFile(picked, 'Something went wrong while processing this file.')).toBeUndefined();
  });
});
