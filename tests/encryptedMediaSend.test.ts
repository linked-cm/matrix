import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as sdk from 'matrix-js-sdk';
import { decryptAttachment } from '../src/attachment.js';
import { readFileSync } from 'node:fs';
import { gif, jpeg } from './imageFixtures.js';
import { callHook, prepareEncryptedPhoto } from '../src/encryptedMedia.js';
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
const PHOTO = jpeg(640, 480, 4096);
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
let fetches: Array<{ url: string; body?: string }> = [];
let sdkSaysEncrypted: boolean | undefined;

function room(client: sdk.MatrixClient, id: string, encrypted: boolean, myLevel = 50) {
  const r = new sdk.Room(id, client, ME);
  r.currentState.setStateEvents([
    new sdk.MatrixEvent({ type: 'org.example.room', state_key: '', sender: RELAY, room_id: id, event_id: `$m${id}`, content: { tier: 'personal' } }),
    new sdk.MatrixEvent({ type: 'm.room.power_levels', state_key: '', sender: RELAY, room_id: id, event_id: `$p${id}`, content: { users: { [RELAY]: 100, [ME]: myLevel }, events_default: 50, users_default: 0 } }),
    ...(encrypted
      ? [new sdk.MatrixEvent({ type: 'm.room.encryption', state_key: '', sender: RELAY, room_id: id, event_id: `$e${id}`, content: { algorithm: 'm.megolm.v1.aes-sha2' } })]
      : []),
  ]);
  return r;
}

beforeEach(() => {
  cryptoAvailable = true;
  sdkSaysEncrypted = undefined;
  warnings = [];
  fetches = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      fetches.push({ url: String(input instanceof Request ? input.url : input), body: init?.body as string | undefined });
      return new Response('{"event_id":"$relayed"}', { status: 200 });
    })
  );
  vi.spyOn(sdk.MatrixClient.prototype, 'getRoom').mockImplementation((id: string | undefined) => rooms.find((r) => r.roomId === id) ?? null);
  (sdk.MatrixClient.prototype as any).isRoomEncrypted = function (id: string) {
    return sdkSaysEncrypted ?? rooms.find((r) => r.roomId === id)?.currentState.getStateEvents('m.room.encryption', '') != null;
  };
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
  delete (sdk.MatrixClient.prototype as any).isRoomEncrypted;
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const ENFORCED = (allowDirectEncryptedRooms: boolean) => ({
  mode: 'relay' as const,
  policyId: 'p1',
  sendRoute: '/api/matrix/send',
  allowDirectEncryptedRooms,
});

async function open(
  options?: MatrixMessagingOptions,
  setup: { enforcement?: ReturnType<typeof ENFORCED>; myLevel?: number } = {}
) {
  const client = sdk.createClient({ baseUrl: HS, userId: ME, accessToken: 't', deviceId: 'D' });
  rooms = [room(client, SECRET, true, setup.myLevel), room(client, OPEN, false, setup.myLevel)];
  const transport = await createMatrixMessaging(
    {
      webId: 'https://id.example/me',
      mxid: ME,
      accessToken: 't',
      deviceId: 'D',
      homeserverUrl: HS,
      ...(setup.enforcement ? { enforcement: setup.enforcement } : {}),
    },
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
    for (const [name, upload, extra] of [
      ['file', photo({ kind: 'file' }), {}],
      ['svg', photo({ mimeType: 'image/svg+xml' }), {}],
      ['too big', photo(), { maxBytes: 100 }],
      ['too many pixels (default cap)', photo({ blob: new Blob([jpeg(5000, 5000, 600)]) }), {}],
      ['too many pixels (maxPixels)', photo(), { maxPixels: 640 * 479 }],
      ['no readable header', photo({ blob: new Blob([new Uint8Array(4096).fill(7)]) }), {}],
      ['header of another type', photo({ mimeType: 'image/png' }), {}],
    ] as const) {
      const h = hooks(async () => ({ ok: true, url: 'mxc://hs.test/c' }), extra as Partial<MatrixEncryptedMediaOptions>);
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

  it('control: a photo at exactly maxPixels is sent', async () => {
    const h = hooks(async () => ({ ok: true, url: 'mxc://hs.test/c' }), { maxPixels: 640 * 480 });
    const transport = await open(h.options);
    transport.sendMedia!(SECRET, photo());
    await vi.waitFor(() => expect(sendEvent).toHaveBeenCalledTimes(1));
    expect(h.refusals).toEqual([]);
    transport.stop();
  });

  it('rejects an encryptedMedia object whose hooks are not functions', async () => {
    const upload = async () => ({ ok: true as const, url: 'mxc://hs.test/c' });
    await expect(open({ encryptedMedia: {} as never })).rejects.toThrow('encryptedMedia.upload must be a function');
    await expect(open({ encryptedMedia: { upload: 'x' } as never })).rejects.toThrow('encryptedMedia.upload must be a function');
    for (const hook of ['verify', 'onSendRefused', 'placeholderText']) {
      for (const value of [{}, 'x', 1, true, null]) {
        await expect(open({ encryptedMedia: { upload, [hook]: value } as never }), `${hook}=${String(value)}`).rejects.toThrow(
          `encryptedMedia.${hook} must be a function`
        );
      }
    }
  });

  it('control: hooks that are functions, or left out, are accepted', async () => {
    const upload = async () => ({ ok: true as const, url: 'mxc://hs.test/c' });
    for (const encryptedMedia of [
      { upload },
      { upload, verify: () => ({ ok: true as const }), onSendRefused: () => {}, placeholderText: () => 'x' },
      { upload, verify: undefined, onSendRefused: undefined, placeholderText: undefined },
    ]) {
      const transport = await open({ encryptedMedia });
      transport.stop();
    }
  });

  it('sendMedia after stop() never reads the photo, checks crypto or calls the upload hook', async () => {
    const h = hooks(async () => ({ ok: true, url: 'mxc://hs.test/c' }));
    const transport = await open(h.options);
    transport.stop();
    const blob = new Blob([PHOTO], { type: 'image/jpeg' });
    const read = vi.spyOn(blob, 'arrayBuffer');
    const crypto = vi.mocked(sdk.MatrixClient.prototype.getCrypto);
    const checks = crypto.mock.calls.length;
    transport.sendMedia!(SECRET, photo({ blob }));
    await settle();
    expect(crypto.mock.calls.length).toBe(checks);
    expect(read).not.toHaveBeenCalled();
    expect(h.upload).not.toHaveBeenCalled();
    expect(sendEvent).not.toHaveBeenCalled();
    expect(h.refusals).toEqual([]);
  });

  it('a hook is never started once the stop signal has fired', async () => {
    const stop = new AbortController();
    stop.abort();
    const run = vi.fn(async () => 'x');
    await expect(callHook(run, stop.signal, 1000)).rejects.toMatchObject({ code: 'unavailable' });
    expect(run).not.toHaveBeenCalled();

    const blob = new Blob([PHOTO], { type: 'image/jpeg' });
    const read = vi.spyOn(blob, 'arrayBuffer');
    const upload = vi.fn(async () => ({ ok: true as const, url: 'mxc://hs.test/c' }));
    await expect(
      prepareEncryptedPhoto(SECRET, photo({ blob }) as never, { upload }, { mxid: ME, deviceId: 'D', stopSignal: stop.signal })
    ).rejects.toMatchObject({ code: 'unavailable' });
    expect(read).not.toHaveBeenCalled();
    expect(upload).not.toHaveBeenCalled();
  });

  it('control: with the stop signal not fired, the hook runs', async () => {
    const run = vi.fn(async () => 'x');
    await expect(callHook(run, new AbortController().signal, 1000)).resolves.toBe('x');
    expect(run).toHaveBeenCalledTimes(1);
  });
});

describe('encryptedMedia sends only end to end', () => {
  it('a relay-locked room without direct encrypted sends refuses, and nothing reaches the relay or the hook', async () => {
    for (const [name, setup] of [
      ['relay policy without direct encrypted sends', { enforcement: ENFORCED(false) }],
      ['direct sends allowed, but below the post level', { enforcement: ENFORCED(true), myLevel: 0 }],
      ['relay policy without direct sends, below the post level', { enforcement: ENFORCED(false), myLevel: 0 }],
    ] as const) {
      fetches = [];
      sendEvent.mockClear();
      const h = hooks(async () => ({ ok: true, url: 'mxc://hs.test/c' }));
      const transport = await open(h.options, setup);
      transport.sendMedia!(SECRET, photo());
      await vi.waitFor(() => expect(h.refusals, name).toHaveLength(1));
      expect((h.refusals[0] as any).code, name).toBe('unsupported');
      expect((h.refusals[0] as any).reason, name).toMatch(/end-to-end encrypted/);
      expect((h.refusals[0] as any).retry, name).toBeUndefined();
      expect(h.upload, name).not.toHaveBeenCalled();
      expect(sendEvent, name).not.toHaveBeenCalled();
      expect(fetches.filter((f) => f.url.includes('/api/matrix/send')), name).toEqual([]);
      transport.stop();
    }
  });

  it('refuses when the SDK does not see the room as encrypted', async () => {
    sdkSaysEncrypted = false;
    const h = hooks(async () => ({ ok: true, url: 'mxc://hs.test/c' }));
    const transport = await open(h.options);
    transport.sendMedia!(SECRET, photo());
    await vi.waitFor(() => expect(h.refusals).toHaveLength(1));
    expect((h.refusals[0] as any).code).toBe('unsupported');
    expect(h.upload).not.toHaveBeenCalled();
    transport.stop();
  });

  it('refuses after the upload if the room stopped being sendable end to end meanwhile', async () => {
    let release!: () => void;
    const h = hooks(async () => {
      await new Promise<void>((resolve) => (release = resolve));
      return { ok: true, url: 'mxc://hs.test/c' };
    });
    const transport = await open(h.options);
    transport.sendMedia!(SECRET, photo());
    await vi.waitFor(() => expect(h.upload).toHaveBeenCalledTimes(1));
    sdkSaysEncrypted = false;
    release();
    await vi.waitFor(() => expect(h.refusals).toHaveLength(1));
    expect((h.refusals[0] as any).code).toBe('unsupported');
    expect(sendEvent).not.toHaveBeenCalled();
    expect(fetches.filter((f) => f.url.includes('/api/matrix/send'))).toEqual([]);
    transport.stop();
  });

  it("the sender's own photo shows at once, with or without a relay policy", async () => {
    for (const [name, setup] of [
      ['no relay policy', {}],
      ['relay policy, direct encrypted sends allowed', { enforcement: ENFORCED(true) }],
    ] as const) {
      sendEvent.mockClear();
      const h = hooks(async () => ({ ok: true, url: 'mxc://hs.test/c' }));
      const transport = await open(h.options, setup);
      transport.sendMedia!(SECRET, photo());
      await vi.waitFor(() => expect(sendEvent, name).toHaveBeenCalledTimes(1));
      await vi.waitFor(() => expect(transport.messages(SECRET).some((m) => m.id === '$sent'), name).toBe(true));
      const echo = transport.messages(SECRET).find((m) => m.id === '$sent')!;
      expect(echo.mine, name).toBe(true);
      transport.stop();
    }
  });

  it('refuses to send a GIF whose frame is larger than its screen and maxPixels', async () => {
    const crafted = readFileSync(new URL('./fixtures/gif-screen-1x1-frame-6000x5000.gif', import.meta.url));
    const h = hooks(async () => ({ ok: true, url: 'mxc://hs.test/c' }));
    const transport = await open(h.options);
    transport.sendMedia!(SECRET, photo({ blob: new Blob([new Uint8Array(crafted)]), mimeType: 'image/gif', name: 'x.gif' }));
    await vi.waitFor(() => expect(h.refusals).toHaveLength(1));
    expect((h.refusals[0] as any).code).toBe('unsupported');
    expect(h.upload).not.toHaveBeenCalled();
    transport.stop();

    const ok = hooks(async () => ({ ok: true, url: 'mxc://hs.test/c' }));
    const second = await open(ok.options);
    const animated = gif(320, 240, Array.from({ length: 12 }, () => ({ width: 320, height: 240 })));
    second.sendMedia!(SECRET, photo({ blob: new Blob([animated]), mimeType: 'image/gif', name: 'a.gif' }));
    await vi.waitFor(() => expect(sendEvent).toHaveBeenCalled());
    expect(ok.refusals).toEqual([]);
    second.stop();
  });

  it('control: with direct encrypted sends allowed at post level, or no relay policy, the client sends it with Megolm', async () => {
    for (const [name, setup] of [
      ['relay policy, direct encrypted sends allowed', { enforcement: ENFORCED(true) }],
      ['no relay policy', {}],
    ] as const) {
      fetches = [];
      sendEvent.mockClear();
      const h = hooks(async () => ({ ok: true, url: 'mxc://hs.test/c' }));
      const transport = await open(h.options, setup);
      transport.sendMedia!(SECRET, photo());
      await vi.waitFor(() => expect(sendEvent, name).toHaveBeenCalledTimes(1));
      expect(h.refusals, name).toEqual([]);
      expect(fetches.filter((f) => f.url.includes('/api/matrix/send')), name).toEqual([]);
      transport.stop();
    }
  });

  it('control: text in a relay-locked room still goes through the relay, as before', async () => {
    const h = hooks(async () => ({ ok: true, url: 'mxc://hs.test/c' }));
    const transport = await open(h.options, { enforcement: ENFORCED(false), myLevel: 0 });
    transport.send(SECRET, 'hello');
    await vi.waitFor(() => expect(fetches.filter((f) => f.url.includes('/api/matrix/send'))).toHaveLength(1));
    expect(h.upload).not.toHaveBeenCalled();
    transport.stop();
  });
});

describe('encryptedMedia retry', () => {
  it('an unavailable upload can be retried, with a fresh key', async () => {
    let attempt = 0;
    const h = hooks(async () => {
      attempt += 1;
      if (attempt === 1) throw new Error('offline');
      return { ok: true, url: 'mxc://hs.test/c' };
    });
    const transport = await open(h.options);
    transport.sendMedia!(SECRET, photo());
    await vi.waitFor(() => expect(h.refusals).toHaveLength(1));
    const first = h.refusals[0] as any;
    expect(first.code).toBe('unavailable');
    expect(typeof first.retry).toBe('function');
    first.retry();
    await vi.waitFor(() => expect(sendEvent).toHaveBeenCalledTimes(1));
    const keys = h.upload.mock.calls.map((c: any[]) => c[0].file.key.k);
    expect(keys).toHaveLength(2);
    expect(keys[0]).not.toBe(keys[1]);
    expect(h.refusals).toHaveLength(1);
    transport.stop();
  });

  it('a send-failed photo can be retried', async () => {
    sendEvent.mockRejectedValueOnce(new Error('network'));
    const h = hooks(async () => ({ ok: true, url: 'mxc://hs.test/c' }));
    const transport = await open(h.options);
    transport.sendMedia!(SECRET, photo());
    await vi.waitFor(() => expect(h.refusals).toHaveLength(1));
    expect((h.refusals[0] as any).code).toBe('send-failed');
    (h.refusals[0] as any).retry();
    await vi.waitFor(() => expect(sendEvent).toHaveBeenCalledTimes(2));
    expect(h.refusals).toHaveLength(1);
    transport.stop();
  });

  it('refused, invalid and unsupported have no retry; retry after stop() does nothing', async () => {
    for (const [answer, upload] of [
      [async () => ({ ok: false, reason: 'no' }), photo()],
      [async () => ({ ok: true, url: 'https://x' }), photo()],
      [async () => ({ ok: true, url: 'mxc://hs.test/c' }), photo({ mimeType: 'image/svg+xml' })],
    ] as const) {
      const h = hooks(answer as never);
      const transport = await open(h.options);
      transport.sendMedia!(SECRET, upload as never);
      await vi.waitFor(() => expect(h.refusals).toHaveLength(1));
      expect((h.refusals[0] as any).retry).toBeUndefined();
      transport.stop();
    }
    const h = hooks(async () => {
      throw new Error('offline');
    });
    const transport = await open(h.options);
    transport.sendMedia!(SECRET, photo());
    await vi.waitFor(() => expect(h.refusals).toHaveLength(1));
    transport.stop();
    (h.refusals[0] as any).retry();
    await settle();
    expect(h.upload).toHaveBeenCalledTimes(1);
  });

});

describe('encryptedMedia controls', () => {
  it('control: left out (or not an object), an encrypted room drops the photo as before', async () => {
    for (const value of [undefined, null, false, 'x', 1] as unknown[]) {
      warnings = [];
      sendEvent.mockClear();
      uploadContent.mockClear();
      const transport = await open(value === undefined ? undefined : { encryptedMedia: value as never });
      const returned = transport.sendMedia!(SECRET, photo());
      expect(returned, String(value)).toBeUndefined();
      await settle();
      expect(warnings.filter((w) => w.startsWith('[matrix]')), String(value)).toEqual([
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
