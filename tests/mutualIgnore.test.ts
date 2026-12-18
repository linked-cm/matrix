import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as backend from '../src/backend/index.js';
import {
  ensureMatrixSession,
  matrixMxidFor,
  MatrixIgnoreError,
  reconcileMatrixIgnores,
  setMatrixIgnore,
  setMatrixMutualIgnore,
  type MatrixBridgeConfig,
} from '../src/backend/index.js';

const SERVER_NAME = 'chat.example.org';
const AS_TOKEN = 'as-token';
const ALICE = 'https://alice.example.org/profile/card#me';
const BOB = 'https://bob.example.org/profile/card#me';
const CAROL = 'https://carol.example.org/profile/card#me';
const DAVE = 'https://dave.example.org/profile/card#me';
const RECORD = 'cm.linked.managed_ignores';

const config: MatrixBridgeConfig = {
  serverName: SERVER_NAME,
  registrationPath: 'tests/nonexistent-registration-ignores.yaml',
};
const mx = (webId: string) => matrixMxidFor(webId, config);

/**
 * In-memory homeserver: accounts, per-user account data, and the appservice
 * `user_id` assertion. Every response waits a random few milliseconds so
 * concurrent read-modify-writes really interleave.
 */
function fakeHomeserver(registered: string[]) {
  const accounts = new Set(registered);
  const accountData = new Map<string, Map<string, unknown>>();
  const writes: { mxid: string; type: string; content: any }[] = [];
  const requests: { method: string; path: string }[] = [];
  let failNext: ((method: string, path: string) => boolean) | undefined;
  const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status });

  const fetchMock = vi.fn(async (input: unknown, init?: RequestInit) => {
    await new Promise((resolve) => setTimeout(resolve, Math.random() * 4));
    const url = new URL(String(input));
    const method = init?.method ?? 'GET';
    const path = decodeURIComponent(url.pathname.replace('/_matrix/client/v3', ''));
    requests.push({ method, path });
    if ((init?.headers as Record<string, string>)?.Authorization !== `Bearer ${AS_TOKEN}`) {
      return json(401, { errcode: 'M_UNKNOWN_TOKEN' });
    }
    if (failNext?.(method, path)) {
      failNext = undefined;
      return json(500, { errcode: 'M_UNKNOWN', error: 'boom' });
    }
    let m: RegExpMatchArray | null;
    if ((m = path.match(/^\/profile\/([^/]+)$/))) {
      return accounts.has(m[1]!) ? json(200, {}) : json(404, { errcode: 'M_NOT_FOUND' });
    }
    if ((m = path.match(/^\/user\/([^/]+)\/account_data\/([^/]+)$/))) {
      const [, mxid, type] = m as unknown as [string, string, string];
      if (url.searchParams.get('user_id') !== mxid) return json(403, { errcode: 'M_FORBIDDEN' });
      const store = accountData.get(mxid) ?? new Map<string, unknown>();
      accountData.set(mxid, store);
      if (method === 'GET') {
        return store.has(type)
          ? json(200, structuredClone(store.get(type)))
          : json(404, { errcode: 'M_NOT_FOUND', error: 'Data not found.' });
      }
      const content = JSON.parse(String(init?.body));
      store.set(type, content);
      writes.push({ mxid, type, content });
      return json(200, {});
    }
    if (path === '/register') {
      const { username } = JSON.parse(String(init?.body));
      accounts.add(`@${username}:${SERVER_NAME}`);
      return json(200, { access_token: `token-${username}`, device_id: 'DEV' });
    }
    return json(200, {});
  });

  return {
    fetchMock,
    writes,
    requests,
    accounts,
    failOnce(match: (method: string, path: string) => boolean) {
      failNext = match;
    },
    get(mxid: string, type = 'm.ignored_user_list'): any {
      return accountData.get(mxid)?.get(type);
    },
    set(mxid: string, type: string, content: unknown) {
      const store = accountData.get(mxid) ?? new Map<string, unknown>();
      store.set(type, content);
      accountData.set(mxid, store);
    },
    ignored(mxid: string): string[] {
      return Object.keys(this.get(mxid)?.ignored_users ?? {}).sort();
    },
  };
}

let A: string, B: string, C: string, D: string;
beforeEach(async () => {
  vi.stubEnv('MATRIX_AS_TOKEN', AS_TOKEN);
  vi.stubEnv('MATRIX_HS_URL', 'http://hs.test');
  [A, B, C, D] = await Promise.all([mx(ALICE), mx(BOB), mx(CAROL), mx(DAVE)]);
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe('setMatrixIgnore (one direction)', () => {
  it("on and off write only from's account data and never read or change to's", async () => {
    const hs = fakeHomeserver([A, B]);
    vi.stubGlobal('fetch', hs.fetchMock);
    hs.set(B, 'm.ignored_user_list', { ignored_users: { [C]: {} } });

    expect(await setMatrixIgnore(ALICE, BOB, true, config)).toEqual({ mxid: A, status: 'updated' });
    expect(hs.ignored(A)).toEqual([B]);
    expect(hs.get(A, RECORD)).toEqual({ users: [B] });

    expect(await setMatrixIgnore(ALICE, BOB, false, config)).toEqual({ mxid: A, status: 'updated' });
    expect(hs.ignored(A)).toEqual([]);

    expect(hs.writes.every((w) => w.mxid === A)).toBe(true);
    expect(hs.requests.some((r) => r.path.includes(B))).toBe(false);
    expect(hs.get(B)).toEqual({ ignored_users: { [C]: {} } });
    expect(hs.get(B, RECORD)).toBeUndefined();
  });

  it("keeps from's own ignore of the same person, and is idempotent", async () => {
    const hs = fakeHomeserver([A, B]);
    vi.stubGlobal('fetch', hs.fetchMock);
    hs.set(A, 'm.ignored_user_list', { ignored_users: { [B]: {} } });
    expect((await setMatrixIgnore(ALICE, BOB, true, config)).status).toBe('unchanged');
    expect((await setMatrixIgnore(ALICE, BOB, false, config)).status).toBe('unchanged');
    expect(hs.ignored(A)).toEqual([B]);
    expect(hs.writes).toEqual([]);
  });

  it('is no-account when from has no account, and refuses bad input', async () => {
    const hs = fakeHomeserver([B]);
    vi.stubGlobal('fetch', hs.fetchMock);
    expect(await setMatrixIgnore(ALICE, BOB, true, config)).toEqual({ mxid: A, status: 'no-account' });
    expect(hs.writes).toEqual([]);
    await expect(setMatrixIgnore(ALICE, ALICE, true, config)).rejects.toThrow(TypeError);
    await expect(setMatrixIgnore(ALICE, BOB, 1 as unknown as boolean, config)).rejects.toThrow(TypeError);
  });

  it('control: the mutual convenience still writes both lists', async () => {
    const hs = fakeHomeserver([A, B]);
    vi.stubGlobal('fetch', hs.fetchMock);
    await setMatrixMutualIgnore(ALICE, BOB, true, config);
    expect(new Set(hs.writes.map((w) => w.mxid))).toEqual(new Set([A, B]));
    expect(hs.ignored(A)).toEqual([B]);
    expect(hs.ignored(B)).toEqual([A]);
  });
});

describe('setMatrixMutualIgnore', () => {
  it('on: each person ignores the other, written as that person through the appservice', async () => {
    const hs = fakeHomeserver([A, B]);
    vi.stubGlobal('fetch', hs.fetchMock);

    const result = await setMatrixMutualIgnore(ALICE, BOB, true, config);

    expect(result).toEqual({ a: { mxid: A, status: 'updated' }, b: { mxid: B, status: 'updated' } });
    expect(hs.ignored(A)).toEqual([B]);
    expect(hs.ignored(B)).toEqual([A]);
    expect(hs.get(A, RECORD)).toEqual({ users: [B] });
    expect(hs.get(B, RECORD)).toEqual({ users: [A] });
  });

  it("keeps a person's own ignores, their other content, and their own ignore of the same person, through on and off", async () => {
    const hs = fakeHomeserver([A, B]);
    vi.stubGlobal('fetch', hs.fetchMock);
    hs.set(A, 'm.ignored_user_list', { ignored_users: { [C]: { note: 'mine' } }, 'org.example.other': 1 });
    hs.set(B, 'm.ignored_user_list', { ignored_users: { [A]: {} } }); // Bob already ignores Alice himself

    const on = await setMatrixMutualIgnore(ALICE, BOB, true, config);
    expect(on.b.status).toBe('unchanged');
    expect(hs.get(A)).toEqual({ ignored_users: { [C]: { note: 'mine' }, [B]: {} }, 'org.example.other': 1 });
    expect(hs.get(B, RECORD)).toBeUndefined(); // Bob's own entry is not the package's

    await setMatrixMutualIgnore(ALICE, BOB, false, config);
    expect(hs.get(A)).toEqual({ ignored_users: { [C]: { note: 'mine' } }, 'org.example.other': 1 });
    expect(hs.ignored(B)).toEqual([A]);
  });

  it("off removes only the package's entries, even after a client rewrote the list whole", async () => {
    const hs = fakeHomeserver([A, B]);
    vi.stubGlobal('fetch', hs.fetchMock);
    await setMatrixMutualIgnore(ALICE, BOB, true, config);
    // Alice's own client ignores Dave the way matrix-js-sdk does: the whole list, every value {}.
    hs.set(A, 'm.ignored_user_list', { ignored_users: { [B]: {}, [D]: {} } });

    const off = await setMatrixMutualIgnore(ALICE, BOB, false, config);

    expect(off).toEqual({ a: { mxid: A, status: 'updated' }, b: { mxid: B, status: 'updated' } });
    expect(hs.ignored(A)).toEqual([D]);
    expect(hs.ignored(B)).toEqual([]);
    expect(hs.get(A, RECORD)).toEqual({ users: [] });
  });

  it('is idempotent: on/on writes nothing the second time, off/off likewise', async () => {
    const hs = fakeHomeserver([A, B]);
    vi.stubGlobal('fetch', hs.fetchMock);
    await setMatrixMutualIgnore(ALICE, BOB, true, config);
    const writesAfterOn = hs.writes.length;
    expect(await setMatrixMutualIgnore(ALICE, BOB, true, config)).toEqual({
      a: { mxid: A, status: 'unchanged' },
      b: { mxid: B, status: 'unchanged' },
    });
    expect(hs.writes.length).toBe(writesAfterOn);
    expect(hs.ignored(A)).toEqual([B]);

    await setMatrixMutualIgnore(ALICE, BOB, false, config);
    const writesAfterOff = hs.writes.length;
    expect((await setMatrixMutualIgnore(ALICE, BOB, false, config)).a.status).toBe('unchanged');
    expect(hs.writes.length).toBe(writesAfterOff);
    expect(hs.ignored(A)).toEqual([]);
  });

  it('on then off then on ends ignored; repeated pairs end in the last state', async () => {
    const hs = fakeHomeserver([A, B]);
    vi.stubGlobal('fetch', hs.fetchMock);
    for (const on of [true, false, true, true, false, true]) {
      await setMatrixMutualIgnore(ALICE, BOB, on, config);
    }
    expect(hs.ignored(A)).toEqual([B]);
    expect(hs.ignored(B)).toEqual([A]);
  });

  it('concurrent changes for one person never lose an entry', async () => {
    const hs = fakeHomeserver([A, B, C, D]);
    vi.stubGlobal('fetch', hs.fetchMock);
    hs.set(A, 'm.ignored_user_list', { ignored_users: { '@own:chat.example.org': {} } });

    await Promise.all([
      setMatrixMutualIgnore(ALICE, BOB, true, config),
      setMatrixMutualIgnore(ALICE, CAROL, true, config),
      setMatrixMutualIgnore(DAVE, ALICE, true, config),
    ]);
    expect(hs.ignored(A)).toEqual(['@own:chat.example.org', B, C, D].sort());
    expect(hs.get(A, RECORD).users).toEqual([B, C, D].sort());

    // An on and an off for the same person, interleaved: both apply, in call order.
    await Promise.all([
      setMatrixMutualIgnore(ALICE, BOB, false, config),
      setMatrixMutualIgnore(ALICE, CAROL, true, config),
      reconcileMatrixIgnores(ALICE, [CAROL, DAVE], config),
    ]);
    expect(hs.ignored(A)).toEqual(['@own:chat.example.org', C, D].sort());
  });

  it('a person with no Matrix account is skipped, and nothing is written for them', async () => {
    const hs = fakeHomeserver([A]);
    vi.stubGlobal('fetch', hs.fetchMock);

    const result = await setMatrixMutualIgnore(ALICE, BOB, true, config);

    expect(result).toEqual({ a: { mxid: A, status: 'updated' }, b: { mxid: B, status: 'no-account' } });
    expect(hs.ignored(A)).toEqual([B]);
    expect(hs.writes.some((w) => w.mxid === B)).toBe(false);
  });

  it('a failure halfway leaves no entry that looks like the person\'s own; a retry completes it', async () => {
    const hs = fakeHomeserver([A, B]);
    vi.stubGlobal('fetch', hs.fetchMock);
    hs.failOnce((method, path) => method === 'PUT' && path === `/user/${A}/account_data/m.ignored_user_list`);

    await expect(setMatrixMutualIgnore(ALICE, BOB, true, config)).rejects.toMatchObject({
      name: 'MatrixIgnoreError',
      kind: 'refused',
      status: 500,
    });
    expect(hs.ignored(B)).toEqual([A]); // the other side was still applied
    expect(hs.ignored(A)).toEqual([]);
    expect(hs.get(A, RECORD)).toEqual({ users: [B] });

    await setMatrixMutualIgnore(ALICE, BOB, true, config);
    expect(hs.ignored(A)).toEqual([B]);
    await setMatrixMutualIgnore(ALICE, BOB, false, config);
    expect(hs.ignored(A)).toEqual([]);
  });

  it('refuses bad input before any homeserver call', async () => {
    const hs = fakeHomeserver([A, B]);
    vi.stubGlobal('fetch', hs.fetchMock);
    await expect(setMatrixMutualIgnore(ALICE, ALICE, true, config)).rejects.toThrow(TypeError);
    await expect(setMatrixMutualIgnore(ALICE, '', true, config)).rejects.toThrow(TypeError);
    await expect(setMatrixMutualIgnore(ALICE, BOB, 'yes' as unknown as boolean, config)).rejects.toThrow(TypeError);
    expect(hs.fetchMock).not.toHaveBeenCalled();
  });

  it('throws not-configured with no as_token', async () => {
    vi.stubEnv('MATRIX_AS_TOKEN', '');
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    const err = await setMatrixMutualIgnore(ALICE, BOB, true, {
      ...config,
      registrationPath: 'tests/nonexistent-registration-ignores-2.yaml',
    }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(MatrixIgnoreError);
    expect((err as MatrixIgnoreError).kind).toBe('not-configured');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('throws unreachable when the homeserver cannot be reached', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => { throw new Error('ECONNREFUSED'); }));
    await expect(setMatrixMutualIgnore(ALICE, BOB, true, config)).rejects.toMatchObject({ kind: 'unreachable' });
  });

  it('resolves MXIDs with the configured derivation (keyed)', async () => {
    const keyed: MatrixBridgeConfig = { ...config, idDerivation: 'keyed', idKey: 'test-key-A-0123456789abcdef0123456789' };
    const [kA, kB] = await Promise.all([matrixMxidFor(ALICE, keyed), matrixMxidFor(BOB, keyed)]);
    expect(kA).not.toBe(A);
    const hs = fakeHomeserver([kA, kB]);
    vi.stubGlobal('fetch', hs.fetchMock);
    await setMatrixMutualIgnore(ALICE, BOB, true, keyed);
    expect(hs.ignored(kA)).toEqual([kB]);
  });
});

describe('reconcileMatrixIgnores', () => {
  it("makes the package's entries exactly the given list and keeps the person's own", async () => {
    const hs = fakeHomeserver([A, B, C, D]);
    vi.stubGlobal('fetch', hs.fetchMock);
    hs.set(A, 'm.ignored_user_list', { ignored_users: { [D]: {} } });
    await setMatrixMutualIgnore(ALICE, BOB, true, config);

    expect(await reconcileMatrixIgnores(ALICE, [CAROL, DAVE], config)).toEqual({ mxid: A, status: 'updated' });
    expect(hs.ignored(A)).toEqual([C, D].sort());
    expect(hs.get(A, RECORD)).toEqual({ users: [C] }); // Dave was Alice's own

    expect((await reconcileMatrixIgnores(ALICE, [CAROL, DAVE], config)).status).toBe('unchanged');
    await reconcileMatrixIgnores(ALICE, [], config);
    expect(hs.ignored(A)).toEqual([D]);
  });

  it('applies an ignore set while the person had no account, once they have one', async () => {
    const hs = fakeHomeserver([A]);
    vi.stubGlobal('fetch', hs.fetchMock);
    expect((await setMatrixMutualIgnore(ALICE, BOB, true, config)).b.status).toBe('no-account');
    expect((await reconcileMatrixIgnores(BOB, [ALICE], config)).status).toBe('no-account');

    hs.accounts.add(B); // Bob is provisioned
    expect(await reconcileMatrixIgnores(BOB, [ALICE], config)).toEqual({ mxid: B, status: 'updated' });
    expect(hs.ignored(B)).toEqual([A]);
  });
});

describe('ensureMatrixSession with ignoredWebIdsFor', () => {
  it('a newly provisioned person gets their ignores before the session is returned', async () => {
    const hs = fakeHomeserver([A]);
    vi.stubGlobal('fetch', hs.fetchMock);
    await setMatrixMutualIgnore(ALICE, BOB, true, config);
    const ignoredWebIdsFor = vi.fn(async (webId: string) => (webId === BOB ? [ALICE] : []));

    const identity = await ensureMatrixSession(BOB, { ...config, ignoredWebIdsFor });

    expect(identity.mxid).toBe(B);
    expect(ignoredWebIdsFor).toHaveBeenCalledWith(BOB);
    expect(hs.ignored(B)).toEqual([A]);
    expect(hs.get(B, RECORD)).toEqual({ users: [A] });
  });

  it('refuses the session and removes the new device when the ignores cannot be applied', async () => {
    const hs = fakeHomeserver([]);
    vi.stubGlobal('fetch', hs.fetchMock);
    const ignoredWebIdsFor = vi.fn(async () => {
      throw new Error('host store down');
    });

    await expect(ensureMatrixSession(BOB, { ...config, ignoredWebIdsFor })).rejects.toThrow(/ignore list/);
    expect(hs.requests).toContainEqual({ method: 'DELETE', path: '/devices/DEV' });
  });

  it('control: without ignoredWebIdsFor a mint makes exactly the calls it made before', async () => {
    const hs = fakeHomeserver([]);
    vi.stubGlobal('fetch', hs.fetchMock);
    await ensureMatrixSession(BOB, config, 'Bob');
    expect(hs.requests.map((r) => `${r.method} ${r.path}`)).toEqual([
      'POST /register',
      `PUT /user/${B}/account_data/cm.linked.webid`,
      `PUT /profile/${B}/displayname`,
    ]);
  });
});

describe('control: existing backend API', () => {
  it('still exports every earlier name, with the same arity', () => {
    const exported = backend as Record<string, unknown>;
    const earlier: Record<string, number> = {
      ensureMatrixSession: 3,
      matrixAsToken: 0,
      matrixHsToken: 0,
      revokeMatrixDevice: 3,
      revokeMatrixSessions: 2,
      assertMatrixIdDerivation: 1,
      matrixLocalpartFor: 2,
      matrixMxidFor: 2,
      createMatrixSessionHandler: 1,
      registerMatrixRoutes: 2,
      createMatrixModerationHandler: 1,
      createMatrixEnforcedSendHandler: 1,
      createModeratedRoomPowerLevels: 1,
      matrixEventActorOf: 2,
    };
    for (const [name, arity] of Object.entries(earlier)) {
      expect(typeof exported[name], name).toBe('function');
      expect((exported[name] as Function).length, name).toBe(arity);
    }
    expect(typeof exported.MatrixRevocationError).toBe('function');
    expect(exported.MATRIX_ID_KEY_ENV).toBe('MATRIX_ID_KEY');
    expect(exported.DEFAULT_MATRIX_ACTOR_FIELD).toBe('cm.linked.actor');
  });
});
