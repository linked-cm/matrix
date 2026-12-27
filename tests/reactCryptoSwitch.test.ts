import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// A person switch while `onCrypto` is still bootstrapping. Person A signs in,
// and A's `onCrypto` starts creating a recovery key. Before it saves the key,
// B signs in on the same browser. The hook drops A's transport, which aborts
// A's `signal`. An app that checks the signal (as the README shows) never saves
// A's key, so nothing of A's lands under B's session. The control shows a run
// with no switch still saves.
//
// The real hook, the real `createMatrixMessaging` and the real SDK client run;
// React, the session route, `initRustCrypto` and `getCrypto` are stand-ins.

let signedIn: string | null = null;
const sessionFor = (who: string) => ({
  webId: `https://id.example/${who}`,
  mxid: `@p_${who}:chat.example.org`,
  accessToken: `tok-${who}`,
  deviceId: `DEV-${who}`,
  homeserverUrl: 'http://hs.test',
});

vi.mock('react', () => ({
  default: {
    useReducer: () => [0, () => {}],
    useEffect: (fn: () => void) => {
      fn();
    },
  },
}));
vi.mock('../src/client.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../src/client.js')>();
  return {
    ...real,
    // The session route answers for whoever the browser's session is now.
    fetchMatrixSession: async () => sessionFor(signedIn!),
  };
});

import * as sdk from 'matrix-js-sdk';
import { useMatrixTransport } from '../src/react.js';

const NS = { serverName: 'chat.example.org' };
const pendingSyncs = new Map<string, Array<() => void>>();
let saved: Array<{ session: string | null; mxid: string; key: string }> = [];
let started: string[] = [];
let signals: AbortSignal[] = [];
let release: () => void = () => {};

beforeEach(() => {
  pendingSyncs.clear();
  saved = [];
  started = [];
  signals = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input instanceof Request ? input.url : input);
      const json = (body: unknown) =>
        new Response(JSON.stringify(body), { status: 200, headers: { 'Content-Type': 'application/json' } });
      if (url.includes('/sync')) {
        const auth = new Headers(init?.headers).get('Authorization') ?? '';
        const token = auth.replace(/^Bearer /, '');
        return new Promise<Response>((resolve, reject) => {
          const queue = pendingSyncs.get(token) ?? [];
          queue.push(() => resolve(json({ next_batch: 's1' })));
          pendingSyncs.set(token, queue);
          init?.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')));
        });
      }
      if (url.includes('/filter')) return json({ filter_id: 'f1' });
      if (url.includes('/versions')) return json({ versions: ['v1.11'] });
      return json({});
    })
  );
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(sdk.MatrixClient.prototype, 'initRustCrypto').mockResolvedValue(undefined as never);
  vi.spyOn(sdk.MatrixClient.prototype, 'getCrypto').mockImplementation(function (this: sdk.MatrixClient) {
    const owner = this.getUserId();
    return {
      createRecoveryKeyFromPassphrase: async () => ({
        privateKey: new Uint8Array(32),
        encodedPrivateKey: `recovery-key-of-${owner}`,
      }),
    } as never;
  });
});
afterEach(() => {
  // Sign out, so the hook drops whatever transport is live.
  signedIn = null;
  useMatrixTransport({ getViewer: () => null, namespace: NS, onCrypto });
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

/** The app's onCrypto, as the README shows: check the signal and the account before saving. */
async function onCrypto(crypto: any, { signal, mxid }: { signal: AbortSignal; mxid: string }) {
  const key = await crypto.createRecoveryKeyFromPassphrase();
  started.push(mxid);
  signals.push(signal);
  // The bootstrap is under way (homeserver writes, the person-space route).
  await new Promise<void>((resolve) => (release = resolve));
  if (signal.aborted || mxid !== (signedIn && sessionFor(signedIn).mxid)) return;
  // The app's save route uses the browser's current session.
  saved.push({ session: signedIn, mxid, key: key.encodedPrivateKey });
}

function signIn(who: string) {
  signedIn = who;
  return useMatrixTransport({ getViewer: () => ({ webId: sessionFor(who).webId }), namespace: NS, onCrypto });
}

async function answerFirstSync(who: string) {
  const token = sessionFor(who).accessToken;
  await vi.waitFor(() => expect(pendingSyncs.get(token)?.length ?? 0).toBeGreaterThan(0));
  pendingSyncs.get(token)!.shift()!();
}

describe('onCrypto across a person switch', () => {
  it("B signing in mid-bootstrap aborts A's run, and nothing of A's is saved for B", async () => {
    signIn('a');
    await answerFirstSync('a');
    await vi.waitFor(() => expect(started).toEqual(['@p_a:chat.example.org']));
    const releaseA = release;
    expect(signals[0].aborted).toBe(false);

    // B signs in on the same browser while A's bootstrap is still running.
    signIn('b');
    expect(signals[0].aborted).toBe(true);
    releaseA();
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(saved).toEqual([]);

    // B's own run saves B's own key, under B's session.
    await answerFirstSync('b');
    await vi.waitFor(() => expect(started).toEqual(['@p_a:chat.example.org', '@p_b:chat.example.org']));
    release();
    await vi.waitFor(() => expect(saved).toHaveLength(1));
    expect(signals[1].aborted).toBe(false);
    expect(saved).toEqual([
      { session: 'b', mxid: '@p_b:chat.example.org', key: 'recovery-key-of-@p_b:chat.example.org' },
    ]);
  });

  it('control: with no switch, the bootstrap completes and saves the key', async () => {
    signIn('c');
    await answerFirstSync('c');
    await vi.waitFor(() => expect(started).toEqual(['@p_c:chat.example.org']));
    release();
    await vi.waitFor(() => expect(saved).toHaveLength(1));
    expect(saved).toEqual([
      { session: 'c', mxid: '@p_c:chat.example.org', key: 'recovery-key-of-@p_c:chat.example.org' },
    ]);
  });
});
