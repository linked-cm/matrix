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
