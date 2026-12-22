import { describe, expect, it } from 'vitest';
import { mentionsEncrypt } from './unlock.ts';

const bytes = (s: string) => new TextEncoder().encode(s);

describe('mentionsEncrypt', () => {
  it('finds the key in a trailer', () => {
    expect(mentionsEncrypt(bytes('%PDF-1.7\ntrailer << /Root 1 0 R /Encrypt 5 0 R >>'))).toBe(true);
  });
  it('finds it at the very end', () => {
    expect(mentionsEncrypt(bytes('xx/Encrypt'))).toBe(true);
  });
  it('reads #xx escapes in the name', () => {
    expect(mentionsEncrypt(bytes('<< /Encr#79pt 5 0 R >>'))).toBe(true);
    expect(mentionsEncrypt(bytes('<</#45#6E#63rypt 5 0 R>>'))).toBe(true);
    expect(mentionsEncrypt(bytes('<< /Encr#7Apt 5 0 R >>'))).toBe(false);
  });
  it('wants the whole name', () => {
    expect(mentionsEncrypt(bytes('<< /EncryptMetadata false >>'))).toBe(false);
    expect(mentionsEncrypt(bytes('<< /XEncrypt 1 >>'))).toBe(false);
  });
  it('is false without it, or with only part of it', () => {
    expect(mentionsEncrypt(bytes('%PDF-1.7\ntrailer << /Root 1 0 R >>'))).toBe(false);
    expect(mentionsEncrypt(bytes('/Encryp'))).toBe(false);
    expect(mentionsEncrypt(bytes('//Encrypx /E'))).toBe(false);
    expect(mentionsEncrypt(new Uint8Array())).toBe(false);
  });
});
