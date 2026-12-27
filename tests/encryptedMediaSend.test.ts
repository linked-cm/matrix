import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as sdk from 'matrix-js-sdk';
import { decryptAttachment } from '../src/attachment.js';
import {
  createMatrixMessaging,
  type MatrixEncryptedMediaOptions,
  type MatrixMessagingOptions,
} from '../src/client.js';

// Sending photos into encrypted rooms with `encryptedMedia`. The photo is
// encrypted on the device; the app's `upload` hook gets only ciphertext and
// decides. Only `{ ok: true, url: mxc }` sends an event; everything else sends
// nothing and tells the app why. Left out, an encrypted room drops the photo
// as in 3.5.0, and unencrypted rooms are unchanged either way.
// Real matrix-js-sdk client and rooms; `sendEvent`, `uploadContent`,
// `initRustCrypto` and `getCrypto` are stand-ins.

const HS = 'http://hs.test';
const ME = '@p_me:chat.example.org';
const RELAY = '@relay:chat.example.org';
const NS = {
  serverName: 'chat.example.org',
  roomMarkerType: 'org.example.room',
  actorContentField: 'org.example.actor',
  botUserIds: [RELAY],
};
const SECRET = '!secret:chat.example.org';
const OPEN = '!open:chat.example.org';
const PHOTO = new Uint8Array(Array.from({ length: 4096 }, (_, i) => i % 251));
const photo = (extra: Record<string, unknown> = {}) => ({
  kind: 'image' as const,
  blob: new Blob([PHOTO], { type: 'image/jpeg' }),
  name: 'beach.jpg',
  mimeType: 'image/jpeg',
  width: 640,
  height: 480,
  ...extra,
});

let rooms: sdk.Room[] = [];
let cryptoAvailable = true;
let sendEvent: ReturnType<typeof vi.fn>;
let uploadContent: ReturnType<typeof vi.fn>;
let warnings: string[] = [];

function room(client: sdk.MatrixClient, id: string, encrypted: boolean) {
  const r = new sdk.Room(id, client, ME);
  r.currentState.setStateEvents([
    new sdk.MatrixEvent({ type: 'org.example.room', state_key: '', sender: RELAY, room_id: id, event_id: `$m${id}`, content: { tier: 'personal' } }),
    ...(encrypted
      ? [new sdk.MatrixEvent({ type: 'm.room.encryption', state_key: '', sender: RELAY, room_id: id, event_id: `$e${id}`, content: { algorithm: 'm.megolm.v1.aes-sha2' } })]
      : []),
  ]);
  return r;
}

beforeEach(() => {
  cryptoAvailable = true;
  warnings = [];
  vi.stubGlobal('fetch', vi.fn(async () => new Response('{}', { status: 200 })));
  vi.spyOn(console, 'warn').mockImplementation((...args: unknown[]) => {
    warnings.push(args.map(String).join(' '));
  });
  vi.spyOn(sdk.MatrixClient.prototype, 'startClient').mockResolvedValue(undefined as never);
  vi.spyOn(sdk.MatrixClient.prototype, 'initRustCrypto').mockResolvedValue(undefined as never);
  vi.spyOn(sdk.MatrixClient.prototype, 'getCrypto').mockImplementation(
    () => (cryptoAvailable ? ({} as never) : undefined)
  );
  vi.spyOn(sdk.MatrixClient.prototype, 'getRooms').mockImplementation(() => rooms);
  sendEvent = vi.fn(async () => ({ event_id: '$sent' }));
  uploadContent = vi.fn(async () => ({ content_uri: 'mxc://hs.test/plain' }));
  vi.spyOn(sdk.MatrixClient.prototype, 'sendEvent').mockImplementation(sendEvent as never);
  vi.spyOn(sdk.MatrixClient.prototype, 'uploadContent').mockImplementation(uploadContent as never);
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

async function open(options?: MatrixMessagingOptions) {
  const client = sdk.createClient({ baseUrl: HS, userId: ME, accessToken: 't', deviceId: 'D' });
  rooms = [room(client, SECRET, true), room(client, OPEN, false)];
  const transport = await createMatrixMessaging(
    { webId: 'https://id.example/me', mxid: ME, accessToken: 't', deviceId: 'D', homeserverUrl: HS },
    NS,
    options
  );
  transport.mutate(() => {});
  return transport;
}

function hooks(answer: MatrixEncryptedMediaOptions['upload'], extra: Partial<MatrixEncryptedMediaOptions> = {}) {
  const refusals: unknown[] = [];
  const upload = vi.fn(answer);
  return {
    refusals,
    upload,
    options: { encryptedMedia: { upload, onSendRefused: (r: unknown) => refusals.push(r), ...extra } },
  };
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 20));

describe('encryptedMedia send', () => {
  it('encrypts on the device, hands only ciphertext to the hook, and sends the encrypted file event', async () => {
    const h = hooks(async () => ({ ok: true, url: 'mxc://hs.test/cipher', content: { 'org.example.receipt': { sig: 'r' } } }));
    const transport = await open(h.options);
    transport.sendMedia!(SECRET, photo({ originalDigests: { sha256: 'orig' } }) as never);
    await vi.waitFor(() => expect(sendEvent).toHaveBeenCalledTimes(1));

    const [item, context] = h.upload.mock.calls[0] as any[];
    expect(item.threadId).toBe(SECRET);
    expect(item.upload.originalDigests).toEqual({ sha256: 'orig' }); // the app's own fields pass through
    expect(Object.keys(item.file).sort()).toEqual(['hashes', 'iv', 'key', 'v']);
    const cipherBytes = new Uint8Array(await item.ciphertext.arrayBuffer());
    expect(cipherBytes).not.toEqual(PHOTO);
    expect(context.mxid).toBe(ME);
    expect(context.deviceId).toBe('D');
    expect(context.signal.aborted).toBe(false);

    const [roomId, type, content] = sendEvent.mock.calls[0] as any[];
    expect([roomId, type]).toEqual([SECRET, 'm.room.message']);
    expect(content).toEqual({
      'org.example.receipt': { sig: 'r' },
      msgtype: 'm.image',
      body: 'beach.jpg',
      file: { ...item.file, url: 'mxc://hs.test/cipher' },
      info: { mimetype: 'image/jpeg', size: PHOTO.byteLength, w: 640, h: 480 },
    });
    expect(content.url).toBeUndefined();
    expect(new Uint8Array(await decryptAttachment(cipherBytes, content.file))).toEqual(PHOTO);
    expect(uploadContent).not.toHaveBeenCalled();
    expect(h.refusals).toEqual([]);
    transport.stop();
  });

  it("the hook's extra content never replaces the event's own fields", async () => {
    const h = hooks(async () => ({
      ok: true,
      url: 'mxc://hs.test/cipher',
      content: { msgtype: 'm.text', body: 'x', url: 'mxc://hs.test/plain', file: {}, info: {}, 'm.relates_to': {}, 'm.new_content': {}, extra: 1 },
    }));
    const transport = await open(h.options);
    transport.sendMedia!(SECRET, photo());
    await vi.waitFor(() => expect(sendEvent).toHaveBeenCalledTimes(1));
    const content = sendEvent.mock.calls[0]![2] as any;
    expect(content.msgtype).toBe('m.image');
    expect(content.body).toBe('beach.jpg');
    expect(content.url).toBeUndefined();
    expect(content.file.url).toBe('mxc://hs.test/cipher');
    expect(content.info.mimetype).toBe('image/jpeg');
    expect(content['m.relates_to']).toBeUndefined();
    expect(content['m.new_content']).toBeUndefined();
    expect(content.extra).toBe(1);
    transport.stop();
  });

  it("a refusal sends nothing and passes the app's reason on", async () => {
    const h = hooks(async () => ({ ok: false, reason: 'This photo was not sent.' }));
    const transport = await open(h.options);
    transport.sendMedia!(SECRET, photo());
    await vi.waitFor(() => expect(h.refusals).toHaveLength(1));
    expect(h.refusals[0]).toEqual({ threadId: SECRET, code: 'refused', reason: 'This photo was not sent.' });
    expect(sendEvent).not.toHaveBeenCalled();
    transport.stop();
  });

  it('fails closed when the hook throws, rejects, times out or answers nonsense', async () => {
    const cases: Array<[string, MatrixEncryptedMediaOptions['upload'], string, Partial<MatrixEncryptedMediaOptions>?]> = [
      ['throws', () => { throw new Error('offline'); }, 'unavailable'],
      ['rejects', async () => { throw new TypeError('Failed to fetch'); }, 'unavailable'],
      ['hangs', () => new Promise(() => {}), 'unavailable', { timeoutMs: 30 }],
      ['no url', async () => ({ ok: true }) as never, 'invalid'],
      ['http url', async () => ({ ok: true, url: 'https://hs.test/cipher' }), 'invalid'],
      ['truthy ok', async () => ({ ok: 'yes', url: 'mxc://hs.test/c' }) as never, 'invalid'],
      ['undefined', async () => undefined as never, 'invalid'],
      ['ok false, no reason', async () => ({ ok: false }) as never, 'refused'],
    ];
    for (const [name, answer, code, extra] of cases) {
      sendEvent.mockClear();
      const h = hooks(answer, extra);
      const transport = await open(h.options);
      transport.sendMedia!(SECRET, photo());
      await vi.waitFor(() => expect(h.refusals, name).toHaveLength(1));
      expect((h.refusals[0] as any).code, name).toBe(code);
      expect(typeof (h.refusals[0] as any).reason, name).toBe('string');
      expect((h.refusals[0] as any).reason.length, name).toBeGreaterThan(0);
      expect(sendEvent, name).not.toHaveBeenCalled();
      transport.stop();
    }
  });

  it('refuses files, other types and oversize photos before calling the hook', async () => {
    for (const [name, upload] of [
      ['file', photo({ kind: 'file' })],
      ['svg', photo({ mimeType: 'image/svg+xml' })],
      ['too big', photo()],
    ] as const) {
      const h = hooks(async () => ({ ok: true, url: 'mxc://hs.test/c' }), name === 'too big' ? { maxBytes: 100 } : {});
      const transport = await open(h.options);
      transport.sendMedia!(SECRET, upload as never);
      await vi.waitFor(() => expect(h.refusals, name).toHaveLength(1));
      expect((h.refusals[0] as any).code, name).toBe('unsupported');
      expect(h.upload, name).not.toHaveBeenCalled();
      expect(sendEvent, name).not.toHaveBeenCalled();
      transport.stop();
    }
  });

  it('refuses when encryption is not ready, before calling the hook', async () => {
    cryptoAvailable = false;
    const h = hooks(async () => ({ ok: true, url: 'mxc://hs.test/c' }));
    const transport = await open(h.options);
    transport.sendMedia!(SECRET, photo());
    await vi.waitFor(() => expect(h.refusals).toHaveLength(1));
    expect((h.refusals[0] as any).code).toBe('unavailable');
    expect(h.upload).not.toHaveBeenCalled();
    transport.stop();
  });

  it('a failed send after the upload is reported as send-failed', async () => {
    sendEvent.mockRejectedValue(new Error('M_FORBIDDEN'));
    const h = hooks(async () => ({ ok: true, url: 'mxc://hs.test/c' }));
    const transport = await open(h.options);
    transport.sendMedia!(SECRET, photo());
    await vi.waitFor(() => expect(h.refusals).toHaveLength(1));
    expect((h.refusals[0] as any).code).toBe('send-failed');
    transport.stop();
  });

  it('stop() aborts the hook and sends nothing', async () => {
    let seen: AbortSignal | undefined;
    let release!: () => void;
    const h = hooks(async (_item, { signal }) => {
      seen = signal;
      await new Promise<void>((resolve) => (release = resolve));
      return { ok: true, url: 'mxc://hs.test/c' };
    });
    const transport = await open(h.options);
    transport.sendMedia!(SECRET, photo());
    await vi.waitFor(() => expect(seen).toBeDefined());
    transport.stop();
    expect(seen!.aborted).toBe(true);
    release();
    await settle();
    expect(sendEvent).not.toHaveBeenCalled();
    expect(h.refusals).toEqual([]);
  });

  it('rejects an encryptedMedia object without an upload function', async () => {
    await expect(open({ encryptedMedia: {} as never })).rejects.toThrow('encryptedMedia.upload must be a function');
    await expect(open({ encryptedMedia: { upload: 'x' } as never })).rejects.toThrow('encryptedMedia.upload must be a function');
  });

  it('control: left out (or not an object), an encrypted room drops the photo as before', async () => {
    for (const value of [undefined, null, false, 'x', 1] as unknown[]) {
      warnings = [];
      sendEvent.mockClear();
      uploadContent.mockClear();
      const transport = await open(value === undefined ? undefined : { encryptedMedia: value as never });
      const returned = transport.sendMedia!(SECRET, photo());
      expect(returned, String(value)).toBeUndefined();
      await settle();
      expect(warnings, String(value)).toEqual([
        '[matrix] media into encrypted or unprojected rooms is not supported yet — dropped',
      ]);
      expect(uploadContent, String(value)).not.toHaveBeenCalled();
      expect(sendEvent, String(value)).not.toHaveBeenCalled();
      transport.stop();
    }
  });

  it('control: unencrypted rooms send exactly as before, with or without the option', async () => {
    const sent: unknown[] = [];
    for (const options of [undefined, hooks(async () => ({ ok: true, url: 'mxc://hs.test/c' })).options]) {
      sendEvent.mockClear();
      uploadContent.mockClear();
      const transport = await open(options as MatrixMessagingOptions | undefined);
      transport.sendMedia!(OPEN, photo());
      await vi.waitFor(() => expect(sendEvent).toHaveBeenCalledTimes(1));
      expect(uploadContent).toHaveBeenCalledTimes(1);
      sent.push(sendEvent.mock.calls[0]);
      transport.stop();
    }
    expect(sent[0]).toEqual([
      OPEN,
      'm.room.message',
      {
        msgtype: 'm.image',
        body: 'beach.jpg',
        url: 'mxc://hs.test/plain',
        info: { mimetype: 'image/jpeg', size: PHOTO.byteLength, w: 640, h: 480 },
      },
    ]);
    expect(sent[1]).toEqual(sent[0]);
  });
});
