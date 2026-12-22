import { toOpError } from '@pdf-tools/core';
import { pool } from '../worker/pool.ts';

const WORD = 'Encrypt';
const SLASH = 0x2f;
const HASH = 0x23;
/** Bytes that end a PDF name: white space and delimiters. */
const ENDS = new Set([
  0, 9, 10, 12, 13, 32, 0x28, 0x29, 0x3c, 0x3e, 0x5b, 0x5d, 0x7b, 0x7d, 0x2f, 0x25,
]);
const hex = (b: number) =>
  b >= 0x30 && b <= 0x39
    ? b - 0x30
    : (b | 0x20) >= 0x61 && (b | 0x20) <= 0x66
      ? (b | 0x20) - 87
      : -1;

/**
 * Whether the bytes could be an encrypted PDF. The /Encrypt key sits in the trailer or the xref
 * stream's dictionary, which are never compressed, so a file without the name isn't encrypted. The
 * name may be written with #xx escapes (/Encr#79pt), which are decoded. A file with it may still
 * not be encrypted: `unlock` decides.
 */
export function mentionsEncrypt(bytes: Uint8Array): boolean {
  for (let i = bytes.indexOf(SLASH); i !== -1; i = bytes.indexOf(SLASH, i + 1)) {
    let k = 0; // characters of WORD matched so far
    let j = i + 1;
    while (j < bytes.length && !ENDS.has(bytes[j]!)) {
      let c = bytes[j]!;
      if (
        c === HASH &&
        j + 2 < bytes.length + 0 &&
        hex(bytes[j + 1]!) >= 0 &&
        hex(bytes[j + 2]!) >= 0
      ) {
        c = hex(bytes[j + 1]!) * 16 + hex(bytes[j + 2]!);
        j += 2;
      }
      if (k >= WORD.length || c !== WORD.charCodeAt(k)) {
        k = -1;
        break;
      }
      k++;
      j++;
    }
    if (k === WORD.length) return true;
  }
  return false;
}

/**
 * The file without its encryption, made by qpdf (Unlock). `'password'` when the password is
 * wanted or wrong; `null` when the file isn't encrypted after all.
 */
export async function unlockFile(
  name: string,
  bytes: Uint8Array,
  password: string,
): Promise<Uint8Array | 'password' | null> {
  const copy = bytes.slice().buffer;
  try {
    const out = await pool().run(
      'unlock',
      { file: { name, bytes: copy }, password },
      { transfer: [copy] },
    );
    return out.files[0]!.bytes;
  } catch (err) {
    const e = toOpError(err);
    if (e.code === 'wrong_password') return 'password';
    if (e.code === 'invalid_input' && /not password-protected/.test(e.message)) return null;
    throw err;
  }
}
