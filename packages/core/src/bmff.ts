// Boxes of the ISO base media file format, the container of HEIC and AVIF images.

interface Box {
  type: string;
  /** Payload, after the size and type. */
  body: Uint8Array;
}

/** The boxes in `b`, up to the first damaged one. */
export function* boxes(b: Uint8Array): Generator<Box> {
  const v = new DataView(b.buffer, b.byteOffset, b.byteLength);
  let o = 0;
  while (o + 8 <= b.length) {
    let size = v.getUint32(o);
    let header = 8;
    if (size === 1) {
      if (o + 16 > b.length || v.getUint32(o + 8) !== 0) return; // over 4 GB: not ours to read
      size = v.getUint32(o + 12);
      header = 16;
    } else if (size === 0) size = b.length - o;
    if (size < header || o + size > b.length) return;
    yield {
      type: String.fromCharCode(...b.subarray(o + 4, o + 8)),
      body: b.subarray(o + header, o + size),
    };
    o += size;
  }
}

/** The contents of the first box of this type. */
export function child(b: Uint8Array, type: string): Uint8Array | undefined {
  for (const box of boxes(b)) if (box.type === type) return box.body;
  return undefined;
}

/** The largest area any picture or tile in a HEIC or AVIF file claims, from its `ispe` boxes. */
export function largestPicture(b: Uint8Array): number | undefined {
  const meta = child(b, 'meta');
  const iprp = meta && child(meta.subarray(4), 'iprp'); // after the version and flags
  const ipco = iprp && child(iprp, 'ipco');
  let max: number | undefined;
  for (const { type, body } of ipco ? boxes(ipco) : []) {
    if (type !== 'ispe' || body.length < 12) continue;
    const v = new DataView(body.buffer, body.byteOffset, body.byteLength);
    max = Math.max(max ?? 0, v.getUint32(4) * v.getUint32(8));
  }
  return max;
}
