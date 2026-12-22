import { toOpError } from '@pdf-tools/core';
import { pool } from '../worker/pool.ts';

const MARK = new TextEncoder().encode('/Encrypt');

/**
 * Whether the bytes could be an encrypted PDF. The /Encrypt key sits in the trailer or the xref
 * stream's dictionary, which are never compressed, so a file without it isn't encrypted. A file
 * with it may still not be: `unlock` decides.
 */
export function mentionsEncrypt(bytes: Uint8Array): boolean {
  const first = MARK[0]!;
  const last = bytes.length - MARK.length;
  for (let i = bytes.indexOf(first); i !== -1 && i <= last; i = bytes.indexOf(first, i + 1)) {
    let j = 1;
    while (j < MARK.length && bytes[i + j] === MARK[j]) j++;
    if (j === MARK.length) return true;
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
