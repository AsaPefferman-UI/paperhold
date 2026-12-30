import { readFileSync } from 'node:fs';
import { PdfToolsError, type CanvasCall } from '@pdf-tools/core';
import { describe, expect, it } from 'vitest';
import { avifDecoder } from './avif.ts';

const photo = new Uint8Array(
  readFileSync(
    new URL('../../../../packages/core/fixtures/photos/p3-turned.avif', import.meta.url),
  ),
);
const JPEG = new Uint8Array([0xff, 0xd8, 0xff]);

/** A browser that answers the sample with these numbers. */
function browser(sample: number[] | Error, picture: Uint8Array | Error = JPEG) {
  const calls: CanvasCall[] = [];
  const canvas = async (call: CanvasCall) => {
    calls.push(call);
    const answer = call.method === 'sample' ? sample : picture;
    if (answer instanceof Error) throw answer;
    return new Uint8Array(answer);
  };
  return { calls, canvas };
}
const unreadable = new PdfToolsError('unsupported', 'This browser cannot read this kind of image.');

describe('avifDecoder', () => {
  it('does only what the browser leaves undone, and asks it once', async () => {
    for (const [name, sample, turned, converted] of [
      ['does both', [16, 32, 0, 186, 19], true, true],
      ['no profile', [16, 32, 38, 181, 59], true, false],
      ['no turn', [32, 16, 0, 186, 19], false, true],
      ['neither', [32, 16, 38, 181, 59], false, false],
    ] as const) {
      const { calls, canvas } = browser([...sample]);
      const decode = avifDecoder(canvas, 0.92);
      expect(await decode(photo), name).toEqual({ bytes: JPEG, format: 'jpeg', converted });
      const { turn } = calls[1] as Extract<CanvasCall, { method: 'decodeToJpeg' }>;
      expect(turn, name).toEqual(turned ? undefined : { quarters: 3 });
      await decode(photo);
      expect(calls.map((c) => c.method)).toEqual(['sample', 'decodeToJpeg', 'decodeToJpeg']);
    }
  });

  it('tells a browser without AVIF from a damaged photo', async () => {
    await expect(avifDecoder(browser(unreadable).canvas, 0.92)(photo)).rejects.toMatchObject({
      code: 'unsupported',
      message: 'This browser cannot read AVIF images.',
    });
    const { canvas } = browser([16, 32, 0, 186, 19], unreadable);
    await expect(avifDecoder(canvas, 0.92)(photo)).rejects.toMatchObject({ code: 'damaged' });
  });
});
