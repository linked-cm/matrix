/**
 * Matrix encrypted attachments (client-server spec, "Sending encrypted
 * attachments"): AES-256-CTR with a random key and a 16-byte iv whose low
 * 64 bits (the counter) start at zero, and the SHA-256 of the ciphertext.
 * Version `v2`. WebCrypto only, so it runs in browsers and in Node 20+.
 */

/** The key of an encrypted attachment, as a JSON Web Key. */
export interface MatrixAttachmentKey {
  kty: 'oct';
  key_ops: string[];
  alg: 'A256CTR';
  k: string;
  ext: true;
}

/** The `file` object of an encrypted `m.image` or `m.file` event. */
export interface MatrixEncryptedFile {
  url: string;
  key: MatrixAttachmentKey;
  iv: string;
  hashes: { sha256: string };
  v: 'v2';
}

/** An encrypted file before upload: everything but `url`. */
export type MatrixEncryptedFileDraft = Omit<MatrixEncryptedFile, 'url'>;

const subtle = (): SubtleCrypto => {
  const s = globalThis.crypto?.subtle;
  if (!s) throw new Error('WebCrypto is unavailable');
  return s;
};

function toBase64(bytes: Uint8Array): string {
  let binary = '';
  for (let i = 0; i < bytes.length; i += 1) binary += String.fromCharCode(bytes[i]!);
  return btoa(binary);
}

/** Unpadded base64, as the spec writes `iv` and `hashes.sha256`. */
export function unpaddedBase64(bytes: Uint8Array): string {
  return toBase64(bytes).replace(/=+$/, '');
}

function fromBase64(text: string): Uint8Array {
  const normal = text.replace(/-/g, '+').replace(/_/g, '/');
  const padded = normal + '='.repeat((4 - (normal.length % 4)) % 4);
  const binary = atob(padded);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

/** Unpadded base64 of the SHA-256 of `data`. */
export async function sha256Base64(data: ArrayBuffer | Uint8Array): Promise<string> {
  const digest = await subtle().digest('SHA-256', data as BufferSource);
  return unpaddedBase64(new Uint8Array(digest));
}

/** Encrypt `plaintext` as a Matrix `v2` attachment. */
export async function encryptAttachment(
  plaintext: ArrayBuffer | Uint8Array
): Promise<{ ciphertext: ArrayBuffer; file: MatrixEncryptedFileDraft }> {
  const iv = new Uint8Array(16);
  globalThis.crypto.getRandomValues(iv.subarray(0, 8)); // the low 8 bytes, the counter, stay 0
  const key = await subtle().generateKey({ name: 'AES-CTR', length: 256 }, true, [
    'encrypt',
    'decrypt',
  ]);
  const jwk = await subtle().exportKey('jwk', key);
  const ciphertext = await subtle().encrypt(
    { name: 'AES-CTR', counter: iv, length: 64 },
    key,
    plaintext as BufferSource
  );
  return {
    ciphertext,
    file: {
      key: {
        kty: 'oct',
        key_ops: ['encrypt', 'decrypt'],
        alg: 'A256CTR',
        k: jwk.k!,
        ext: true,
      },
      iv: unpaddedBase64(iv),
      hashes: { sha256: await sha256Base64(ciphertext) },
      v: 'v2',
    },
  };
}

/** True when `file` has the shape of a `v2` encrypted file with an mxc URL. */
export function isEncryptedFile(file: unknown): file is MatrixEncryptedFile {
  const f = file as Partial<MatrixEncryptedFile> | null;
  return (
    !!f &&
    typeof f === 'object' &&
    typeof f.url === 'string' &&
    /^mxc:\/\/[^/]+\/[^/?#]+$/.test(f.url) &&
    f.v === 'v2' &&
    typeof f.iv === 'string' &&
    !!f.hashes &&
    typeof f.hashes.sha256 === 'string' &&
    !!f.key &&
    f.key.kty === 'oct' &&
    f.key.alg === 'A256CTR' &&
    Array.isArray(f.key.key_ops) &&
    f.key.key_ops.includes('decrypt') &&
    typeof f.key.k === 'string'
  );
}

/**
 * Decrypt a Matrix `v2` attachment. The counter is the iv's low 64 bits and
 * wraps without carrying into the nonce (WebCrypto's `length: 64`), as Element
 * and the spec do. `v1` files are refused on purpose: a `v1` iv's counter half
 * need not start at zero, so a file can cross the 64-bit wrap, where an
 * AES-CTR with a 128-bit counter decrypts it differently. A photo that may
 * decrypt differently in different clients cannot be checked once and trusted
 * everywhere, and current clients send `v2`. Rejects when the ciphertext's SHA-256 is
 * not `file.hashes.sha256`, or the key or iv is malformed.
 */
export async function decryptAttachment(
  ciphertext: ArrayBuffer | Uint8Array,
  file: MatrixEncryptedFileDraft
): Promise<ArrayBuffer> {
  if (file.v !== 'v2') throw new Error('unsupported encrypted file version');
  if (file.key?.alg !== 'A256CTR' || !file.key.key_ops?.includes('decrypt')) {
    throw new Error('unsupported encrypted file key');
  }
  if ((await sha256Base64(ciphertext)) !== file.hashes?.sha256) {
    throw new Error('encrypted file hash mismatch');
  }
  const iv = fromBase64(file.iv);
  if (iv.length !== 16) throw new Error('encrypted file iv must be 16 bytes');
  const key = await subtle().importKey(
    'jwk',
    { kty: 'oct', k: file.key.k, alg: 'A256CTR', ext: true, key_ops: ['decrypt'] },
    { name: 'AES-CTR', length: 256 },
    false,
    ['decrypt']
  );
  return subtle().decrypt({ name: 'AES-CTR', counter: iv as BufferSource, length: 64 }, key, ciphertext as BufferSource);
}
