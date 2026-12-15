import { afterEach, describe, expect, it, vi } from 'vitest';
import * as backend from '../src/backend/index.js';
import { ensureMatrixSession, revokeMatrixSessions } from '../src/backend/identity.js';

// Review finding M3: Matrix access tokens never expire, and the package had no
// way to end them. revokeMatrixSessions signs the puppet out on every device.

const WEB_ID = 'https://alice.example.org/profile/card#me';
const SERVER_NAME = 'chat.example.org';
const KEY = 'test-key-A-0123456789abcdef0123456789';

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

const ok = (body: unknown = {}) =>
  vi.fn(async (_url: unknown, _init?: RequestInit) => new Response(JSON.stringify(body), { status: 200 }));

describe('revokeMatrixSessions (M3)', () => {
  it('is exported from the backend entry', () => {
    expect(typeof (backend as Record<string, unknown>).revokeMatrixSessions).toBe('function');
  });

  it("logs the person's puppet out on all devices as the appservice", async () => {
    vi.stubEnv('MATRIX_AS_TOKEN', 'as-token');
    vi.stubEnv('MATRIX_HS_URL', 'http://hs.test');
    const mint = ok({ access_token: 'user-token', device_id: 'DEV' });
    vi.stubGlobal('fetch', mint);
    const config = {
      serverName: SERVER_NAME,
      idDerivation: 'keyed' as const,
      idKey: KEY,
      registrationPath: 'tests/nonexistent-registration-revoke-1.yaml',
    };
    const identity = await ensureMatrixSession(WEB_ID, config);

    const logout = ok();
    vi.stubGlobal('fetch', logout);
    const result = await revokeMatrixSessions(WEB_ID, config);

    expect(result).toEqual({ mxid: identity.mxid });
    expect(logout).toHaveBeenCalledTimes(1);
    const [url, init] = logout.mock.calls[0]!;
    expect(String(url)).toBe(
      `http://hs.test/_matrix/client/v3/logout/all?user_id=${encodeURIComponent(identity.mxid)}`
    );
    expect(init?.method).toBe('POST');
    expect((init?.headers as Record<string, string>).Authorization).toBe('Bearer as-token');
    expect(JSON.stringify(result)).not.toContain('as-token');
  });

  it('throws when the homeserver refuses, so revocation never fails silently', async () => {
    vi.stubEnv('MATRIX_AS_TOKEN', 'as-token');
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(JSON.stringify({ errcode: 'M_FORBIDDEN', error: 'no' }), { status: 403 }))
    );
    await expect(
      revokeMatrixSessions(WEB_ID, {
        serverName: SERVER_NAME,
        registrationPath: 'tests/nonexistent-registration-revoke-2.yaml',
      })
    ).rejects.toThrow(/M_FORBIDDEN/);
  });

  it('refuses before any homeserver call when the bridge is not configured', async () => {
    vi.stubEnv('MATRIX_AS_TOKEN', '');
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    await expect(
      revokeMatrixSessions(WEB_ID, {
        serverName: SERVER_NAME,
        registrationPath: 'tests/nonexistent-registration-revoke-3.yaml',
      })
    ).rejects.toThrow(/not configured/);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('control: a person can sign in again after revocation', async () => {
    vi.stubEnv('MATRIX_AS_TOKEN', 'as-token');
    const config = {
      serverName: SERVER_NAME,
      registrationPath: 'tests/nonexistent-registration-revoke-4.yaml',
    };
    vi.stubGlobal('fetch', ok());
    await revokeMatrixSessions(WEB_ID, config);
    vi.stubGlobal('fetch', ok({ access_token: 'fresh-token', device_id: 'DEV2' }));
    await expect(ensureMatrixSession(WEB_ID, config)).resolves.toMatchObject({
      accessToken: 'fresh-token',
      deviceId: 'DEV2',
    });
  });
});

describe('revocation follow-ups (PR 17 review F4-F6)', () => {
  const config = (n: number) => ({
    serverName: SERVER_NAME,
    registrationPath: `tests/nonexistent-registration-revoke-f${n}.yaml`,
  });

  it('F4: revokeMatrixDevice ends one device only, asserted as the person', async () => {
    vi.stubEnv('MATRIX_AS_TOKEN', 'as-token');
    vi.stubEnv('MATRIX_HS_URL', 'http://hs.test');
    const fetchMock = ok();
    vi.stubGlobal('fetch', fetchMock);
    const result = await backend.revokeMatrixDevice(WEB_ID, config(1), 'DEV/1');
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0]!;
    expect(String(url)).toBe(
      `http://hs.test/_matrix/client/v3/devices/DEV%2F1?user_id=${encodeURIComponent(result.mxid)}`
    );
    expect(init?.method).toBe('DELETE');
    expect(String(url)).not.toContain('logout');
    await expect(backend.revokeMatrixDevice(WEB_ID, config(1), '')).rejects.toThrow(/deviceId/);
  });

  it('F6: failures are typed, so "no such device" differs from a real failure', async () => {
    vi.stubEnv('MATRIX_AS_TOKEN', 'as-token');
    const answer = (status: number, body: unknown) =>
      vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify(body), { status })));

    answer(404, { errcode: 'M_NOT_FOUND', error: 'Unknown device' });
    const missing = await backend.revokeMatrixDevice(WEB_ID, config(2), 'GONE').catch((e) => e);
    expect(missing).toBeInstanceOf(backend.MatrixRevocationError);
    expect(missing).toMatchObject({ kind: 'not-found', status: 404, errcode: 'M_NOT_FOUND' });

    answer(401, { errcode: 'M_UNKNOWN_TOKEN', error: 'Invalid access token' });
    await expect(revokeMatrixSessions(WEB_ID, config(2))).rejects.toMatchObject({
      kind: 'refused',
      status: 401,
      errcode: 'M_UNKNOWN_TOKEN',
    });

    vi.stubGlobal('fetch', vi.fn(async () => Promise.reject(new TypeError('ECONNREFUSED'))));
    const down = await revokeMatrixSessions(WEB_ID, config(2)).catch((e) => e);
    expect(down).toMatchObject({ kind: 'unreachable' });
    expect((down as Error).cause).toBeInstanceOf(TypeError);

    vi.stubEnv('MATRIX_AS_TOKEN', '');
    await expect(revokeMatrixSessions(WEB_ID, config(3))).rejects.toMatchObject({ kind: 'not-configured' });
  });

  it('F5: a mint in flight when revocation starts is revoked again; one that starts during it is refused', async () => {
    vi.stubEnv('MATRIX_AS_TOKEN', 'as-token');
    let releaseRegister!: () => void;
    const registerGate = new Promise<void>((resolve) => (releaseRegister = resolve));
    let markRegisterStarted!: () => void;
    const registerStarted = new Promise<void>((resolve) => (markRegisterStarted = resolve));
    let markFirstLogoutDone!: () => void;
    const firstLogoutDone = new Promise<void>((resolve) => (markFirstLogoutDone = resolve));
    const logouts: number[] = [];
    let step = 0;
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: unknown) => {
        const path = String(url);
        if (path.includes('/register')) {
          markRegisterStarted();
          await registerGate;
          step += 1;
          return new Response(JSON.stringify({ access_token: 'raced-token', device_id: 'RACE' }), { status: 200 });
        }
        if (path.includes('/logout/all')) {
          logouts.push(step);
          markFirstLogoutDone();
        }
        return new Response('{}', { status: 200 });
      })
    );
    const inFlight = ensureMatrixSession(WEB_ID, config(4));
    await registerStarted;
    const revocation = revokeMatrixSessions(WEB_ID, config(4));
    await firstLogoutDone;
    await expect(ensureMatrixSession(WEB_ID, config(4))).rejects.toThrow(/being revoked/);
    releaseRegister();
    await expect(inFlight).resolves.toMatchObject({ accessToken: 'raced-token' });
    await revocation;
    // One logout before the raced mint finished, and one after it.
    expect(logouts).toEqual([0, 1]);
  });

  it('control: with nothing in flight, revocation is one call and minting works afterwards', async () => {
    vi.stubEnv('MATRIX_AS_TOKEN', 'as-token');
    const fetchMock = ok({ access_token: 'fresh', device_id: 'NEW' });
    vi.stubGlobal('fetch', fetchMock);
    await revokeMatrixSessions(WEB_ID, config(5));
    expect(fetchMock).toHaveBeenCalledTimes(1);
    await expect(ensureMatrixSession(WEB_ID, config(5))).resolves.toMatchObject({ accessToken: 'fresh' });
  });

  it('first-time /register in flight when revocation gets 404 M_NOT_FOUND still awaits and revokes the minted session', async () => {
    vi.stubEnv('MATRIX_AS_TOKEN', 'as-token');
    let releaseRegister!: () => void;
    const registerGate = new Promise<void>((resolve) => (releaseRegister = resolve));
    let markRegisterStarted!: () => void;
    const registerStarted = new Promise<void>((resolve) => (markRegisterStarted = resolve));
    let markFirstLogoutDone!: () => void;
    const firstLogoutDone = new Promise<void>((resolve) => (markFirstLogoutDone = resolve));
    let registered = false;
    const logoutResults: number[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: unknown) => {
        const path = String(url);
        if (path.includes('/register')) {
          markRegisterStarted();
          await registerGate;
          registered = true;
          return new Response(JSON.stringify({ access_token: 'raced-token', device_id: 'D1' }), { status: 200 });
        }
        if (path.includes('/logout/all')) {
          const status = registered ? 200 : 404;
          logoutResults.push(status);
          if (!registered) markFirstLogoutDone();
          return new Response(
            registered ? '{}' : JSON.stringify({ errcode: 'M_NOT_FOUND', error: 'User not found' }),
            { status }
          );
        }
        return new Response('{}', { status: 200 });
      })
    );
    const inFlight = ensureMatrixSession(WEB_ID, config(6));
    await registerStarted;
    const revocation = revokeMatrixSessions(WEB_ID, config(6));
    await firstLogoutDone;
    releaseRegister();
    await expect(inFlight).resolves.toMatchObject({ accessToken: 'raced-token' });
    await expect(revocation).resolves.toMatchObject({ mxid: expect.any(String) });
    expect(logoutResults).toEqual([404, 200]);
  });
});
