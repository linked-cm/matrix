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
    vi.stubGlobal('fetch', vi.fn(async () => new Response('{}', { status: 200 })));
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(sdk.MatrixClient.prototype, 'startClient').mockResolvedValue(undefined as never);
    vi.spyOn(sdk.MatrixClient.prototype, 'initRustCrypto').mockResolvedValue(undefined as never);
    vi.spyOn(sdk.MatrixClient.prototype, 'getCrypto').mockReturnValue(undefined as never);
    const sendEvent = vi.spyOn(sdk.MatrixClient.prototype, 'sendEvent').mockResolvedValue({ event_id: '$x' } as never);
    const download = vi.spyOn(sdk.MatrixClient.prototype, 'downloadKeysForUsers');
    const room = { hasEncryptionStateEvent: () => true, getEncryptionTargetMembers: async () => [] };
    vi.spyOn(sdk.MatrixClient.prototype, 'getRoom').mockReturnValue(room as never);
    const session = { webId: 'https://id.example/me', mxid: '@me:hs.test', accessToken: 't', deviceId: 'D', homeserverUrl: HS };
    for (const options of [undefined, { refreshDevicesBeforeSend: false }]) {
      const transport = await createMatrixMessaging(session, { serverName: 'hs.test' }, options);
      sendEvent.mockClear();
      transport.send('!r:hs.test', 'hi');
      expect(sendEvent, JSON.stringify(options)).toHaveBeenCalledTimes(1);
      expect(download).not.toHaveBeenCalled();
      transport.stop();
    }
    const transport = await createMatrixMessaging(session, { serverName: 'hs.test' }, { refreshDevicesBeforeSend: { timeoutMs: 50 } });
    sendEvent.mockClear();
    transport.send('!r:hs.test', 'hi');
    expect(sendEvent).not.toHaveBeenCalled();
    await new Promise((r) => setTimeout(r, 150));
    expect(sendEvent).not.toHaveBeenCalled(); // no crypto: refused, never sent unencrypted
    transport.stop();
  });
});
