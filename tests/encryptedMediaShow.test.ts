import { resolveObjectURL } from 'node:buffer';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as sdk from 'matrix-js-sdk';
import { encryptAttachment } from '../src/attachment.js';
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
const PHOTO = new Uint8Array(Array.from({ length: 3000 }, (_, i) => (i * 7) % 256));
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

async function photoEvent(overrides: Record<string, unknown> = {}, mutateCipher?: (c: Uint8Array) => void) {
  const { ciphertext, file } = await encryptAttachment(PHOTO);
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

async function open(content: Record<string, unknown>, options?: MatrixMessagingOptions) {
  const client = sdk.createClient({ baseUrl: HS, userId: ME, accessToken: 'tok-me', deviceId: 'D' });
  const room = new sdk.Room(ROOM, client, ME);
  room.currentState.setStateEvents([
    new sdk.MatrixEvent({ type: 'org.example.room', state_key: '', sender: RELAY, room_id: ROOM, event_id: '$marker', content: { tier: 'personal' } }),
    new sdk.MatrixEvent({ type: 'm.room.encryption', state_key: '', sender: RELAY, room_id: ROOM, event_id: '$enc', content: { algorithm: 'm.megolm.v1.aes-sha2' } }),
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
  return { transport, message };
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
      const { transport, message } = await open(content, options);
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
