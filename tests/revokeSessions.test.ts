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
