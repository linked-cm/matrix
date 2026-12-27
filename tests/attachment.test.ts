import { createCipheriv, createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  decryptAttachment,
  encryptAttachment,
  isEncryptedFile,
  sha256Base64,
} from '../src/attachment.js';

// Matrix `v2` encrypted attachments, checked against Node's own AES-256-CTR
// and SHA-256 as an independent reference.

const b64 = (text: string) => Buffer.from(text.replace(/-/g, '+').replace(/_/g, '/'), 'base64');
const unpadded = (buf: Buffer) => buf.toString('base64').replace(/=+$/, '');
const PLAIN = new TextEncoder().encode('a photo, as bytes '.repeat(500));

describe('encryptAttachment', () => {
  it('writes the spec shape: A256CTR JWK, a 16-byte iv with a zero counter, the ciphertext hash, v2', async () => {
    const { ciphertext, file } = await encryptAttachment(PLAIN);
    expect(file.v).toBe('v2');
    expect(file.key).toEqual({ kty: 'oct', key_ops: ['encrypt', 'decrypt'], alg: 'A256CTR', k: file.key.k, ext: true });
    expect(b64(file.key.k)).toHaveLength(32);
    expect(file.key.k).not.toMatch(/[=+/]/); // base64url, unpadded
    const iv = b64(file.iv);
    expect(iv).toHaveLength(16);
    expect([...iv.subarray(8)]).toEqual([0, 0, 0, 0, 0, 0, 0, 0]);
    expect(file.iv).not.toMatch(/=/);
    expect(file.hashes.sha256).toBe(unpadded(createHash('sha256').update(Buffer.from(ciphertext)).digest()));
    expect(Object.keys(file).sort()).toEqual(['hashes', 'iv', 'key', 'v']);
  });

  it("matches Node's AES-256-CTR for the same key and iv", async () => {
    const { ciphertext, file } = await encryptAttachment(PLAIN);
    const reference = createCipheriv('aes-256-ctr', b64(file.key.k), b64(file.iv));
    const expected = Buffer.concat([reference.update(Buffer.from(PLAIN)), reference.final()]);
    expect(Buffer.from(ciphertext).equals(expected)).toBe(true);
    expect(Buffer.from(ciphertext).equals(Buffer.from(PLAIN))).toBe(false);
  });

  it('uses a fresh key and iv every time', async () => {
    const a = await encryptAttachment(PLAIN);
    const b = await encryptAttachment(PLAIN);
    expect(a.file.key.k).not.toBe(b.file.key.k);
    expect(a.file.iv).not.toBe(b.file.iv);
  });
});

describe('decryptAttachment', () => {
  it('round-trips', async () => {
    const { ciphertext, file } = await encryptAttachment(PLAIN);
    expect(new Uint8Array(await decryptAttachment(ciphertext, file))).toEqual(PLAIN);
  });

  it("decrypts Node's ciphertext (a file another client wrote)", async () => {
    const key = Buffer.alloc(32, 7);
    const iv = Buffer.concat([Buffer.alloc(8, 9), Buffer.alloc(8, 0)]);
    const cipher = createCipheriv('aes-256-ctr', key, iv);
    const ciphertext = Buffer.concat([cipher.update(Buffer.from(PLAIN)), cipher.final()]);
    const file = {
      key: { kty: 'oct' as const, key_ops: ['encrypt', 'decrypt'], alg: 'A256CTR' as const, k: key.toString('base64url'), ext: true as const },
      iv: unpadded(iv),
      hashes: { sha256: unpadded(createHash('sha256').update(ciphertext).digest()) },
      v: 'v2' as const,
    };
    expect(new Uint8Array(await decryptAttachment(ciphertext, file))).toEqual(PLAIN);
  });

  it('wraps the 64-bit counter without carrying into the nonce, as the spec and Element do', async () => {
    // A counter half of 0xff…fe: the third block wraps it to 0 while the nonce half stays.
    const key = Buffer.alloc(32, 3);
    const nonce = Buffer.from('0102030405060708', 'hex');
    const iv = Buffer.concat([nonce, Buffer.from('fffffffffffffffe', 'hex')]);
    const plain = Buffer.from(PLAIN.subarray(0, 16 * 5));
    // Reference keystream: AES-256-ECB over nonce ‖ (counter + i mod 2^64).
    const ecb = createCipheriv('aes-256-ecb', key, null);
    ecb.setAutoPadding(false);
    const blocks: Buffer[] = [];
    for (let i = 0n; i < 5n; i += 1n) {
      const counter = Buffer.alloc(8);
      counter.writeBigUInt64BE((0xfffffffffffffffen + i) % (1n << 64n));
      blocks.push(Buffer.concat([nonce, counter]));
    }
    const stream = ecb.update(Buffer.concat(blocks));
    const wrapped = Buffer.from(plain.map((byte, i) => byte ^ stream[i]!));
    const fileFor = (ciphertext: Buffer) => ({
      key: { kty: 'oct' as const, key_ops: ['encrypt', 'decrypt'], alg: 'A256CTR' as const, k: key.toString('base64url'), ext: true as const },
      iv: unpadded(iv),
      hashes: { sha256: unpadded(createHash('sha256').update(ciphertext).digest()) },
      v: 'v2' as const,
    });
    expect(Buffer.from(await decryptAttachment(wrapped, fileFor(wrapped))).equals(plain)).toBe(true);

    // Control: a 128-bit counter (OpenSSL's CTR) carries into the nonce, so after the wrap it differs.
    const carry = createCipheriv('aes-256-ctr', key, iv);
    const carried = Buffer.concat([carry.update(plain), carry.final()]);
    expect(carried.subarray(0, 32).equals(wrapped.subarray(0, 32))).toBe(true);
    expect(carried.subarray(32).equals(wrapped.subarray(32))).toBe(false);
    const misread = Buffer.from(await decryptAttachment(carried, fileFor(carried)));
    expect(misread.subarray(0, 32).equals(plain.subarray(0, 32))).toBe(true);
    expect(misread.subarray(32).equals(plain.subarray(32))).toBe(false);
  });

  it('refuses a changed byte, another key, v1, a key without decrypt, and a short iv', async () => {
    const { ciphertext, file } = await encryptAttachment(PLAIN);
    const changed = new Uint8Array(ciphertext.slice(0));
    changed[10] ^= 1;
    await expect(decryptAttachment(changed, file)).rejects.toThrow('hash mismatch');
    const other = await encryptAttachment(PLAIN);
    const wrongKey = new Uint8Array(await decryptAttachment(ciphertext, { ...file, key: other.file.key }));
    expect(wrongKey).not.toEqual(PLAIN); // CTR has no integrity: the hash and the app's checks carry it
    await expect(decryptAttachment(ciphertext, { ...file, v: 'v1' as never })).rejects.toThrow('version');
    await expect(
      decryptAttachment(ciphertext, { ...file, key: { ...file.key, key_ops: ['encrypt'] } })
    ).rejects.toThrow('key');
    await expect(decryptAttachment(ciphertext, { ...file, iv: unpadded(Buffer.alloc(8)) })).rejects.toThrow('16 bytes');
  });
});

describe('isEncryptedFile', () => {
  it('accepts a complete v2 file with an mxc url, and nothing less', async () => {
    const { file } = await encryptAttachment(PLAIN);
    const full = { ...file, url: 'mxc://hs.test/abc' };
    expect(isEncryptedFile(full)).toBe(true);
    for (const broken of [
      null,
      'x',
      { ...full, url: 'https://hs.test/abc' },
      { ...full, url: 'mxc://hs.test/a/b' },
      { ...full, v: 'v1' },
      { ...full, hashes: {} },
      { ...full, key: { ...full.key, alg: 'A128CTR' } },
      { ...full, key: { ...full.key, key_ops: ['encrypt'] } },
      { ...full, iv: 1 },
    ]) {
      expect(isEncryptedFile(broken), JSON.stringify(broken)).toBe(false);
    }
  });

  it('sha256Base64 is unpadded base64 of SHA-256', async () => {
    expect(await sha256Base64(new TextEncoder().encode('abc'))).toBe(
      unpadded(createHash('sha256').update('abc').digest())
    );
  });
});
