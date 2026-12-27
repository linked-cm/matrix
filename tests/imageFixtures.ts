// Minimal image headers for tests: enough for the dimension reader, followed by filler.

/** A JPEG with a frame header (SOF0, or `frame` such as 0xc2 for progressive) of `width` × `height`, `size` bytes long. */
export function jpeg(width: number, height: number, size = 4096, frame = 0xc0): Uint8Array<ArrayBuffer> {
  const head = [
    0xff, 0xd8,
    0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0x01, 0x00, 0x00, 0x01, 0x00, 0x01, 0x00, 0x00,
    0xff, frame, 0x00, 0x11, 0x08, height >> 8, height & 0xff, width >> 8, width & 0xff,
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

export interface GifFrame {
  left?: number;
  top?: number;
  width: number;
  height: number;
  /** Bytes of LZW data, split into sub-blocks of up to 255. */
  data?: number;
  localTable?: boolean;
}

const u16 = (n: number) => [n & 0xff, n >> 8];

/** A GIF89a with a global colour table, a looping extension, and per frame a graphic control extension and an image. */
export function gif(screenWidth: number, screenHeight: number, frames: GifFrame[], trailer = true): Uint8Array<ArrayBuffer> {
  const out: number[] = [...'GIF89a'].map((c) => c.charCodeAt(0));
  out.push(...u16(screenWidth), ...u16(screenHeight), 0x81, 0, 0); // global table of 4 colours
  out.push(...new Array(12).fill(0x40));
  out.push(0x21, 0xff, 11, ...[...'NETSCAPE2.0'].map((c) => c.charCodeAt(0)), 3, 1, 0, 0, 0);
  out.push(0x21, 0xfe, 5, 0x68, 0x65, 0x6c, 0x6c, 0x6f, 0); // comment
  for (const frame of frames) {
    out.push(0x21, 0xf9, 4, 0x04, 10, 0, 0, 0);
    out.push(0x2c, ...u16(frame.left ?? 0), ...u16(frame.top ?? 0), ...u16(frame.width), ...u16(frame.height));
    out.push(frame.localTable ? 0x80 : 0, ...(frame.localTable ? new Array(6).fill(0x11) : []));
    out.push(2);
    let left = frame.data ?? 300;
    while (left > 0) {
      const size = Math.min(255, left);
      out.push(size, ...new Array(size).fill(0x33));
      left -= size;
    }
    out.push(0);
  }
  if (trailer) out.push(0x3b);
  return new Uint8Array(out);
}
