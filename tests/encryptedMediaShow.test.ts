import { resolveObjectURL } from 'node:buffer';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as sdk from 'matrix-js-sdk';
import { encryptAttachment } from '../src/attachment.js';
import { readFileSync } from 'node:fs';
import { gif, jpeg } from './imageFixtures.js';
import {
  createMatrixMessaging,
  type MatrixEncryptedMediaOptions,
  type MatrixMessagingOptions,
} from '../src/client.js';

// Showing photos received in encrypted rooms with `encryptedMedia`. The
// ciphertext is downloaded with the session's token, its hash checked, the
// app's `verify` asked, then decrypted into an object URL. Any failure shows
// no photo, with the reason. Left out, the message shows its body as in 3.5.0
// and nothing is downloaded.
// Real matrix-js-sdk client, rooms and events; fetch is a stub homeserver.

const HS = 'http://hs.test';
const ME = '@p_me:chat.example.org';
const ALICE = '@p_alice:chat.example.org';
const RELAY = '@relay:chat.example.org';
const NS = {
  serverName: 'chat.example.org',
  roomMarkerType: 'org.example.room',
  actorContentField: 'org.example.actor',
  botUserIds: [RELAY],
};
const ROOM = '!secret:chat.example.org';
const PHOTO = jpeg(640, 480, 3000);
const DOWNLOAD = `${HS}/_matrix/client/v1/media/download/hs.test/cipher`;
const LEGACY = `${HS}/_matrix/media/v3/download/hs.test/cipher`;

let rooms: sdk.Room[] = [];
let served: Map<string, () => Response>;
let requests: Array<{ url: string; auth: string | null }> = [];

beforeEach(() => {
  requests = [];
  served = new Map();
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input instanceof Request ? input.url : input);
      requests.push({ url, auth: new Headers(init?.headers).get('Authorization') });
      const answer = served.get(url);
      if (answer) return answer();
      if (url.includes('/media/')) return new Response('{"errcode":"M_NOT_FOUND"}', { status: 404 });
      return new Response('{}', { status: 200 });
    })
  );
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(sdk.MatrixClient.prototype, 'startClient').mockResolvedValue(undefined as never);
  vi.spyOn(sdk.MatrixClient.prototype, 'initRustCrypto').mockResolvedValue(undefined as never);
  vi.spyOn(sdk.MatrixClient.prototype, 'getCrypto').mockImplementation(() => ({}) as never);
  vi.spyOn(sdk.MatrixClient.prototype, 'getRooms').mockImplementation(() => rooms);
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

async function photoEvent(
  overrides: Record<string, unknown> = {},
  mutateCipher?: (c: Uint8Array) => void,
  plaintext: Uint8Array = PHOTO
) {
  const { ciphertext, file } = await encryptAttachment(plaintext);
  const bytes = new Uint8Array(ciphertext);
  mutateCipher?.(bytes);
  served.set(DOWNLOAD, () => new Response(bytes.slice(0), { status: 200 }));
  const content = {
    msgtype: 'm.image',
    body: 'beach.jpg',
    file: { ...file, url: 'mxc://hs.test/cipher' },
    info: { mimetype: 'image/jpeg', size: PHOTO.byteLength, w: 640, h: 480 },
    'org.example.receipt': { sig: 'r' },
    ...overrides,
  };
  return { content, file, bytes };
}

async function open(content: Record<string, unknown>, options?: MatrixMessagingOptions, encrypted = true) {
  const client = sdk.createClient({ baseUrl: HS, userId: ME, accessToken: 'tok-me', deviceId: 'D' });
  const room = new sdk.Room(ROOM, client, ME);
  room.currentState.setStateEvents([
    new sdk.MatrixEvent({ type: 'org.example.room', state_key: '', sender: RELAY, room_id: ROOM, event_id: '$marker', content: { tier: 'personal' } }),
    ...(encrypted
      ? [new sdk.MatrixEvent({ type: 'm.room.encryption', state_key: '', sender: RELAY, room_id: ROOM, event_id: '$enc', content: { algorithm: 'm.megolm.v1.aes-sha2' } })]
      : []),
  ]);
  const mapper = client.getEventMapper();
  await room.addLiveEvents(
    [mapper({ event_id: '$photo', room_id: ROOM, sender: ALICE, type: 'm.room.message', origin_server_ts: 1, content } as never)],
    { addToState: false } as never
  );
  rooms = [room];
  const transport = await createMatrixMessaging(
    { webId: 'https://id.example/me', mxid: ME, accessToken: 'tok-me', deviceId: 'D', homeserverUrl: HS },
    NS,
    options
  );
  transport.mutate(() => {});
  const message = () => transport.messages(ROOM).find((m) => m.id === '$photo');
  const redact = async () => {
    await room.addLiveEvents(
      [mapper({ event_id: '$redact', room_id: ROOM, sender: ALICE, type: 'm.room.redaction', redacts: '$photo', origin_server_ts: 2, content: { redacts: '$photo' } } as never)],
      { addToState: false } as never
    );
    transport.mutate(() => {});
  };
  return { transport, message, redact };
}

const withHooks = (extra: Partial<MatrixEncryptedMediaOptions> = {}): MatrixMessagingOptions => ({
  encryptedMedia: {
    upload: async () => ({ ok: false, reason: 'not used' }),
    placeholderText: (status) =>
      status.state === 'loading' ? 'Loading photo…' : `Not shown: ${status.refusal.code}: ${status.refusal.reason}`,
    ...extra,
  },
});

async function blobText(url: string) {
  const blob = resolveObjectURL(url);
  return blob ? new Uint8Array(await blob.arrayBuffer()) : undefined;
}

describe('encryptedMedia show', () => {
  it('downloads with the session token, checks, decrypts and shows the photo', async () => {
    const { content, file } = await photoEvent();
    const verify = vi.fn(async () => ({ ok: true as const }));
    const { transport, message } = await open(content, withHooks({ verify }));
    expect(message()!.text).toBe('Loading photo…');
    expect(message()!.media).toBeUndefined();
    await vi.waitFor(() => expect(message()!.media).toBeDefined());
    const media = message()!.media!;
    expect(media).toEqual({
      kind: 'image',
      url: media.url,
      name: 'beach.jpg',
      mimeType: 'image/jpeg',
      size: PHOTO.byteLength,
      width: 640,
      height: 480,
    });
    expect(media.url.startsWith('blob:')).toBe(true);
    expect(await blobText(media.url)).toEqual(PHOTO);
    expect(message()!.text).toBeUndefined();
    expect(requests.filter((r) => r.url === DOWNLOAD)).toEqual([{ url: DOWNLOAD, auth: 'Bearer tok-me' }]);

    const [check, context] = verify.mock.calls[0] as any[];
    expect(check).toEqual({
      threadId: ROOM,
      eventId: '$photo',
      sender: ALICE,
      content,
      file: content.file,
      ciphertextSha256: file.hashes.sha256,
    });
    expect(context.mxid).toBe(ME);

    transport.stop();
    expect(await blobText(media.url)).toBeUndefined(); // stop() revokes object URLs
  });

  it('falls back to the legacy download path when authenticated media is missing', async () => {
    const { content, bytes } = await photoEvent();
    served.delete(DOWNLOAD);
    served.set(LEGACY, () => new Response(bytes.slice(0), { status: 200 }));
    const { transport, message } = await open(content, withHooks());
    await vi.waitFor(() => expect(message()!.media).toBeDefined());
    expect(await blobText(message()!.media!.url)).toEqual(PHOTO);
    transport.stop();
  });

  it("shows no photo when verify refuses, with the app's reason", async () => {
    const { content } = await photoEvent();
    const { transport, message } = await open(content, withHooks({ verify: async () => ({ ok: false, reason: 'no receipt' }) }));
    await vi.waitFor(() => expect(message()!.text).toBe('Not shown: refused: no receipt'));
    expect(message()!.media).toBeUndefined();
    transport.stop();
  });

  it('never asks verify about ciphertext whose hash does not match', async () => {
    const { content } = await photoEvent({}, (c) => { c[5] ^= 1; });
    const verify = vi.fn(async () => ({ ok: true as const }));
    const { transport, message } = await open(content, withHooks({ verify }));
    await vi.waitFor(() => expect(message()!.text).toMatch(/^Not shown: invalid: /));
    expect(verify).not.toHaveBeenCalled();
    transport.stop();
  });

  it('in an encrypted room, never shows a plain url photo or file, and never asks verify about it', async () => {
    const plain = { msgtype: 'm.image', body: 'plain.jpg', url: 'mxc://hs.test/plain', info: { mimetype: 'image/jpeg', size: 10 } };
    const both = { ...(await photoEvent()).content, url: 'mxc://hs.test/plain' };
    const fileUrl = { msgtype: 'm.file', body: 'doc.pdf', url: 'mxc://hs.test/doc', info: { mimetype: 'application/pdf' } };
    const encryptedFile = { ...(await photoEvent()).content, msgtype: 'm.file', body: 'doc.pdf' };
    const bare = { msgtype: 'm.image', body: 'bare.jpg' };
    for (const [name, content] of [
      ['plain url', plain],
      ['url and file', both],
      ['m.file with url', fileUrl],
      ['encrypted m.file', encryptedFile],
      ['m.image with neither', bare],
    ] as const) {
      requests = [];
      const verify = vi.fn(async () => ({ ok: true as const }));
      const { transport, message } = await open(content, withHooks({ verify }));
      expect(message()!.media, name).toBeUndefined();
      expect(message()!.text, name).toBe('Not shown: unsupported: Only end-to-end encrypted photos are shown here.');
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(verify, name).not.toHaveBeenCalled();
      expect(requests.filter((r) => r.url.includes('/media/')), name).toEqual([]);
      transport.stop();
    }
  });

  it('in an encrypted room without placeholderText, a refused plain photo shows its file name and no media', async () => {
    const plain = { msgtype: 'm.image', body: 'plain.jpg', url: 'mxc://hs.test/plain', info: { mimetype: 'image/jpeg', size: 10 } };
    const { transport, message } = await open(plain, { encryptedMedia: { upload: async () => ({ ok: false, reason: 'x' }) } });
    expect(message()!.media).toBeUndefined();
    expect(message()!.text).toBe('plain.jpg');
    transport.stop();
  });

  it('control: the same plain photos and files in an unencrypted room project as before, with the option on', async () => {
    const plain = { msgtype: 'm.image', body: 'plain.jpg', url: 'mxc://hs.test/plain', info: { mimetype: 'image/jpeg', size: 10 } };
    const fileUrl = { msgtype: 'm.file', body: 'doc.pdf', url: 'mxc://hs.test/doc', info: { mimetype: 'application/pdf' } };
    for (const content of [plain, fileUrl]) {
      const without = await open(content, undefined, false);
      const before = without.message();
      without.transport.stop();
      const withOption = await open(content, withHooks(), false);
      expect(withOption.message()).toEqual(before);
      expect(before!.media?.url).toMatch(/^http:\/\/hs\.test\/_matrix\/media\/v3\/download\//);
      withOption.transport.stop();
    }
  });

  it('revokes the object URL when the photo is redacted', async () => {
    const { content } = await photoEvent();
    const { transport, message, redact } = await open(content, withHooks());
    await vi.waitFor(() => expect(message()!.media).toBeDefined());
    const url = message()!.media!.url;
    expect(await blobText(url)).toEqual(PHOTO);
    await redact();
    expect(message()).toBeUndefined();
    expect(await blobText(url)).toBeUndefined();
    transport.stop();
  });

  it('control: a photo that stays in the projection keeps its object URL across reprojections', async () => {
    const { content } = await photoEvent();
    const { transport, message } = await open(content, withHooks());
    await vi.waitFor(() => expect(message()!.media).toBeDefined());
    const url = message()!.media!.url;
    transport.mutate(() => {});
    transport.mutate(() => {});
    expect(message()!.media!.url).toBe(url);
    expect(await blobText(url)).toEqual(PHOTO);
    transport.stop();
  });

  it('a photo redacted while it downloads never gets an object URL', async () => {
    const { content, bytes } = await photoEvent();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    served.set(DOWNLOAD, () => new Response(new ReadableStream({ async start(c) { await gate; c.enqueue(bytes.slice(0)); c.close(); } }), { status: 200 }));
    const create = vi.spyOn(URL, 'createObjectURL');
    const { transport, message, redact } = await open(content, withHooks());
    await vi.waitFor(() => expect(requests.some((r) => r.url === DOWNLOAD)).toBe(true));
    await redact();
    release();
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(message()).toBeUndefined();
    expect(create).not.toHaveBeenCalled();
    transport.stop();
  });

  it('stops reading a download once it passes maxBytes, with no Content-Length', async () => {
    const { content } = await photoEvent({ info: { mimetype: 'image/jpeg' } });
    let pulled = 0;
    const chunk = new Uint8Array(64 * 1024);
    served.set(
      DOWNLOAD,
      () =>
        new Response(
          new ReadableStream({
            pull(c) {
              if (pulled >= 4 * 1024 * 1024) return c.close();
              pulled += chunk.byteLength;
              c.enqueue(chunk);
            },
          }),
          { status: 200 }
        )
    );
    const { transport, message } = await open(content, withHooks({ maxBytes: 10_000 }));
    await vi.waitFor(() => expect(message()!.text).toMatch(/^Not shown: unsupported: /));
    expect(pulled).toBeLessThanOrEqual(10_000 + 2 * chunk.byteLength);
    transport.stop();
  });

  it("refuses a photo whose own header has too many pixels, whatever info says, and one whose info declares too many before downloading", async () => {
    const bomb = await photoEvent({ info: { mimetype: 'image/jpeg', w: 10, h: 10 } }, undefined, jpeg(5000, 5000, 600));
    const first = await open(bomb.content, withHooks());
    await vi.waitFor(() => expect(first.message()!.text).toMatch(/^Not shown: unsupported: /));
    expect(requests.some((r) => r.url === DOWNLOAD)).toBe(true);
    first.transport.stop();

    requests = [];
    const declared = await photoEvent({ info: { mimetype: 'image/jpeg', w: 5000, h: 5000 } });
    const second = await open(declared.content, withHooks());
    await vi.waitFor(() => expect(second.message()!.text).toMatch(/^Not shown: unsupported: /));
    expect(requests.filter((r) => r.url.includes('/media/'))).toEqual([]);
    second.transport.stop();

    requests = [];
    const unreadable = await photoEvent({}, undefined, new Uint8Array(3000).fill(7));
    const third = await open(unreadable.content, withHooks());
    await vi.waitFor(() => expect(third.message()!.text).toMatch(/^Not shown: unsupported: /));
    third.transport.stop();
  });

  it('refuses a GIF whose frame is larger than its 1×1 screen; control: a normal animated GIF is shown', async () => {
    const crafted = new Uint8Array(readFileSync(new URL('./fixtures/gif-screen-1x1-frame-6000x5000.gif', import.meta.url)));
    const bomb = await photoEvent({ info: { mimetype: 'image/gif', w: 1, h: 1 } }, undefined, crafted);
    const first = await open(bomb.content, withHooks());
    await vi.waitFor(() => expect(first.message()!.text).toMatch(/^Not shown: unsupported: /));
    expect(first.message()!.media).toBeUndefined();
    first.transport.stop();

    const animated = gif(320, 240, Array.from({ length: 12 }, (_, i) => ({ left: i, width: 300, height: 240 })));
    const normal = await photoEvent({ info: { mimetype: 'image/gif', w: 320, h: 240 } }, undefined, animated);
    const second = await open(normal.content, withHooks());
    await vi.waitFor(() => expect(second.message()!.media).toBeDefined());
    second.transport.stop();
  });

  it('control: a photo at exactly maxPixels is shown', async () => {
    const { content } = await photoEvent();
    const { transport, message } = await open(content, withHooks({ maxPixels: 640 * 480 }));
    await vi.waitFor(() => expect(message()!.media).toBeDefined());
    transport.stop();
  });

  it('rejects a verify that is not a function, so the check is never skipped', async () => {
    const { content } = await photoEvent();
    for (const verify of [{}, 'x', 1, true, null]) {
      await expect(open(content, withHooks({ verify: verify as never })), String(verify)).rejects.toThrow(
        'encryptedMedia.verify must be a function'
      );
    }
  });

  it('an unavailable photo can be retried; refused ones cannot', async () => {
    const { content, bytes } = await photoEvent();
    served.set(DOWNLOAD, () => new Response('', { status: 500 }));
    const statuses: any[] = [];
    const { transport, message } = await open(
      content,
      withHooks({
        placeholderText: (status) => {
          statuses.push(status);
          return status.state === 'loading' ? 'Loading photo…' : `Not shown: ${status.refusal.code}`;
        },
      })
    );
    await vi.waitFor(() => expect(message()!.text).toBe('Not shown: unavailable'));
    const refusal = statuses.filter((s) => s.state === 'refused').pop().refusal;
    expect(typeof refusal.retry).toBe('function');
    served.set(DOWNLOAD, () => new Response(bytes.slice(0), { status: 200 }));
    refusal.retry();
    await vi.waitFor(() => expect(message()!.media).toBeDefined());
    expect(await blobText(message()!.media!.url)).toEqual(PHOTO);
    transport.stop();

    const refusedStatuses: any[] = [];
    const again = await photoEvent();
    const second = await open(
      again.content,
      withHooks({
        verify: async () => ({ ok: false, reason: 'no' }),
        placeholderText: (status) => {
          refusedStatuses.push(status);
          return status.state;
        },
      })
    );
    await vi.waitFor(() => expect(second.message()!.text).toBe('refused'));
    expect(refusedStatuses.filter((s) => s.state === 'refused').pop().refusal.retry).toBeUndefined();
    second.transport.stop();
  });

  it('fails closed on every broken step', async () => {
    const cases: Array<[string, () => Promise<Record<string, unknown>>, Partial<MatrixEncryptedMediaOptions>, string]> = [
      ['changed byte', async () => (await photoEvent({}, (c) => { c[5] ^= 1; })).content, {}, 'invalid'],
      ['verify throws', async () => (await photoEvent()).content, { verify: () => { throw new Error('x'); } }, 'unavailable'],
      ['verify hangs', async () => (await photoEvent()).content, { verify: () => new Promise(() => {}), timeoutMs: 30 }, 'unavailable'],
      ['verify nonsense', async () => (await photoEvent()).content, { verify: async () => ({ ok: 'yes' }) as never }, 'invalid'],
      ['svg', async () => (await photoEvent({ info: { mimetype: 'image/svg+xml' } })).content, {}, 'unsupported'],
      ['no mimetype', async () => (await photoEvent({ info: {} })).content, {}, 'unsupported'],
      ['too big', async () => (await photoEvent()).content, { maxBytes: 100 }, 'unsupported'],
      ['too big, size understated', async () => (await photoEvent({ info: { mimetype: 'image/jpeg', size: 10 } })).content, { maxBytes: 100 }, 'unsupported'],
      ['v1 file', async () => { const e = await photoEvent(); return { ...e.content, file: { ...(e.content.file as object), v: 'v1' } }; }, {}, 'invalid'],
      ['http url', async () => { const e = await photoEvent(); return { ...e.content, file: { ...(e.content.file as object), url: 'https://x/y' } }; }, {}, 'invalid'],
      ['server error', async () => { const e = await photoEvent(); served.set(DOWNLOAD, () => new Response('', { status: 500 })); return e.content; }, {}, 'unavailable'],
      ['not found anywhere', async () => { const e = await photoEvent(); served.delete(DOWNLOAD); return e.content; }, {}, 'unavailable'],
    ];
    for (const [name, make, extra, code] of cases) {
      const content = await make();
      const { transport, message } = await open(content, withHooks(extra));
      await vi.waitFor(() => expect(message()!.text, name).toMatch(new RegExp(`^Not shown: ${code}: .+`)));
      expect(message()!.media, name).toBeUndefined();
      transport.stop();
    }
  });

  it('without placeholderText, a photo not shown keeps its body as text', async () => {
    const { content } = await photoEvent({}, (c) => { c[0] ^= 1; });
    const { transport, message } = await open(content, { encryptedMedia: { upload: async () => ({ ok: false, reason: 'x' }) } });
    expect(message()!.text).toBe('beach.jpg');
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(message()!.text).toBe('beach.jpg');
    expect(message()!.media).toBeUndefined();
    transport.stop();
  });

  it('control: left out, the message is as before and nothing is downloaded', async () => {
    const { content } = await photoEvent();
    const { transport, message } = await open(content);
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(message()).toMatchObject({ id: '$photo', text: 'beach.jpg' });
    expect(message()!.media).toBeUndefined();
    expect(requests.filter((r) => r.url.includes('/media/'))).toEqual([]);
    transport.stop();
  });

  it('control: an unencrypted photo (content.url) is projected as before, with or without the option', async () => {
    const content = { msgtype: 'm.image', body: 'plain.jpg', url: 'mxc://hs.test/plain', info: { mimetype: 'image/jpeg', size: 10 } };
    const seen: unknown[] = [];
    for (const options of [undefined, withHooks()]) {
      const { transport, message } = await open(content, options, false);
      await new Promise((resolve) => setTimeout(resolve, 20));
      seen.push(message());
      transport.stop();
    }
    expect((seen[0] as any).media).toEqual({
      kind: 'image',
      url: `${HS}/_matrix/media/v3/download/hs.test/plain`,
      name: 'plain.jpg',
      mimeType: 'image/jpeg',
      size: 10,
      width: undefined,
      height: undefined,
    });
    expect(seen[1]).toEqual(seen[0]);
    expect(requests.filter((r) => r.url.includes('/media/'))).toEqual([]);
  });
});
