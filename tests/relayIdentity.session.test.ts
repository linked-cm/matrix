import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  createMatrixSessionHandler,
  ensureMatrixSession,
  reconcileMatrixIgnores,
  revokeMatrixDevice,
  revokeMatrixSessions,
  setMatrixIgnore,
} from '../src/backend/index.js';

// Session, revoke and ignore paths take WebIDs and derive main ids only, which
// can never be relay identities (tests/relayIdentity.mxid.test.ts), so they
// cannot act on one. The session route also refuses one an injected bridge returns.

const SERVER = 'chat.example.org';
const config = { serverName: SERVER, registrationPath: 'tests/nonexistent-registration-relay-session.yaml' };
const webIds = Array.from({ length: 40 }, (_, i) => `https://p${i}.example.org/profile/card#me`);
const RELAY_SHAPE = /@p_r_[a-z2-7]{26}:/;

let fetchMock: ReturnType<typeof vi.fn>;
beforeEach(() => {
  vi.stubEnv('MATRIX_AS_TOKEN', 'as-token');
  vi.stubEnv('MATRIX_HS_URL', 'http://hs.test');
  fetchMock = vi.fn(async () => new Response(JSON.stringify({ access_token: 't', device_id: 'D' }), { status: 200 }));
  vi.stubGlobal('fetch', fetchMock);
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

function response() {
  const res: any = { code: 0, body: undefined };
  res.status = (code: number) => ((res.code = code), res);
  res.json = (body: unknown) => ((res.body = body), res);
  return res;
}

const touched = () =>
  fetchMock.mock.calls.map(([url, init]) => decodeURIComponent(String(url)) + ' ' + String((init as RequestInit)?.body ?? ''));

describe('relay identities are never sessions, revocations or ignore-list accounts', () => {
  it('minting, revoking and ignoring touch main ids only', async () => {
    for (const webId of webIds) {
      await ensureMatrixSession(webId, config);
      await revokeMatrixSessions(webId, config);
      await revokeMatrixDevice(webId, config, 'D');
      await setMatrixIgnore(webId, webIds[0] === webId ? webIds[1]! : webIds[0]!, true, config).catch(() => undefined);
      await reconcileMatrixIgnores(webId, [], config).catch(() => undefined);
    }
    const calls = touched();
    expect(calls.length).toBeGreaterThan(webIds.length * 3);
    expect(calls.filter((c) => RELAY_SHAPE.test(c))).toEqual([]);
    // Control: the main ids do appear, so the check would see a relay identity.
    expect(calls.some((c) => /@p_[a-z2-7]{26}:chat\.example\.org/.test(c))).toBe(true);
  });

  it('the session route refuses a relay identity from an injected bridge, and passes a main id', async () => {
    const relayed = createMatrixSessionHandler({
      resolveWebId: () => webIds[0],
      ensureSession: async () => ({ webId: webIds[0]!, mxid: '@p_r_abcdefghijklmnopqrstuvwxyz:chat.example.org', accessToken: 'x', deviceId: 'D', homeserverUrl: 'h' }),
    });
    const res = response();
    await relayed({ body: {} } as any, res);
    expect(res.code).toBe(502);
    expect(JSON.stringify(res.body)).not.toContain('"x"');

    const main = createMatrixSessionHandler({
      resolveWebId: () => webIds[0],
      ensureSession: async () => ({ webId: webIds[0]!, mxid: '@p_abcdefghijklmnopqrstuvwxyz:chat.example.org', accessToken: 'x', deviceId: 'D', homeserverUrl: 'h' }),
    });
    const ok = response();
    await main({ body: {} } as any, ok);
    expect(ok.code).toBe(200);
  });
});

describe('the session route ends a relay identity login an injected bridge minted', () => {
  const relayIdentity = { webId: webIds[0]!, mxid: '@p_r_abcdefghijklmnopqrstuvwxyz:chat.example.org', accessToken: 'minted', deviceId: 'D', homeserverUrl: 'h' };

  it('logs that login out before answering 502', async () => {
    const order: string[] = [];
    fetchMock.mockImplementation(async (url: unknown, init?: RequestInit) => {
      order.push(`${String(url).replace(/^.*\/v3/, '')} ${(init?.headers as Record<string, string>)?.Authorization}`);
      return new Response('{}', { status: 200 });
    });
    const handler = createMatrixSessionHandler({ resolveWebId: () => webIds[0], ensureSession: async () => relayIdentity });
    const res = response();
    res.json = (body: unknown) => (order.push('answered'), (res.body = body), res);
    await handler({ body: {} } as any, res);
    expect(res.code).toBe(502);
    expect(order).toEqual(['/logout Bearer minted', 'answered']);
  });

  it('when the logout fails it still refuses, and says so', async () => {
    fetchMock.mockImplementation(async () => new Response('{}', { status: 500 }));
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const handler = createMatrixSessionHandler({ resolveWebId: () => webIds[0], ensureSession: async () => relayIdentity });
    const res = response();
    await handler({ body: {} } as any, res);
    expect(res.code).toBe(502);
    expect(error).toHaveBeenCalled();
    error.mockRestore();
  });

  it('control: a main id is answered without any logout', async () => {
    const handler = createMatrixSessionHandler({
      resolveWebId: () => webIds[0],
      ensureSession: async () => ({ ...relayIdentity, mxid: '@p_abcdefghijklmnopqrstuvwxyz:chat.example.org' }),
    });
    const res = response();
    await handler({ body: {} } as any, res);
    expect(res.code).toBe(200);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('relayIdentities without recordRelayIdentity is refused at construction (control: with it)', () => {
    expect(() => createMatrixSessionHandler({ resolveWebId: () => webIds[0], serverName: SERVER, relayIdentities: true })).toThrow(/recordRelayIdentity/);
    expect(() =>
      createMatrixSessionHandler({ resolveWebId: () => webIds[0], serverName: SERVER, relayIdentities: true, recordRelayIdentity: async () => undefined }),
    ).not.toThrow();
  });

  it('injected relay logout honors options.config.homeserverTimeoutMs and skips non-@ ids', async () => {
    fetchMock.mockImplementation((_url: string, init?: RequestInit) => new Promise((_resolve, reject) => {
      init?.signal?.addEventListener('abort', () => reject(init.signal?.reason ?? new Error('aborted')));
    }));
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const handler = createMatrixSessionHandler({
      resolveWebId: () => webIds[0],
      config: { serverName: SERVER, homeserverTimeoutMs: 25 },
      ensureSession: async () => relayIdentity,
    });
    const res = response();
    const start = Date.now();
    await handler({ body: {} } as any, res);
    expect(res.code).toBe(502);
    expect(Date.now() - start).toBeLessThan(1000);
    error.mockRestore();

    fetchMock.mockClear();
    const nonMxid = createMatrixSessionHandler({
      resolveWebId: () => webIds[0],
      ensureSession: async () => ({ ...relayIdentity, mxid: '!p_r_abcdefghijklmnopqrstuvwxyz:chat.example.org' }),
    });
    const res2 = response();
    await nonMxid({ body: {} } as any, res2);
    expect(res2.code).toBe(200);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('rejects mixed relay options next to config, checks recordRelayIdentity with injected ensureSession, and rejects uppercase/padded RA MXIDs', async () => {
    expect(() =>
      createMatrixSessionHandler({
        resolveWebId: () => webIds[0],
        config: { serverName: SERVER, relayIdentities: true },
        ensureSession: async () => relayIdentity,
      }),
    ).toThrow(/recordRelayIdentity/);
    expect(() =>
      createMatrixSessionHandler({
        resolveWebId: () => webIds[0],
        config: { serverName: SERVER },
        relayIdentities: true,
      }),
    ).toThrow(/must be set inside `config`/);
    expect(() =>
      createMatrixSessionHandler({
        resolveWebId: () => webIds[0],
        config: { serverName: '' },
        serverName: SERVER,
      }),
    ).toThrow(/serverName/);

    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    for (const mxid of [relayIdentity.mxid.toUpperCase(), ` ${relayIdentity.mxid}`]) {
      fetchMock.mockClear();
      fetchMock.mockResolvedValueOnce(new Response('{}', { status: 200 }));
      const handler = createMatrixSessionHandler({
        resolveWebId: () => webIds[0],
        ensureSession: async () => ({ ...relayIdentity, mxid }),
      });
      const res = response();
      await handler({ body: {} } as any, res);
      expect(res.code).toBe(502);
      expect(fetchMock).toHaveBeenCalledTimes(1);
    }
    fetchMock.mockClear();
    const blankTok = createMatrixSessionHandler({
      resolveWebId: () => webIds[0],
      ensureSession: async () => ({ ...relayIdentity, accessToken: '   ' }),
    });
    const resBlank = response();
    await blankTok({ body: {} } as any, resBlank);
    expect(resBlank.code).toBe(502);
    expect(fetchMock).not.toHaveBeenCalled();
    err.mockRestore();
  });

  it('rejects flat ignore options beside config, blank enforcement.actorContentField, and strips CR/LF from refused RA logs', async () => {
    for (const flat of [
      { ignoredWebIdsFor: () => [] },
      { managedIgnoresAccountDataType: 'cm.linked.custom' },
    ]) {
      expect(() =>
        createMatrixSessionHandler({
          resolveWebId: () => webIds[0],
          config: { serverName: SERVER },
          ...flat,
        }),
      ).toThrow(/must be set inside `config`/);
    }
    expect(() =>
      createMatrixSessionHandler({
        resolveWebId: () => webIds[0],
        ensureSession: async () => relayIdentity,
        enforcement: {
          mode: 'relay',
          policyId: 'pol',
          sendRoute: '/api/send',
          actorContentField: '   ',
          assertActive: () => true,
        },
      }),
    ).toThrow(/Matrix enforcement/);

    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const handler = createMatrixSessionHandler({
      resolveWebId: () => webIds[0],
      ensureSession: async () => ({ ...relayIdentity, mxid: `${relayIdentity.mxid}\r\nforged`, accessToken: '' }),
    });
    const res = response();
    await handler({ body: {} } as any, res);
    expect(res.code).toBe(502);
    expect(String(errSpy.mock.calls[0]?.[1] ?? '')).not.toMatch(/[\r\n]/);
    errSpy.mockRestore();

    // config: null with injected ensureSession still logs out a refused relay identity.
    const errSpy2 = vi.spyOn(console, 'error').mockImplementation(() => {});
    fetchMock.mockClear();
    fetchMock.mockResolvedValueOnce(new Response('{}', { status: 200 }));
    const nullCfgHandler = createMatrixSessionHandler({
      resolveWebId: () => webIds[0],
      config: null as any,
      ensureSession: async () => ({ ...relayIdentity, accessToken: 'tok-ra-leaked' }),
    });
    const resNull = response();
    await nullCfgHandler({ body: {} } as any, resNull);
    expect(resNull.code).toBe(502);
    expect(resNull.body).toEqual({ error: 'matrix-session-refused' });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    errSpy2.mockRestore();
  });
});
