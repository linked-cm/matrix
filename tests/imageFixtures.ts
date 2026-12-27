// Minimal image headers for tests: enough for the dimension reader, followed by filler.

/** A JPEG with an SOF0 frame header of `width` × `height`, `size` bytes long. */
export function jpeg(width: number, height: number, size = 4096): Uint8Array<ArrayBuffer> {
  const head = [
    0xff, 0xd8,
    0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0x01, 0x00, 0x00, 0x01, 0x00, 0x01, 0x00, 0x00,
    0xff, 0xc0, 0x00, 0x11, 0x08, height >> 8, height & 0xff, width >> 8, width & 0xff,
    0x03, 0x01, 0x22, 0x00, 0x02, 0x11, 0x01, 0x03, 0x11, 0x01,
    0xff, 0xda, 0x00, 0x08, 0x01, 0x01, 0x00, 0x00, 0x3f, 0x00,
  ];
  const bytes = new Uint8Array(Math.max(size, head.length + 2));
  bytes.set(head);
  for (let i = head.length; i < bytes.length - 2; i += 1) bytes[i] = (i * 7) % 0xfe;
  bytes[bytes.length - 2] = 0xff;
  bytes[bytes.length - 1] = 0xd9;
  return bytes;
}

/** A PNG with an IHDR of `width` × `height`. */
export function png(width: number, height: number, size = 256): Uint8Array<ArrayBuffer> {
  const bytes = new Uint8Array(Math.max(size, 33));
  bytes.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52]);
  new DataView(bytes.buffer).setUint32(16, width);
  new DataView(bytes.buffer).setUint32(20, height);
  return bytes;
}
