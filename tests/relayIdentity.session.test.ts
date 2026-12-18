import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// The main derivation can never produce a relay identity (tests/relayIdentity.mxid.test.ts).
// These guard tests force it to, to prove the session and revoke paths refuse one anyway.
const forced = vi.hoisted(() => ({ relay: false }));
vi.mock('../src/backend/mxid.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/backend/mxid.js')>();
  return {
    ...actual,
    matrixLocalpartFor: async (webId: string, config: any) =>
      forced.relay ? actual.relayLocalpartFor(webId, config) : actual.matrixLocalpartFor(webId, config),
  };
});

import {
  createMatrixSessionHandler,
  ensureMatrixSession,
  reconcileMatrixIgnores,
  revokeMatrixDevice,
  revokeMatrixSessions,
  setMatrixIgnore,
} from '../src/backend/index.js';

const config = { serverName: 'chat.example.org', registrationPath: 'tests/nonexistent-registration-relay-session.yaml' };
const ALICE = 'https://alice.example.org/profile/card#me';
const BOB = 'https://bob.example.org/profile/card#me';

let fetchMock: ReturnType<typeof vi.fn>;
beforeEach(() => {
  vi.stubEnv('MATRIX_AS_TOKEN', 'as-token');
  vi.stubEnv('MATRIX_HS_URL', 'http://hs.test');
  fetchMock = vi.fn(async () => new Response(JSON.stringify({ access_token: 't', device_id: 'D' }), { status: 200 }));
  vi.stubGlobal('fetch', fetchMock);
});
afterEach(() => {
  forced.relay = false;
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

function response() {
  const res: any = { code: 0, body: undefined };
  res.status = (code: number) => ((res.code = code), res);
  res.json = (body: unknown) => ((res.body = body), res);
  return res;
}

describe('relay identities are never sessions, revocations or ignore-list accounts', () => {
  it('control: the main id mints, revokes and ignores', async () => {
    await expect(ensureMatrixSession(ALICE, config)).resolves.toMatchObject({ mxid: expect.stringMatching(/^@p_[a-z2-7]{26}:/) });
    await expect(revokeMatrixSessions(ALICE, config)).resolves.toBeTruthy();
    expect(fetchMock).toHaveBeenCalled();
  });

  it('ensureMatrixSession refuses before any homeserver call', async () => {
    forced.relay = true;
    await expect(ensureMatrixSession(ALICE, config)).rejects.toThrow(/relay identity/);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('revokeMatrixSessions and revokeMatrixDevice refuse with a typed error', async () => {
    forced.relay = true;
    await expect(revokeMatrixSessions(ALICE, config)).rejects.toMatchObject({ name: 'MatrixRevocationError', kind: 'refused' });
    await expect(revokeMatrixDevice(ALICE, config, 'D')).rejects.toMatchObject({ name: 'MatrixRevocationError', kind: 'refused' });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('setMatrixIgnore and reconcileMatrixIgnores refuse with a typed error', async () => {
    forced.relay = true;
    await expect(setMatrixIgnore(ALICE, BOB, true, config)).rejects.toMatchObject({ name: 'MatrixIgnoreError', kind: 'refused' });
    await expect(reconcileMatrixIgnores(ALICE, [BOB], config)).rejects.toMatchObject({ name: 'MatrixIgnoreError', kind: 'refused' });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('the session route refuses a relay identity from an injected bridge, and passes a main id', async () => {
    const relayed = createMatrixSessionHandler({
      resolveWebId: () => ALICE,
      ensureSession: async () => ({ webId: ALICE, mxid: '@p_r_abcdefghijklmnopqrstuvwxyz:chat.example.org', accessToken: 'x', deviceId: 'D', homeserverUrl: 'h' }),
    });
    const res = response();
    await relayed({ body: {} } as any, res);
    expect(res.code).toBe(502);
    expect(JSON.stringify(res.body)).not.toContain('"x"');

    const main = createMatrixSessionHandler({
      resolveWebId: () => ALICE,
      ensureSession: async () => ({ webId: ALICE, mxid: '@p_abcdefghijklmnopqrstuvwxyz:chat.example.org', accessToken: 'x', deviceId: 'D', homeserverUrl: 'h' }),
    });
    const ok = response();
    await main({ body: {} } as any, ok);
    expect(ok.code).toBe(200);
  });
});
