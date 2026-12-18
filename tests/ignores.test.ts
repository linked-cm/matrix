import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as backend from '../src/backend/index.js';
import {
  createMatrixSessionHandler,
  ensureMatrixSession,
  matrixMxidFor,
  MatrixIgnoreError,
  MatrixRevocationError,
  reconcileMatrixIgnores,
  setMatrixIgnore,
  type MatrixBridgeConfig,
} from '../src/backend/index.js';

const SERVER_NAME = 'chat.example.org';
const AS_TOKEN = 'as-token';
const ALICE = 'https://alice.example.org/profile/card#me';
const BOB = 'https://bob.example.org/profile/card#me';
const CAROL = 'https://carol.example.org/profile/card#me';
const DAVE = 'https://dave.example.org/profile/card#me';
const LIST = 'm.ignored_user_list';
const RECORD = 'cm.linked.managed_ignores';

const config: MatrixBridgeConfig = {
  serverName: SERVER_NAME,
  registrationPath: 'tests/nonexistent-registration-ignores.yaml',
};
const mx = (webId: string) => matrixMxidFor(webId, config);

type Interceptor = (req: { method: string; path: string; user: string | null; body: any }) => Response | void;

/**
 * In-memory homeserver: accounts, per-user account data, and the appservice
 * `user_id` assertion. Every response waits a random few milliseconds so
 * concurrent calls really interleave. `intercept` runs before each request is
 * served: it can answer instead, or change state first (another client's write).
 */
function fakeHomeserver(registered: string[]) {
  const accounts = new Set(registered);
  const accountData = new Map<string, Map<string, unknown>>();
  const writes: { mxid: string; type: string; content: any }[] = [];
  const requests: { method: string; path: string }[] = [];
  const interceptors: Interceptor[] = [];
  const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status });

  const fetchMock = vi.fn(async (input: unknown, init?: RequestInit) => {
    await new Promise((resolve) => setTimeout(resolve, Math.random() * 4));
    const url = new URL(String(input));
    const method = init?.method ?? 'GET';
    const path = decodeURIComponent(url.pathname.replace('/_matrix/client/v3', ''));
    const body = init?.body === undefined ? undefined : JSON.parse(String(init.body));
    requests.push({ method, path });
    for (const intercept of [...interceptors]) {
      const answer = intercept({ method, path, user: url.searchParams.get('user_id'), body });
      if (answer) return answer;
    }
    if ((init?.headers as Record<string, string>)?.Authorization !== `Bearer ${AS_TOKEN}`) {
      return json(401, { errcode: 'M_UNKNOWN_TOKEN' });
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
      store.set(type, body);
      writes.push({ mxid, type, content: body });
      return json(200, {});
    }
    if (path === '/register') {
      accounts.add(`@${body.username}:${SERVER_NAME}`);
      return json(200, { access_token: `token-${body.username}`, device_id: 'DEV' });
    }
    return json(200, {});
  });

  const hs = {
    fetchMock,
    writes,
    requests,
    accounts,
    intercept(fn: Interceptor) {
      interceptors.push(fn);
    },
    /** Answer the `nth` (1-based) request matching `match` with `response`, once. */
    failNth(match: (method: string, path: string) => boolean, nth = 1, status = 500) {
      let seen = 0;
      hs.intercept(({ method, path }) => {
        if (!match(method, path)) return;
        seen += 1;
        if (seen === nth) return json(status, { errcode: 'M_UNKNOWN', error: 'boom' });
      });
    },
    get(mxid: string, type = LIST): any {
      return accountData.get(mxid)?.get(type);
    },
    set(mxid: string, type: string, content: unknown) {
      const store = accountData.get(mxid) ?? new Map<string, unknown>();
      store.set(type, content);
      accountData.set(mxid, store);
    },
    ignored(mxid: string): string[] {
      return Object.keys(hs.get(mxid)?.ignored_users ?? {}).sort();
    },
    /** The person's own client ignoring someone, the way matrix-js-sdk writes: the whole list, every value {}. */
    clientIgnores(mxid: string, other: string) {
      hs.set(mxid, LIST, { ignored_users: Object.fromEntries([...hs.ignored(mxid), other].map((u) => [u, {}])) });
    },
    owned(mxid: string): string[] {
      return hs.get(mxid, RECORD)?.users ?? [];
    },
  };
  return hs;
}

const isList = (mxid: string) => (method: string, path: string) => method === 'PUT' && path === `/user/${mxid}/account_data/${LIST}`;
const isRecordPut = (mxid: string) => (method: string, path: string) => method === 'PUT' && path === `/user/${mxid}/account_data/${RECORD}`;

let A: string, B: string, C: string, D: string;
beforeEach(async () => {
  vi.stubEnv('MATRIX_AS_TOKEN', AS_TOKEN);
  vi.stubEnv('MATRIX_HS_URL', 'http://hs.test');
  [A, B, C, D] = await Promise.all([mx(ALICE), mx(BOB), mx(CAROL), mx(DAVE)]);
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('setMatrixIgnore', () => {
  it("on and off write only from's account data and never touch to's", async () => {
    const hs = fakeHomeserver([A, B]);
    vi.stubGlobal('fetch', hs.fetchMock);
    hs.set(B, LIST, { ignored_users: { [C]: {} } });

    expect(await setMatrixIgnore(ALICE, BOB, true, config)).toEqual({ mxid: A, status: 'updated' });
    expect(hs.ignored(A)).toEqual([B]);
    expect(hs.owned(A)).toEqual([B]);
    expect(await setMatrixIgnore(ALICE, BOB, false, config)).toEqual({ mxid: A, status: 'updated' });
    expect(hs.ignored(A)).toEqual([]);

    expect(hs.writes.every((w) => w.mxid === A)).toBe(true);
    expect(hs.requests.some((r) => r.path.includes(B))).toBe(false);
    expect(hs.get(B)).toEqual({ ignored_users: { [C]: {} } });
  });

  it("keeps the person's own ignores, their other content, and their own ignore of the same person", async () => {
    const hs = fakeHomeserver([A]);
    vi.stubGlobal('fetch', hs.fetchMock);
    hs.set(A, LIST, { ignored_users: { [C]: { note: 'mine' }, [B]: {} }, 'org.example.other': 1 });

    expect((await setMatrixIgnore(ALICE, BOB, true, config)).status).toBe('unchanged');
    expect((await setMatrixIgnore(ALICE, DAVE, true, config)).status).toBe('updated');
    await setMatrixIgnore(ALICE, BOB, false, config);
    await setMatrixIgnore(ALICE, DAVE, false, config);
    expect(hs.get(A)).toEqual({ ignored_users: { [C]: { note: 'mine' }, [B]: {} }, 'org.example.other': 1 });
  });

  it('is idempotent: a repeated on or off writes nothing', async () => {
    const hs = fakeHomeserver([A]);
    vi.stubGlobal('fetch', hs.fetchMock);
    await setMatrixIgnore(ALICE, BOB, true, config);
    const afterOn = hs.writes.length;
    expect((await setMatrixIgnore(ALICE, BOB, true, config)).status).toBe('unchanged');
    expect(hs.writes.length).toBe(afterOn);
    await setMatrixIgnore(ALICE, BOB, false, config);
    const afterOff = hs.writes.length;
    expect((await setMatrixIgnore(ALICE, BOB, false, config)).status).toBe('unchanged');
    expect(hs.writes.length).toBe(afterOff);
  });

  it('refuses bad input before any homeserver call', async () => {
    const hs = fakeHomeserver([A]);
    vi.stubGlobal('fetch', hs.fetchMock);
    await expect(setMatrixIgnore(ALICE, ALICE, true, config)).rejects.toThrow(TypeError);
    await expect(setMatrixIgnore(ALICE, `${ALICE}/`, true, config)).rejects.toThrow(TypeError);
    await expect(setMatrixIgnore('', BOB, true, config)).rejects.toThrow(TypeError);
    await expect(setMatrixIgnore(ALICE, BOB, 'yes' as unknown as boolean, config)).rejects.toThrow(TypeError);
    await expect(setMatrixIgnore(ALICE, 'mailto:bob', true, config)).rejects.toMatchObject({ kind: 'invalid' });
    expect(hs.fetchMock).not.toHaveBeenCalled();
  });

  it('throws not-configured with no as_token, and unreachable when the homeserver is down', async () => {
    vi.stubEnv('MATRIX_AS_TOKEN', '');
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    const err = await setMatrixIgnore(ALICE, BOB, true, {
      ...config,
      registrationPath: 'tests/nonexistent-registration-ignores-2.yaml',
    }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(MatrixIgnoreError);
    expect((err as MatrixIgnoreError).kind).toBe('not-configured');
    expect(fetchMock).not.toHaveBeenCalled();

    vi.stubEnv('MATRIX_AS_TOKEN', AS_TOKEN);
    vi.stubGlobal('fetch', vi.fn(async () => { throw new Error('ECONNREFUSED'); }));
    await expect(setMatrixIgnore(ALICE, BOB, true, config)).rejects.toMatchObject({ kind: 'unreachable' });
  });

  it('resolves MXIDs with the configured derivation (keyed)', async () => {
    const keyed: MatrixBridgeConfig = { ...config, idDerivation: 'keyed', idKey: 'test-key-A-0123456789abcdef0123456789' };
    const [kA, kB] = await Promise.all([matrixMxidFor(ALICE, keyed), matrixMxidFor(BOB, keyed)]);
    expect(kA).not.toBe(A);
    const hs = fakeHomeserver([kA]);
    vi.stubGlobal('fetch', hs.fetchMock);
    await setMatrixIgnore(ALICE, BOB, true, keyed);
    expect(hs.ignored(kA)).toEqual([kB]);
  });
});

describe('no account', () => {
  it('a 404 M_NOT_FOUND profile is no-account, and nothing is written', async () => {
    const hs = fakeHomeserver([]);
    vi.stubGlobal('fetch', hs.fetchMock);
    expect(await setMatrixIgnore(ALICE, BOB, true, config)).toEqual({ mxid: A, status: 'no-account' });
    expect(hs.writes).toEqual([]);
  });

  it('any other profile failure, a bare 404 included, is an error, and nothing is written', async () => {
    for (const answer of [new Response('not found', { status: 404 }), new Response('{}', { status: 403 })]) {
      const hs = fakeHomeserver([A]);
      vi.stubGlobal('fetch', hs.fetchMock);
      hs.intercept(({ path }) => (path === `/profile/${A}` ? answer.clone() : undefined));
      await expect(setMatrixIgnore(ALICE, BOB, true, config)).rejects.toMatchObject({ kind: 'refused' });
      expect(hs.writes).toEqual([]);
    }
  });
});

describe('unparseable content fails closed', () => {
  const cases: [string, (hs: ReturnType<typeof fakeHomeserver>) => void][] = [
    ['a non-JSON 200 list', (hs) => hs.intercept(({ method, path }) =>
      method === 'GET' && path === `/user/${A}/account_data/${LIST}` ? new Response('<html>', { status: 200 }) : undefined)],
    ['an array ignored_users', (hs) => hs.set(A, LIST, { ignored_users: [C] })],
    ['a string record', (hs) => hs.set(A, RECORD, { users: C })],
    ['a record with a non-string entry', (hs) => hs.set(A, RECORD, { users: [C, 7] })],
  ];
  for (const [name, arrange] of cases) {
    it(`${name}: refused, nothing written`, async () => {
      const hs = fakeHomeserver([A]);
      vi.stubGlobal('fetch', hs.fetchMock);
      arrange(hs);
      await expect(setMatrixIgnore(ALICE, BOB, true, config)).rejects.toMatchObject({ kind: 'refused' });
      await expect(reconcileMatrixIgnores(ALICE, [], config)).rejects.toMatchObject({ kind: 'refused' });
      expect(hs.writes).toEqual([]);
    });
  }

  it('control: empty content (a cleared list) is an empty list', async () => {
    const hs = fakeHomeserver([A]);
    vi.stubGlobal('fetch', hs.fetchMock);
    hs.set(A, LIST, {});
    hs.set(A, RECORD, {});
    await setMatrixIgnore(ALICE, BOB, true, config);
    expect(hs.ignored(A)).toEqual([B]);
  });
});

describe("a failure midway never costs the person's own ignore", () => {
  it('list write fails on on; the person then ignores the same person; reconcile to [] keeps it', async () => {
    const hs = fakeHomeserver([A]);
    vi.stubGlobal('fetch', hs.fetchMock);
    hs.failNth(isList(A));
    await expect(setMatrixIgnore(ALICE, BOB, true, config)).rejects.toMatchObject({ kind: 'refused', status: 500 });
    expect(hs.ignored(A)).toEqual([]);

    hs.clientIgnores(A, B);
    await reconcileMatrixIgnores(ALICE, [], config);
    expect(hs.ignored(A)).toEqual([B]);
    await setMatrixIgnore(ALICE, BOB, false, config);
    expect(hs.ignored(A)).toEqual([B]);
  });

  it('control: list write fails on on; a retry completes it and off then removes it', async () => {
    const hs = fakeHomeserver([A]);
    vi.stubGlobal('fetch', hs.fetchMock);
    hs.failNth(isList(A));
    await expect(setMatrixIgnore(ALICE, BOB, true, config)).rejects.toThrow();
    await setMatrixIgnore(ALICE, BOB, true, config);
    expect(hs.ignored(A)).toEqual([B]);
    await setMatrixIgnore(ALICE, BOB, false, config);
    expect(hs.ignored(A)).toEqual([]);
  });

  it('record write fails after an off; the person then ignores the same person; a retried off keeps it', async () => {
    const hs = fakeHomeserver([A]);
    vi.stubGlobal('fetch', hs.fetchMock);
    await setMatrixIgnore(ALICE, BOB, true, config);
    hs.failNth(isRecordPut(A), 2); // the write after the list's
    await expect(setMatrixIgnore(ALICE, BOB, false, config)).rejects.toMatchObject({ kind: 'refused' });
    expect(hs.ignored(A)).toEqual([]);

    hs.clientIgnores(A, B);
    await setMatrixIgnore(ALICE, BOB, false, config);
    expect(hs.ignored(A)).toEqual([B]);
    await reconcileMatrixIgnores(ALICE, [], config);
    expect(hs.ignored(A)).toEqual([B]);
  });

  it('control: record write fails after an off; a retried off leaves the list empty and the record clean', async () => {
    const hs = fakeHomeserver([A]);
    vi.stubGlobal('fetch', hs.fetchMock);
    await setMatrixIgnore(ALICE, BOB, true, config);
    hs.failNth(isRecordPut(A), 2);
    await expect(setMatrixIgnore(ALICE, BOB, false, config)).rejects.toThrow();
    await setMatrixIgnore(ALICE, BOB, false, config);
    expect(hs.ignored(A)).toEqual([]);
    expect(hs.get(A, RECORD)).toEqual({ users: [], pending: [], removing: [] });
  });

  it("an owned entry the person removed and re-added is theirs, not the package's", async () => {
    const hs = fakeHomeserver([A]);
    vi.stubGlobal('fetch', hs.fetchMock);
    await setMatrixIgnore(ALICE, BOB, true, config);
    hs.set(A, LIST, { ignored_users: {} }); // the person un-ignores...
    await reconcileMatrixIgnores(ALICE, [CAROL], config); // ...the package sees it gone
    hs.clientIgnores(A, B); // ...and ignores again, themselves
    await setMatrixIgnore(ALICE, BOB, false, config);
    expect(hs.ignored(A)).toEqual([B, C].sort());
  });
});

describe("another client's write during a change", () => {
  it('an ignore the person adds between the first read and the write is kept as theirs', async () => {
    const hs = fakeHomeserver([A]);
    vi.stubGlobal('fetch', hs.fetchMock);
    let reads = 0;
    hs.intercept(({ method, path }) => {
      if (method === 'GET' && path === `/user/${A}/account_data/${LIST}` && ++reads === 2) hs.clientIgnores(A, C);
    });
    await setMatrixIgnore(ALICE, BOB, true, config);
    expect(hs.ignored(A)).toEqual([B, C].sort());
    expect(hs.owned(A)).toEqual([B]);
  });

  it("a stale client write landing just after the package's write is merged, not lost", async () => {
    const hs = fakeHomeserver([A]);
    vi.stubGlobal('fetch', hs.fetchMock);
    let puts = 0;
    hs.intercept(({ method, path }) => {
      // Right after the package's list write, a client that never saw it writes its own list.
      if (method === 'GET' && path === `/user/${A}/account_data/${LIST}` && puts === 1) {
        puts += 1;
        hs.set(A, LIST, { ignored_users: { [D]: {} } });
      }
      if (isList(A)(method, path)) puts += 1;
    });
    await setMatrixIgnore(ALICE, BOB, true, config);
    expect(hs.ignored(A)).toEqual([B, D].sort());
    expect(hs.owned(A)).toEqual([B]);
  });

  it('control: without a concurrent write the list is written once', async () => {
    const hs = fakeHomeserver([A]);
    vi.stubGlobal('fetch', hs.fetchMock);
    await setMatrixIgnore(ALICE, BOB, true, config);
    expect(hs.writes.filter((w) => w.type === LIST)).toHaveLength(1);
  });
});

describe('order and concurrency', () => {
  it('changes for one person apply in call order', async () => {
    const hs = fakeHomeserver([A]);
    vi.stubGlobal('fetch', hs.fetchMock);
    const calls = [
      reconcileMatrixIgnores(ALICE, [BOB, CAROL], config),
      setMatrixIgnore(ALICE, BOB, false, config),
    ];
    await Promise.all(calls);
    expect(hs.ignored(A)).toEqual([C]);

    await Promise.all([setMatrixIgnore(ALICE, DAVE, true, config), reconcileMatrixIgnores(ALICE, [], config)]);
    expect(hs.ignored(A)).toEqual([]);
  });

  it('concurrent changes for one person never lose an entry', async () => {
    const hs = fakeHomeserver([A]);
    vi.stubGlobal('fetch', hs.fetchMock);
    hs.set(A, LIST, { ignored_users: { '@own:chat.example.org': {} } });
    await Promise.all([
      setMatrixIgnore(ALICE, BOB, true, config),
      setMatrixIgnore(ALICE, CAROL, true, config),
      setMatrixIgnore(ALICE, DAVE, true, config),
    ]);
    expect(hs.ignored(A)).toEqual(['@own:chat.example.org', B, C, D].sort());
    expect(hs.owned(A)).toEqual([B, C, D].sort());
  });
});

describe('reconcileMatrixIgnores', () => {
  it("makes the package's entries exactly the given list and keeps the person's own", async () => {
    const hs = fakeHomeserver([A]);
    vi.stubGlobal('fetch', hs.fetchMock);
    hs.set(A, LIST, { ignored_users: { [D]: {} } });
    await setMatrixIgnore(ALICE, BOB, true, config);

    expect(await reconcileMatrixIgnores(ALICE, [CAROL, DAVE], config)).toEqual({ mxid: A, status: 'updated' });
    expect(hs.ignored(A)).toEqual([C, D].sort());
    expect(hs.owned(A)).toEqual([C]);
    expect((await reconcileMatrixIgnores(ALICE, new Set([CAROL, DAVE]), config)).status).toBe('unchanged');
    await reconcileMatrixIgnores(ALICE, [], config);
    expect(hs.ignored(A)).toEqual([D]);
  });

  it('applies an ignore decided while the person had no account, once they have one', async () => {
    const hs = fakeHomeserver([]);
    vi.stubGlobal('fetch', hs.fetchMock);
    expect((await reconcileMatrixIgnores(BOB, [ALICE], config)).status).toBe('no-account');
    hs.accounts.add(B);
    expect(await reconcileMatrixIgnores(BOB, [ALICE], config)).toEqual({ mxid: B, status: 'updated' });
    expect(hs.ignored(B)).toEqual([A]);
  });

  it('an entry that is not a WebID is invalid, before any homeserver call', async () => {
    const hs = fakeHomeserver([A]);
    vi.stubGlobal('fetch', hs.fetchMock);
    for (const bad of [[''], ['urn:x'], [42], null]) {
      await expect(reconcileMatrixIgnores(ALICE, bad as never, config)).rejects.toMatchObject({
        name: 'MatrixIgnoreError',
        kind: 'invalid',
      });
    }
    expect(hs.fetchMock).not.toHaveBeenCalled();
  });
});

describe('ensureMatrixSession with ignoredWebIdsFor', () => {
  it('a newly provisioned person gets their ignores before the session is returned, with no profile probe', async () => {
    const hs = fakeHomeserver([]);
    vi.stubGlobal('fetch', hs.fetchMock);
    const ignoredWebIdsFor = vi.fn(async (webId: string) => (webId === BOB ? [ALICE] : []));

    const identity = await ensureMatrixSession(BOB, { ...config, ignoredWebIdsFor });

    expect(identity.mxid).toBe(B);
    expect(ignoredWebIdsFor).toHaveBeenCalledWith(BOB);
    expect(hs.ignored(B)).toEqual([A]);
    expect(hs.requests.some((r) => r.path.startsWith('/profile/') && r.method === 'GET')).toBe(false);
  });

  it('refuses the session and removes the new device when the ignores cannot be applied', async () => {
    const hs = fakeHomeserver([]);
    vi.stubGlobal('fetch', hs.fetchMock);
    const ignoredWebIdsFor = vi.fn(async () => {
      throw new Error('host store down');
    });
    await expect(ensureMatrixSession(BOB, { ...config, ignoredWebIdsFor })).rejects.toThrow(/ignore list could not be applied\.$/);
    expect(hs.requests).toContainEqual({ method: 'DELETE', path: '/devices/DEV' });
  });

  it('a bad WebID from the hook refuses the session with a typed invalid cause', async () => {
    const hs = fakeHomeserver([]);
    vi.stubGlobal('fetch', hs.fetchMock);
    const err = await ensureMatrixSession(BOB, { ...config, ignoredWebIdsFor: () => ['not a webid'] }).catch((e: unknown) => e);
    expect((err as Error).message).toMatch(/refused/);
    expect((err as Error).cause).toBeInstanceOf(MatrixIgnoreError);
    expect(((err as Error).cause as MatrixIgnoreError).kind).toBe('invalid');
    expect(hs.ignored(B)).toEqual([]);
  });

  it('says so when the device could not be removed', async () => {
    const hs = fakeHomeserver([]);
    vi.stubGlobal('fetch', hs.fetchMock);
    hs.failNth((method, path) => method === 'DELETE' && path === '/devices/DEV');
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    await expect(
      ensureMatrixSession(BOB, { ...config, ignoredWebIdsFor: () => { throw new Error('down'); } })
    ).rejects.toThrow(/device DEV could not be removed/);
    expect(warn).toHaveBeenCalled();
  });

  it('createMatrixSessionHandler passes a flat ignoredWebIdsFor to the bridge', async () => {
    const hs = fakeHomeserver([]);
    vi.stubGlobal('fetch', hs.fetchMock);
    const ignoredWebIdsFor = vi.fn(() => [ALICE]);
    const handler = createMatrixSessionHandler({
      resolveWebId: () => BOB,
      serverName: SERVER_NAME,
      registrationPath: config.registrationPath,
      ignoredWebIdsFor,
    });
    const res = { statusCode: 200, body: undefined as unknown, status(c: number) { this.statusCode = c; return this; }, json(b: unknown) { this.body = b; return this; } };
    await handler({ body: {} }, res);
    expect(res.statusCode).toBe(200);
    expect(ignoredWebIdsFor).toHaveBeenCalledWith(BOB);
    expect(hs.ignored(B)).toEqual([A]);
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
    expect(exported.MATRIX_ID_KEY_ENV).toBe('MATRIX_ID_KEY');
    expect(exported.DEFAULT_MATRIX_ACTOR_FIELD).toBe('cm.linked.actor');
    expect('setMatrixMutualIgnore' in exported).toBe(false);
  });

  it('MatrixRevocationError keeps its name, fields and instanceof', () => {
    const err = new MatrixRevocationError('refused', 'no', { status: 403, errcode: 'M_FORBIDDEN' });
    expect(err).toBeInstanceOf(MatrixRevocationError);
    expect(err).toBeInstanceOf(Error);
    expect(err).not.toBeInstanceOf(MatrixIgnoreError);
    expect([err.name, err.kind, err.status, err.errcode, err.message]).toEqual([
      'MatrixRevocationError', 'refused', 403, 'M_FORBIDDEN', 'no',
    ]);
  });
});
