import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// `disableVoip` turns off matrix-js-sdk's call support. Without it the SDK, in
// a browser with WebRTC, polls `/voip/turnServer` from `startClient` on and
// logs "Failed to get TURN URIs" on every 404. These tests run the real
// `createClient` and `startClient` against a stubbed fetch, record the options
// `createClient` receives, and record every request the client makes.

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
  deviceId: 'D',
  homeserverUrl: HS,
};
const NS = { serverName: 'chat.example.org', botUserIds: ['@bot:chat.example.org'] };
const BASE_OPTIONS = { baseUrl: HS, accessToken: 't', userId: ME, deviceId: 'D' };

let urls: string[] = [];
let errors: string[] = [];
const turnRequests = () => urls.filter((u) => u.includes('/voip/turnServer'));
const turnErrors = () => errors.filter((e) => e.includes('Failed to get TURN URIs'));

beforeEach(() => {
  created.length = 0;
  urls = [];
  errors = [];
  vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => {
    errors.push(args.map(String).join(' '));
  });
  // A browser with WebRTC, so the SDK's call support would switch on.
  vi.stubGlobal('window', { RTCPeerConnection: function RTCPeerConnection() {} });
  vi.stubGlobal('document', {});
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input instanceof Request ? input.url : input);
      urls.push(url);
      if (url.includes('/voip/turnServer')) {
        // Continuwuity with no TURN configured.
        return new Response(JSON.stringify({ errcode: 'M_NOT_FOUND', error: 'Not found' }), {
          status: 404,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (url.includes('/sync')) {
        // Hold the sync open until the client stops.
        return new Promise<Response>((_, reject) => {
          init?.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')));
        });
      }
      return new Response('{}', { status: 200, headers: { 'Content-Type': 'application/json' } });
    })
  );
  vi.spyOn(sdk.MatrixClient.prototype, 'initRustCrypto').mockResolvedValue(undefined as never);
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

// Not `true`, so each must leave call support on. A truthy check instead of
// `=== true` would turn it off for "true", "false" and 1.
const NOT_TRUE: unknown[] = [false, undefined, null, 'true', 'false', 1, 0];

/**
 * Open the transport and wait on deterministic signals, not a timer. The SDK
 * starts its TURN check inside `startClient`, before the first sync request,
 * so once `/sync` has been requested a TURN check has either started or never
 * will. When one started, wait for it to finish (response logged).
 */
async function open(options?: MatrixMessagingOptions) {
  const check = vi.spyOn(sdk.MatrixClient.prototype, 'checkTurnServers');
  const transport = await createMatrixMessaging(SESSION, NS, options);
  await vi.waitFor(() => expect(urls.some((u) => u.includes('/sync'))).toBe(true));
  await Promise.all(check.mock.results.map((r) => r.value));
  return { transport, checks: check.mock.calls.length };
}

describe('disableVoip', () => {
  it('creates the client with disableVoip: true and never asks for TURN servers', async () => {
    const start = vi.spyOn(sdk.MatrixClient.prototype, 'startClient');
    const { transport, checks } = await open({ disableVoip: true });
    expect(checks).toBe(0);
    expect(created).toEqual([{ ...BASE_OPTIONS, disableVoip: true }]);
    const client = start.mock.contexts[0] as sdk.MatrixClient;
    expect(client.supportsVoip()).toBe(false);
    expect(client.pollingTurnServers).toBe(false);
    expect(turnRequests()).toEqual([]);
    expect(turnErrors()).toEqual([]);
    // The client did start and talk to the homeserver.
    expect(urls.some((u) => u.includes('/sync'))).toBe(true);
    transport.stop();
  });

  it('control: left out, createClient gets exactly the options it always did and calls stay on', async () => {
    const start = vi.spyOn(sdk.MatrixClient.prototype, 'startClient');
    const { transport, checks } = await open();
    expect(checks).toBe(1);
    expect(created).toEqual([BASE_OPTIONS]);
    expect(Object.keys(created[0])).not.toContain('disableVoip');
    const client = start.mock.contexts[0] as sdk.MatrixClient;
    expect(client.supportsVoip()).toBe(true);
    expect(client.pollingTurnServers).toBe(true);
    expect(turnRequests().length).toBe(1);
    expect(turnErrors().length).toBe(1);
    transport.stop();
  });

  it('control: any value but true, and an empty options object, are the same as leaving it out', async () => {
    const cases = [{}, ...NOT_TRUE.map((v) => ({ disableVoip: v }))] as MatrixMessagingOptions[];
    for (const options of cases) {
      created.length = 0;
      urls = [];
      errors = [];
      const start = vi.spyOn(sdk.MatrixClient.prototype, 'startClient');
      const { transport, checks } = await open(options);
      expect(checks, JSON.stringify(options)).toBe(1);
      expect(created, JSON.stringify(options)).toEqual([BASE_OPTIONS]);
      expect((start.mock.contexts[0] as sdk.MatrixClient).supportsVoip(), JSON.stringify(options)).toBe(true);
      expect(turnRequests().length, JSON.stringify(options)).toBe(1);
      expect(turnErrors().length, JSON.stringify(options)).toBe(1);
      transport.stop();
      start.mockRestore();
    }
  });
});
