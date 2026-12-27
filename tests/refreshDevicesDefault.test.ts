import { afterEach, describe, expect, it, vi } from 'vitest';
import * as sdk from 'matrix-js-sdk';
import { createMatrixMessaging } from '../src/client.js';

// Without `refreshDevicesBeforeSend`, `send` reaches the SDK in the same tick, as in 3.6.0.
const HS = 'http://hs.test';
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('refreshDevicesBeforeSend left out', () => {
  it('send calls the SDK synchronously, with no device check, as in 3.6.0; control: with the option, it waits', async () => {
    const fetchMock = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) => new Response('{}', { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);
    const keyQueries = () => fetchMock.mock.calls.filter(([input]) => String(input).includes('/keys/query')).length;
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    let started: any;
    vi.spyOn(sdk.MatrixClient.prototype, 'startClient').mockImplementation(async function (this: any) {
      started = this;
    } as never);
    vi.spyOn(sdk.MatrixClient.prototype, 'initRustCrypto').mockResolvedValue(undefined as never);
    vi.spyOn(sdk.MatrixClient.prototype, 'getCrypto').mockReturnValue(undefined as never);
    const sendEvent = vi.spyOn(sdk.MatrixClient.prototype, 'sendEvent').mockResolvedValue({ event_id: '$x' } as never);
    const room = { hasEncryptionStateEvent: () => true, getEncryptionTargetMembers: async () => [] };
    vi.spyOn(sdk.MatrixClient.prototype, 'getRoom').mockReturnValue(room as never);
    const session = { webId: 'https://id.example/me', mxid: '@me:hs.test', accessToken: 't', deviceId: 'D', homeserverUrl: HS };
    for (const options of [undefined, { refreshDevicesBeforeSend: false }]) {
      const transport = await createMatrixMessaging(session, { serverName: 'hs.test' }, options);
      sendEvent.mockClear();
      transport.send('!r:hs.test', 'hi');
      expect(sendEvent, JSON.stringify(options)).toHaveBeenCalledTimes(1);
      expect(keyQueries()).toBe(0);
      // The SDK client gets no fetchFn: it calls the global fetch, as in 3.6.0.
      expect(started.http.opts.fetchFn).toBeUndefined();
      transport.stop();
    }
    const transport = await createMatrixMessaging(session, { serverName: 'hs.test' }, { refreshDevicesBeforeSend: { timeoutMs: 50 } });
    expect(typeof started.http.opts.fetchFn).toBe('function');
    sendEvent.mockClear();
    transport.send('!r:hs.test', 'hi');
    expect(sendEvent).not.toHaveBeenCalled();
    await new Promise((r) => setTimeout(r, 150));
    expect(sendEvent).not.toHaveBeenCalled(); // no crypto: refused, never sent unencrypted
    transport.stop();
  });
});
