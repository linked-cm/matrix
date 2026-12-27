/**
 * Read an image's pixel dimensions from its header, without decoding it, so a
 * small file that would decode to a huge bitmap (a decompression bomb) can be
 * refused first. JPEG, PNG, GIF and WebP. Returns `undefined` when the bytes
 * are not a well-formed header of the given type.
 */
export interface ImageSize {
  width: number;
  height: number;
}

const be16 = (b: Uint8Array, i: number) => (b[i]! << 8) | b[i + 1]!;
const le16 = (b: Uint8Array, i: number) => b[i]! | (b[i + 1]! << 8);
const le24 = (b: Uint8Array, i: number) => b[i]! | (b[i + 1]! << 8) | (b[i + 2]! << 16);
const be32 = (b: Uint8Array, i: number) =>
  ((b[i]! << 24) >>> 0) + ((b[i + 1]! << 16) | (b[i + 2]! << 8) | b[i + 3]!);
const ascii = (b: Uint8Array, i: number, n: number) =>
  String.fromCharCode(...b.subarray(i, i + n));

function png(b: Uint8Array): ImageSize | undefined {
  const sig = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
  if (b.length < 24 || sig.some((v, i) => b[i] !== v) || ascii(b, 12, 4) !== 'IHDR') return undefined;
  return { width: be32(b, 16), height: be32(b, 20) };
}

/** The most image descriptors (frames) a GIF may have before it is refused. */
export const GIF_MAX_FRAMES = 10_000;

/**
 * A GIF's size as browsers decode it: they grow the canvas to fit any frame
 * larger than the logical screen, so this walks every block and takes the
 * largest extent of the screen and each frame. Each step skips a whole block
 * or sub-block, so the walk is linear in the file's length. Anything unknown,
 * truncated, without a frame or with more than `GIF_MAX_FRAMES` frames is
 * refused.
 */
function gif(b: Uint8Array): ImageSize | undefined {
  if (b.length < 13) return undefined;
  const head = ascii(b, 0, 6);
  if (head !== 'GIF87a' && head !== 'GIF89a') return undefined;
  let width = le16(b, 6);
  let height = le16(b, 8);
  const tableSize = (packed: number) => (packed & 0x80 ? 3 << ((packed & 0x07) + 1) : 0);
  let i = 13 + tableSize(b[10]!);
  /** Skip data sub-blocks up to and including the terminator; past the end when truncated. */
  const skipSubBlocks = (at: number): number => {
    while (at < b.length && b[at] !== 0) at += 1 + b[at]!;
    return at + 1;
  };
  let frames = 0;
  while (i < b.length) {
    const block = b[i]!;
    if (block === 0x3b) return frames > 0 ? { width, height } : undefined; // trailer
    if (block === 0x21) {
      if (i + 2 >= b.length) return undefined;
      i = skipSubBlocks(i + 2); // introducer, label, then sub-blocks
    } else if (block === 0x2c) {
      if (i + 10 > b.length) return undefined;
      frames += 1;
      if (frames > GIF_MAX_FRAMES) return undefined;
      width = Math.max(width, le16(b, i + 1) + le16(b, i + 5));
      height = Math.max(height, le16(b, i + 3) + le16(b, i + 7));
      // Descriptor, local colour table, LZW minimum code size, then image sub-blocks.
      i = skipSubBlocks(i + 10 + tableSize(b[i + 9]!) + 1);
    } else {
      return undefined;
    }
  }
  return undefined; // no trailer: truncated
}

function jpeg(b: Uint8Array): ImageSize | undefined {
  if (b.length < 4 || b[0] !== 0xff || b[1] !== 0xd8) return undefined;
  let i = 2;
  while (i + 3 < b.length) {
    if (b[i] !== 0xff) return undefined;
    let marker = b[i + 1]!;
    while (marker === 0xff && i + 2 < b.length) {
      i += 1; // fill bytes
      marker = b[i + 1]!;
    }
    if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
      i += 2; // standalone markers
      continue;
    }
    if (marker === 0xd9 || marker === 0xda) return undefined; // end, or scan data before any frame header
    if (i + 3 >= b.length) return undefined;
    const length = be16(b, i + 2);
    if (length < 2) return undefined;
    const isFrame =
      marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc;
    if (isFrame) {
      if (i + 8 >= b.length) return undefined;
      return { height: be16(b, i + 5), width: be16(b, i + 7) };
    }
    i += 2 + length;
  }
  return undefined;
}

function webp(b: Uint8Array): ImageSize | undefined {
  if (b.length < 30 || ascii(b, 0, 4) !== 'RIFF' || ascii(b, 8, 4) !== 'WEBP') return undefined;
  const chunk = ascii(b, 12, 4);
  if (chunk === 'VP8 ') {
    if (b[23] !== 0x9d || b[24] !== 0x01 || b[25] !== 0x2a) return undefined;
    return { width: le16(b, 26) & 0x3fff, height: le16(b, 28) & 0x3fff };
  }
  if (chunk === 'VP8L') {
    if (b[20] !== 0x2f) return undefined;
    const bits = b[21]! | (b[22]! << 8) | (b[23]! << 16) | (b[24]! << 24);
    return { width: (bits & 0x3fff) + 1, height: ((bits >>> 14) & 0x3fff) + 1 };
  }
  if (chunk === 'VP8X') {
    return { width: le24(b, 24) + 1, height: le24(b, 27) + 1 };
  }
  return undefined;
}

/** The image's dimensions from its header, checked against the declared type. */
export function imageSize(bytes: Uint8Array, mimeType: string): ImageSize | undefined {
  const read =
    mimeType === 'image/png'
      ? png
      : mimeType === 'image/gif'
        ? gif
        : mimeType === 'image/jpeg'
          ? jpeg
          : mimeType === 'image/webp'
            ? webp
            : undefined;
  const size = read?.(bytes);
  if (!size || !(size.width > 0) || !(size.height > 0)) return undefined;
  return size;
}
