import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { GIF_MAX_FRAMES, imageSize } from '../src/imageSize.js';
import { gif, jpeg, png } from './imageFixtures.js';

// Dimensions come from the image's own header, so a photo is refused before
// it is decoded. Unreadable or mislabelled bytes give undefined (refused).

describe('imageSize', () => {
  it('reads JPEG, PNG, GIF and WebP headers', () => {
    expect(imageSize(jpeg(640, 480), 'image/jpeg')).toEqual({ width: 640, height: 480 });
    expect(imageSize(png(5000, 3), 'image/png')).toEqual({ width: 5000, height: 3 });
    expect(imageSize(gif(800, 600, [{ width: 800, height: 600 }]), 'image/gif')).toEqual({ width: 800, height: 600 });
    // Progressive JPEG (SOF2) is a frame header too.
    expect(imageSize(jpeg(1024, 768, 4096, 0xc2), 'image/jpeg')).toEqual({ width: 1024, height: 768 });
    const riff = (chunk: string, body: number[]) => {
      const b = new Uint8Array(40);
      b.set([...'RIFF'].map((c) => c.charCodeAt(0)), 0);
      b.set([...'WEBP'].map((c) => c.charCodeAt(0)), 8);
      b.set([...chunk].map((c) => c.charCodeAt(0)), 12);
      b.set(body, 20);
      return b;
    };
    expect(imageSize(riff('VP8 ', [0, 0, 0, 0x9d, 0x01, 0x2a, 0x80, 0x02, 0xe0, 0x01]), 'image/webp')).toEqual({ width: 640, height: 480 });
    // The top two bits of each VP8 dimension are upscaling hints, not size.
    expect(imageSize(riff('VP8 ', [0, 0, 0, 0x9d, 0x01, 0x2a, 0x80, 0xc2, 0xe0, 0x41]), 'image/webp')).toEqual({ width: 640, height: 480 });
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

  it("takes a GIF's largest frame, not its logical screen, as browsers do", () => {
    // The reviewer's crafted file: logical screen 1×1, first frame 6000×5000 (Chrome decodes 6000×5000).
    const crafted = new Uint8Array(readFileSync(new URL('./fixtures/gif-screen-1x1-frame-6000x5000.gif', import.meta.url)));
    expect(crafted.length).toBeLessThan(32 * 1024);
    expect(imageSize(crafted, 'image/gif')).toEqual({ width: 6000, height: 5000 });
    // A later frame, an offset frame, and one with its own colour table count too.
    expect(imageSize(gif(10, 10, [{ width: 10, height: 10 }, { width: 3000, height: 20 }]), 'image/gif')).toEqual({ width: 3000, height: 20 });
    expect(imageSize(gif(10, 10, [{ left: 60000, top: 5, width: 100, height: 10 }]), 'image/gif')).toEqual({ width: 60100, height: 15 });
    expect(imageSize(gif(10, 10, [{ width: 4, height: 4, localTable: true }, { width: 9, height: 700 }]), 'image/gif')).toEqual({ width: 10, height: 700 });
  });

  it('control: a normal animated GIF gives its screen size', () => {
    const frames = Array.from({ length: 40 }, (_, i) => ({ left: i % 4, top: i % 3, width: 316, height: 237, data: 900 }));
    expect(imageSize(gif(320, 240, frames), 'image/gif')).toEqual({ width: 320, height: 240 });
    expect(imageSize(gif(320, 240, frames.slice(0, GIF_MAX_FRAMES)), 'image/gif')).toEqual({ width: 320, height: 240 });
  });

  it('refuses a GIF with no frame, a truncated or unknown block, or too many frames', () => {
    const good = gif(320, 240, [{ width: 320, height: 240 }]);
    expect(imageSize(gif(320, 240, []), 'image/gif')).toBeUndefined();
    expect(imageSize(gif(320, 240, [{ width: 320, height: 240 }], false), 'image/gif')).toBeUndefined();
    for (let cut = 13; cut < good.length; cut += 7) {
      expect(imageSize(good.subarray(0, cut), 'image/gif'), `cut at ${cut}`).toBeUndefined();
    }
    const unknown = new Uint8Array([...good.subarray(0, good.length - 1), 0x99, 0x3b]);
    expect(imageSize(unknown, 'image/gif')).toBeUndefined();
    const many = gif(8, 8, Array.from({ length: GIF_MAX_FRAMES + 1 }, () => ({ width: 8, height: 8, data: 1 })));
    expect(imageSize(many, 'image/gif')).toBeUndefined();
    expect(imageSize(gif(8, 8, Array.from({ length: GIF_MAX_FRAMES }, () => ({ width: 8, height: 8, data: 1 }))), 'image/gif')).toEqual({ width: 8, height: 8 });
  });

  it('walks a large GIF quickly', () => {
    // 16 MiB of 1-byte sub-blocks: the slowest walk a file within maxBytes allows.
    const head = gif(8, 8, [{ width: 8, height: 8, data: 1 }]).subarray(0, -4); // ends at the LZW code size
    const blocks = (16 * 1024 * 1024 - head.length - 2) >> 1;
    const bytes = new Uint8Array(head.length + blocks * 2 + 2);
    bytes.set(head);
    for (let k = 0; k < blocks; k += 1) bytes[head.length + 2 * k] = 1;
    bytes[bytes.length - 2] = 0;
    bytes[bytes.length - 1] = 0x3b;
    const started = performance.now();
    expect(imageSize(bytes, 'image/gif')).toEqual({ width: 8, height: 8 });
    expect(performance.now() - started).toBeLessThan(1000);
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
