import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  ensureMatrixSession,
  matrixMxidFor,
  reconcileMatrixIgnores,
  relayMxidFor,
  setMatrixIgnore,
  type MatrixBridgeConfig,
} from '../src/backend/index.js';

const SERVER_NAME = 'chat.example.org';
const AS_TOKEN = 'as-token';
const ALICE = 'https://alice.example.org/profile/card#me';
const BOB = 'https://bob.example.org/profile/card#me';
const CAROL = 'https://carol.example.org/profile/card#me';
const LIST = 'm.ignored_user_list';
const RECORD = 'cm.linked.managed_ignores';

const base: MatrixBridgeConfig = { serverName: SERVER_NAME, registrationPath: 'tests/nonexistent-registration-relay-ignores.yaml' };
const on: MatrixBridgeConfig = { ...base, relayIdentities: true };

/** Accounts and per-user account data, with the appservice `user_id` assertion. */
function accountDataHomeserver(registered: string[]) {
  const accounts = new Set(registered);
  const data = new Map<string, Map<string, unknown>>();
  const requests: { method: string; path: string }[] = [];
  const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status });
  const fetchMock = vi.fn(async (input: unknown, init?: RequestInit) => {
    const url = new URL(String(input));
    const method = init?.method ?? 'GET';
    const path = decodeURIComponent(url.pathname.replace('/_matrix/client/v3', ''));
    const body = init?.body === undefined ? undefined : JSON.parse(String(init.body));
    requests.push({ method, path });
    let m: RegExpMatchArray | null;
    if ((m = path.match(/^\/profile\/([^/]+)$/))) return accounts.has(m[1]!) ? json(200, {}) : json(404, { errcode: 'M_NOT_FOUND' });
    if ((m = path.match(/^\/user\/([^/]+)\/account_data\/([^/]+)$/))) {
      const [, mxid, type] = m as unknown as [string, string, string];
      if (url.searchParams.get('user_id') !== mxid) return json(403, { errcode: 'M_FORBIDDEN' });
      const store = data.get(mxid) ?? new Map<string, unknown>();
      data.set(mxid, store);
      if (method === 'GET') return store.has(type) ? json(200, structuredClone(store.get(type))) : json(404, { errcode: 'M_NOT_FOUND' });
      store.set(type, body);
      return json(200, {});
    }
    if (path === '/register') {
      accounts.add(`@${body.username}:${SERVER_NAME}`);
      return json(200, { access_token: `token-${body.username}`, device_id: 'DEV' });
    }
    return json(200, {});
  });
  return {
    fetchMock,
    requests,
    set(mxid: string, type: string, content: unknown) {
      const store = data.get(mxid) ?? new Map<string, unknown>();
      store.set(type, content);
      data.set(mxid, store);
    },
    get(mxid: string, type = LIST): any {
      return data.get(mxid)?.get(type);
    },
    ignored(mxid: string): string[] {
      return Object.keys(this.get(mxid)?.ignored_users ?? {}).sort();
    },
  };
}

let A: string, B: string, RB: string, C: string, RC: string, RA: string;
beforeEach(async () => {
  vi.stubEnv('MATRIX_AS_TOKEN', AS_TOKEN);
  vi.stubEnv('MATRIX_HS_URL', 'http://hs.test');
  [A, RA, B, RB, C, RC] = await Promise.all([
    matrixMxidFor(ALICE, base),
    relayMxidFor(ALICE, base),
    matrixMxidFor(BOB, base),
    relayMxidFor(BOB, base),
    matrixMxidFor(CAROL, base),
    relayMxidFor(CAROL, base),
  ]);
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const sorted = (...ids: string[]) => [...ids].sort();

describe('relayIdentities: ignore lists name the main id and the relay identity', () => {
  it('setMatrixIgnore on/off adds and removes both, and keeps the person\'s own entries', async () => {
    const hs = accountDataHomeserver([A]);
    vi.stubGlobal('fetch', hs.fetchMock);
    hs.set(A, LIST, { ignored_users: { [C]: { note: 'mine' } }, other: 1 });
    expect((await setMatrixIgnore(ALICE, BOB, true, on)).status).toBe('updated');
    expect(hs.ignored(A)).toEqual(sorted(B, RB, C));
    expect(hs.get(A, RECORD).users).toEqual(sorted(B, RB));
    expect((await setMatrixIgnore(ALICE, BOB, true, on)).status).toBe('unchanged');
    await setMatrixIgnore(ALICE, BOB, false, on);
    expect(hs.get(A)).toEqual({ ignored_users: { [C]: { note: 'mine' } }, other: 1 });
  });

  it('reconcile names both for every counterpart, and removes both when the block ends', async () => {
    const hs = accountDataHomeserver([A]);
    vi.stubGlobal('fetch', hs.fetchMock);
    hs.set(A, LIST, { ignored_users: { [RC]: {} } }); // the person's own entry, even a relay identity, stays theirs
    await reconcileMatrixIgnores(ALICE, [BOB, CAROL], on);
    expect(hs.ignored(A)).toEqual(sorted(B, RB, C, RC));
    expect(hs.get(A, RECORD).users).toEqual(sorted(B, RB, C));
    await reconcileMatrixIgnores(ALICE, [], on);
    expect(hs.ignored(A)).toEqual([RC]);
  });

  it('the mint path (ignoredWebIdsFor) names both before the session is returned', async () => {
    const hs = accountDataHomeserver([]);
    vi.stubGlobal('fetch', hs.fetchMock);
    await ensureMatrixSession(ALICE, { ...on, ignoredWebIdsFor: () => [BOB] });
    expect(hs.ignored(A)).toEqual(sorted(B, RB));
  });

  it("never names the person's own main id or relay identity", async () => {
    const hs = accountDataHomeserver([A]);
    vi.stubGlobal('fetch', hs.fetchMock);
    await reconcileMatrixIgnores(ALICE, [ALICE, BOB], on);
    expect(hs.ignored(A)).toEqual(sorted(B, RB));
    expect(hs.ignored(A)).not.toContain(RA);
  });

  it('keyed mode: both ids are keyed', async () => {
    const keyed: MatrixBridgeConfig = { ...on, idDerivation: 'keyed', idKey: 'test-key-A-0123456789abcdef0123456789' };
    const [kA, kB, kRB] = await Promise.all([matrixMxidFor(ALICE, keyed), matrixMxidFor(BOB, keyed), relayMxidFor(BOB, keyed)]);
    expect(kRB).not.toBe(RB);
    const hs = accountDataHomeserver([kA]);
    vi.stubGlobal('fetch', hs.fetchMock);
    await setMatrixIgnore(ALICE, BOB, true, keyed);
    expect(hs.ignored(kA)).toEqual(sorted(kB, kRB));
  });
});

describe('control: without relayIdentities nothing changes', () => {
  it('setMatrixIgnore and reconcile name main ids only, with the same calls as before', async () => {
    const hs = accountDataHomeserver([A]);
    vi.stubGlobal('fetch', hs.fetchMock);
    await setMatrixIgnore(ALICE, BOB, true, base);
    await reconcileMatrixIgnores(ALICE, [BOB, CAROL], base);
    expect(hs.ignored(A)).toEqual(sorted(B, C));
    expect(hs.get(A, RECORD).target).toEqual(sorted(B, C));
  });

  it('turning the option off later: reconcile and unblock lift the relay identities the package added', async () => {
    const hs = accountDataHomeserver([A]);
    vi.stubGlobal('fetch', hs.fetchMock);
    await reconcileMatrixIgnores(ALICE, [BOB, CAROL], on);
    await setMatrixIgnore(ALICE, CAROL, false, base);
    expect(hs.ignored(A)).toEqual(sorted(B, RB));
    await reconcileMatrixIgnores(ALICE, [BOB], base);
    expect(hs.ignored(A)).toEqual([B]);
  });
});
