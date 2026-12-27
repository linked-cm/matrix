import { describe, expect, it } from 'vitest';
import { imageSize } from '../src/imageSize.js';
import { jpeg, png } from './imageFixtures.js';

// Dimensions come from the image's own header, so a photo is refused before
// it is decoded. Unreadable or mislabelled bytes give undefined (refused).

describe('imageSize', () => {
  it('reads JPEG, PNG, GIF and WebP headers', () => {
    expect(imageSize(jpeg(640, 480), 'image/jpeg')).toEqual({ width: 640, height: 480 });
    expect(imageSize(png(5000, 3), 'image/png')).toEqual({ width: 5000, height: 3 });
    const gif = new Uint8Array(16);
    gif.set([0x47, 0x49, 0x46, 0x38, 0x39, 0x61, 0x20, 0x03, 0x58, 0x02]);
    expect(imageSize(gif, 'image/gif')).toEqual({ width: 800, height: 600 });
    const riff = (chunk: string, body: number[]) => {
      const b = new Uint8Array(40);
      b.set([...'RIFF'].map((c) => c.charCodeAt(0)), 0);
      b.set([...'WEBP'].map((c) => c.charCodeAt(0)), 8);
      b.set([...chunk].map((c) => c.charCodeAt(0)), 12);
      b.set(body, 20);
      return b;
    };
    expect(imageSize(riff('VP8 ', [0, 0, 0, 0x9d, 0x01, 0x2a, 0x80, 0x02, 0xe0, 0x01]), 'image/webp')).toEqual({ width: 640, height: 480 });
    // VP8L: 14 bits width-1, 14 bits height-1 → 100 × 50
    const bits = 99 | (49 << 14);
    expect(imageSize(riff('VP8L', [0x2f, bits & 0xff, (bits >> 8) & 0xff, (bits >> 16) & 0xff, (bits >> 24) & 0xff]), 'image/webp')).toEqual({ width: 100, height: 50 });
    expect(imageSize(riff('VP8X', [0, 0, 0, 0, 0x0f, 0x27, 0x00, 0x0f, 0x27, 0x00]), 'image/webp')).toEqual({ width: 10000, height: 10000 });
  });

  it('skips JPEG segments and fill bytes before the frame header', () => {
    const b = jpeg(320, 200);
    // A Huffman table (0xC4) and an arithmetic-coding table (0xCC) are in the frame-marker range but are not frames.
    const tables = new Uint8Array([...b.subarray(0, 20), 0xff, 0xc4, 0x00, 0x06, 0x12, 0x34, 0x56, 0x78, 0xff, 0xcc, 0x00, 0x04, 0x9a, 0xbc, ...b.subarray(20)]);
    expect(imageSize(tables, 'image/jpeg')).toEqual({ width: 320, height: 200 });
    const withFill = new Uint8Array([0xff, 0xd8, 0xff, 0xff, ...b.subarray(3)]);
    expect(imageSize(withFill, 'image/jpeg')).toEqual({ width: 320, height: 200 });
  });

  it('refuses bytes that are not a header of the declared type', () => {
    expect(imageSize(new Uint8Array(4096).fill(7), 'image/jpeg')).toBeUndefined();
    expect(imageSize(png(10, 10), 'image/jpeg')).toBeUndefined();
    expect(imageSize(jpeg(10, 10), 'image/png')).toBeUndefined();
    expect(imageSize(jpeg(10, 10), 'image/svg+xml')).toBeUndefined();
    expect(imageSize(jpeg(0, 10), 'image/jpeg')).toBeUndefined();
    expect(imageSize(new Uint8Array([0xff, 0xd8, 0xff, 0xda, 0, 2]), 'image/jpeg')).toBeUndefined();
    expect(imageSize(jpeg(10, 10).subarray(0, 24), 'image/jpeg')).toBeUndefined();
  });
});
