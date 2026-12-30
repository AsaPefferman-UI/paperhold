// Boxes of the ISO base media file format, the container of HEIC and AVIF images.

const view = (b: Uint8Array) => new DataView(b.buffer, b.byteOffset, b.byteLength);

interface Box {
  type: string;
  /** Payload, after the size and type. */
  body: Uint8Array;
}

/** The boxes in `b`, up to the first damaged one. */
export function* boxes(b: Uint8Array): Generator<Box> {
  const v = view(b);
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

/** Properties of the primary picture, and of its first tile if it is made of tiles. */
export function pictureProperties(b: Uint8Array): { own: Box[]; tile: Box[] } {
  const none = { own: [], tile: [] };
  const meta = child(b, 'meta');
  if (!meta || meta.length < 4) return none;
  const m = meta.subarray(4); // FullBox: version and flags
  const pitm = child(m, 'pitm');
  const iprp = child(m, 'iprp');
  if (!pitm || pitm.length < 6 || !iprp) return none;
  const pv = view(pitm);
  // FullBox, then the item ID: 16-bit in version 0, 32-bit after.
  const primary = pitm[0] === 0 ? pv.getUint16(4) : pitm.length >= 8 ? pv.getUint32(4) : 0;
  const ipco = child(iprp, 'ipco');
  const ipma = child(iprp, 'ipma');
  if (!ipco || !ipma || ipma.length < 8) return none;
  const properties = [...boxes(ipco)];

  // Item ID -> 1-based property indexes.
  const assoc = new Map<number, number[]>();
  const av = view(ipma);
  const version = ipma[0]!;
  const wide = (ipma[3]! & 1) === 1;
  const entries = av.getUint32(4);
  let o = 8;
  for (let e = 0; e < entries; e++) {
    const idSize = version < 1 ? 2 : 4;
    if (o + idSize + 1 > ipma.length) break;
    const id = idSize === 2 ? av.getUint16(o) : av.getUint32(o);
    const n = ipma[o + idSize]!;
    o += idSize + 1;
    if (o + n * (wide ? 2 : 1) > ipma.length) break;
    const list: number[] = [];
    for (let k = 0; k < n; k++) {
      list.push(wide ? av.getUint16(o) & 0x7fff : ipma[o]! & 0x7f);
      o += wide ? 2 : 1;
    }
    assoc.set(id, list);
  }
  const of = (id: number | undefined) =>
    (id === undefined ? [] : (assoc.get(id) ?? [])).flatMap((index) => properties[index - 1] ?? []);
  return { own: of(primary), tile: of(firstTile(m, primary)) };
}

/** The first item a derived image (grid or overlay) is built from, via its `dimg` reference. */
function firstTile(meta: Uint8Array, id: number): number | undefined {
  const iref = child(meta, 'iref');
  if (!iref || iref.length < 4) return undefined;
  const small = iref[0] === 0;
  for (const ref of boxes(iref.subarray(4))) {
    if (ref.type !== 'dimg') continue;
    const rv = view(ref.body);
    const need = small ? 6 : 10;
    if (ref.body.length < need) continue;
    const from = small ? rv.getUint16(0) : rv.getUint32(0);
    const count = small ? rv.getUint16(2) : rv.getUint16(4);
    if (from === id && count > 0) return small ? rv.getUint16(4) : rv.getUint32(6);
  }
  return undefined;
}

/** How a stored picture is turned to show it: first the quarter turns, then the mirroring. */
export interface PictureTurn {
  /** Quarter turns, anticlockwise. */
  quarters: 0 | 1 | 2 | 3;
  mirror?: 'top-bottom' | 'left-right';
}

/** What the primary picture's `irot` and `imir` properties ask for. */
export function pictureTurn(b: Uint8Array): PictureTurn {
  const turn: PictureTurn = { quarters: 0 };
  for (const { type, body } of pictureProperties(b).own) {
    if (type === 'irot' && body.length > 0) turn.quarters = (body[0]! & 3) as 0 | 1 | 2 | 3;
    if (type === 'imir' && body.length > 0)
      turn.mirror = body[0]! & 1 ? 'left-right' : 'top-bottom';
  }
  return turn;
}

/** The largest area any picture or tile in a HEIC or AVIF file claims, from its `ispe` boxes. */
export function largestPicture(b: Uint8Array): number | undefined {
  const meta = child(b, 'meta');
  const iprp = meta && child(meta.subarray(4), 'iprp'); // after the version and flags
  const ipco = iprp && child(iprp, 'ipco');
  let max: number | undefined;
  for (const { type, body } of ipco ? boxes(ipco) : []) {
    if (type !== 'ispe' || body.length < 12) continue;
    const v = view(body);
    max = Math.max(max ?? 0, v.getUint32(4) * v.getUint32(8));
  }
  return max;
}
