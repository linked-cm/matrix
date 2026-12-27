import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// The crypto options are opt-in: `cryptoCallbacks` reaches `createClient`,
// `cryptoDatabasePrefix` reaches `initRustCrypto`, and `onCrypto` gets the
// client's crypto API once the first sync completes. Each is paired with a
// control showing the 3.4.0 behaviour when it is left out. The tests run the
// real `createClient` and `startClient` against a stubbed fetch; only
// `initRustCrypto` (WebAssembly and IndexedDB) and `getCrypto` are stand-ins.

const created = vi.hoisted(() => [] as Record<string, unknown>[]);
vi.mock('matrix-js-sdk', async (importOriginal) => {
  const real = await importOriginal<typeof import('matrix-js-sdk')>();
  return {
    ...real,
    createClient: (opts: any) => {
      created.push({ ...opts });
      return real.createClient(opts);
    },
  };
});

import * as sdk from 'matrix-js-sdk';
import { createMatrixMessaging, type MatrixMessagingOptions } from '../src/client.js';

const HS = 'http://hs.test';
const ME = '@p_me:chat.example.org';
const SESSION = {
  webId: 'https://id.example/me',
  mxid: ME,
  accessToken: 't',
  deviceId: 'DEVICE1',
  homeserverUrl: HS,
};
const NS = { serverName: 'chat.example.org', botUserIds: ['@bot:chat.example.org'] };
const BASE_OPTIONS = { baseUrl: HS, accessToken: 't', userId: ME, deviceId: 'DEVICE1' };
const FAKE_CRYPTO = { fake: 'crypto-api' };

let syncs = 0;
// Each /sync waits here until the test answers it, or the client stops.
let pendingSyncs: Array<() => void> = [];
let cryptoAvailable = true;
let warnings: string[] = [];

beforeEach(() => {
  created.length = 0;
  syncs = 0;
  pendingSyncs = [];
  cryptoAvailable = true;
  warnings = [];
  vi.spyOn(console, 'warn').mockImplementation((...args: unknown[]) => {
    warnings.push(args.map(String).join(' '));
  });
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input instanceof Request ? input.url : input);
      const json = (body: unknown) =>
        new Response(JSON.stringify(body), { status: 200, headers: { 'Content-Type': 'application/json' } });
      if (url.includes('/sync')) {
        syncs += 1;
        const batch = `s${syncs}`;
        return new Promise<Response>((resolve, reject) => {
          pendingSyncs.push(() => resolve(json({ next_batch: batch })));
          init?.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')));
        });
      }
      if (url.includes('/filter')) return json({ filter_id: 'f1' });
      if (url.includes('/versions')) return json({ versions: ['v1.11'] });
      return json({});
    })
  );
  vi.spyOn(sdk.MatrixClient.prototype, 'initRustCrypto').mockResolvedValue(undefined as never);
  vi.spyOn(sdk.MatrixClient.prototype, 'getCrypto').mockImplementation(
    () => (cryptoAvailable ? FAKE_CRYPTO : undefined) as never
  );
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

/**
 * Open the transport, then wait for its first /sync request, so the SDK's
 * sync start-up (filter and all) is done under the fetch stub before a test
 * stops the client.
 */
async function open(options?: MatrixMessagingOptions) {
  const start = vi.spyOn(sdk.MatrixClient.prototype, 'startClient');
  const before = syncs;
  const transport = await createMatrixMessaging(SESSION, NS, options);
  const client = start.mock.contexts[0] as sdk.MatrixClient;
  start.mockRestore();
  await vi.waitFor(() => expect(syncs).toBeGreaterThan(before));
  return { transport, client };
}

/** Answer the client's open /sync and wait until it reports `state`. */
async function answerSync(client: sdk.MatrixClient, state: string) {
  await vi.waitFor(() => expect(pendingSyncs.length).toBeGreaterThanOrEqual(1));
  const reached = new Promise<void>((resolve) => {
    const on = (s: string) => {
      if (s === state) {
        client.off('sync' as any, on);
        resolve();
      }
    };
    client.on('sync' as any, on);
  });
  pendingSyncs.pop()!();
  await reached;
  // Let a handed-over callback run its first step.
  await Promise.resolve();
  await Promise.resolve();
}

describe('defaults are 3.4.0', () => {
  it('control: no options gives createClient the base options and initRustCrypto no arguments', async () => {
    const init = sdk.MatrixClient.prototype.initRustCrypto as unknown as ReturnType<typeof vi.fn>;
    const { transport } = await open();
    expect(created).toEqual([BASE_OPTIONS]);
    expect(Object.keys(created[0]).sort()).toEqual(['accessToken', 'baseUrl', 'deviceId', 'userId']);
    expect(init.mock.calls).toEqual([[]]);
    transport.stop();
  });

  it('control: every new option left undefined is the same as no options', async () => {
    const init = sdk.MatrixClient.prototype.initRustCrypto as unknown as ReturnType<typeof vi.fn>;
    const { transport, client } = await open({
      cryptoCallbacks: undefined,
      cryptoDatabasePrefix: undefined,
      onCrypto: undefined,
      hideLeftRooms: undefined,
    });
    expect(created).toEqual([BASE_OPTIONS]);
    expect(init.mock.calls).toEqual([[]]);
    const baseline = await open();
    expect(client.listenerCount('sync' as any)).toBe(baseline.client.listenerCount('sync' as any));
    transport.stop();
    baseline.transport.stop();
  });
});

describe('cryptoCallbacks', () => {
  it('passes the callbacks to createClient, and the SDK holds them', async () => {
    const getSecretStorageKey = vi.fn(async () => null);
    const cryptoCallbacks = { getSecretStorageKey };
    const { transport, client } = await open({ cryptoCallbacks });
    expect(created).toEqual([{ ...BASE_OPTIONS, cryptoCallbacks }]);
    expect(created[0].cryptoCallbacks).toBe(cryptoCallbacks);
    expect(client.cryptoCallbacks.getSecretStorageKey).toBe(getSecretStorageKey);
    transport.stop();
  });

  it('control: anything but an object adds no cryptoCallbacks key', async () => {
    for (const value of [null, false, 0, 'x', 1, true] as unknown[]) {
      created.length = 0;
      const { transport, client } = await open({ cryptoCallbacks: value as never });
      expect(created, String(value)).toEqual([BASE_OPTIONS]);
      expect(client.cryptoCallbacks.getSecretStorageKey, String(value)).toBeUndefined();
      transport.stop();
    }
  });
});

describe('cryptoDatabasePrefix', () => {
  it('a string reaches initRustCrypto as cryptoDatabasePrefix', async () => {
    const init = sdk.MatrixClient.prototype.initRustCrypto as unknown as ReturnType<typeof vi.fn>;
    const { transport } = await open({ cryptoDatabasePrefix: 'app-chat-one' });
    expect(init.mock.calls).toEqual([[{ cryptoDatabasePrefix: 'app-chat-one' }]]);
    expect(created).toEqual([BASE_OPTIONS]);
    transport.stop();
  });

  it('a function gets this device and names its own store', async () => {
    const init = sdk.MatrixClient.prototype.initRustCrypto as unknown as ReturnType<typeof vi.fn>;
    const name = vi.fn(({ deviceId }: { mxid: string; deviceId: string }) => `app-chat-${deviceId}`);
    const { transport } = await open({ cryptoDatabasePrefix: name });
    expect(name.mock.calls).toEqual([[{ mxid: ME, deviceId: 'DEVICE1' }]]);
    expect(init.mock.calls).toEqual([[{ cryptoDatabasePrefix: 'app-chat-DEVICE1' }]]);
    transport.stop();
  });

  it('rejects a prefix that is not a non-empty string, before creating a client', async () => {
    for (const value of ['', '  ', null, 1, () => '', () => 7] as unknown[]) {
      created.length = 0;
      await expect(open({ cryptoDatabasePrefix: value as never }), String(value)).rejects.toThrow(
        'cryptoDatabasePrefix must be a non-empty string'
      );
      expect(created, String(value)).toEqual([]);
    }
  });
});

describe('onCrypto', () => {
  it('is called once, with the crypto API, after the first sync and not before', async () => {
    const onCrypto = vi.fn();
    const { transport, client } = await open({ onCrypto });
    expect(onCrypto).not.toHaveBeenCalled();
    // States before the first completed sync do not call it.
    client.emit('sync' as any, 'ERROR', null);
    client.emit('sync' as any, 'RECONNECTING', 'ERROR');
    await Promise.resolve();
    await Promise.resolve();
    expect(onCrypto).not.toHaveBeenCalled();
    await answerSync(client, 'PREPARED');
    await vi.waitFor(() => expect(onCrypto).toHaveBeenCalledTimes(1));
    expect(onCrypto.mock.calls[0]).toEqual([FAKE_CRYPTO]);
    expect(onCrypto.mock.calls[0][0]).toBe(FAKE_CRYPTO);
    // Later syncs, even a second PREPARED, do not call it again.
    await answerSync(client, 'SYNCING');
    client.emit('sync' as any, 'PREPARED', 'SYNCING');
    await Promise.resolve();
    await Promise.resolve();
    expect(onCrypto).toHaveBeenCalledTimes(1);
    transport.stop();
  });

  it('a throw or rejection is logged, and the transport carries on', async () => {
    for (const onCrypto of [
      () => {
        throw new Error('boom-sync');
      },
      async () => {
        throw new Error('boom-async');
      },
    ]) {
      warnings = [];
      syncs = 0;
      pendingSyncs = [];
      const { transport, client } = await open({ onCrypto });
      await answerSync(client, 'PREPARED');
      await vi.waitFor(() => expect(warnings.some((w) => w.includes('[matrix] onCrypto failed'))).toBe(true));
      expect(transport.spaces()).toEqual([]);
      transport.stop();
    }
  });

  it('is not called when encryption is unavailable', async () => {
    cryptoAvailable = false;
    const onCrypto = vi.fn();
    const { transport, client } = await open({ onCrypto });
    await answerSync(client, 'PREPARED');
    expect(onCrypto).not.toHaveBeenCalled();
    transport.stop();
  });

  it('is not called when initRustCrypto failed, even if getCrypto answers', async () => {
    (sdk.MatrixClient.prototype.initRustCrypto as any).mockRejectedValue(new Error('no wasm'));
    const onCrypto = vi.fn();
    const { transport, client } = await open({ onCrypto });
    expect(warnings.some((w) => w.includes('crypto unavailable'))).toBe(true);
    await answerSync(client, 'PREPARED');
    expect(onCrypto).not.toHaveBeenCalled();
    transport.stop();
  });

  it('is not called when stop() comes right after the first sync', async () => {
    const onCrypto = vi.fn();
    const { transport, client } = await open({ onCrypto });
    const prepared = new Promise<void>((resolve) => {
      client.on('sync' as any, (s: string) => {
        if (s === 'PREPARED') {
          transport.stop();
          resolve();
        }
      });
    });
    pendingSyncs.pop()!();
    await prepared;
    await Promise.resolve();
    await Promise.resolve();
    expect(onCrypto).not.toHaveBeenCalled();
  });

  it('is not called after stop()', async () => {
    const onCrypto = vi.fn();
    const { transport, client } = await open({ onCrypto });
    await vi.waitFor(() => expect(pendingSyncs.length).toBeGreaterThanOrEqual(1));
    transport.stop();
    client.emit('sync' as any, 'PREPARED', null);
    await Promise.resolve();
    expect(onCrypto).not.toHaveBeenCalled();
  });

  it('control: left out, or not a function, nothing extra listens for sync', async () => {
    const baseline = await open();
    const count = baseline.client.listenerCount('sync' as any);
    for (const value of [undefined, null, true, 'x', {}] as unknown[]) {
      const { transport, client } = await open({ onCrypto: value as never });
      expect(client.listenerCount('sync' as any), String(value)).toBe(count);
      transport.stop();
    }
    const withHook = await open({ onCrypto: () => {} });
    expect(withHook.client.listenerCount('sync' as any)).toBe(count + 1);
    withHook.transport.stop();
    baseline.transport.stop();
  });
});
