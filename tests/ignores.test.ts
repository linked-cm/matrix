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
type Fault = '500' | 'throw' | 'applied-500' | 'applied-throw';

function fakeHomeserver(registered: string[], options: { delay?: boolean } = {}) {
  const accounts = new Set(registered);
  const accountData = new Map<string, Map<string, unknown>>();
  const writes: { mxid: string; type: string; content: any }[] = [];
  const requests: { method: string; path: string }[] = [];
  const interceptors: Interceptor[] = [];
  let fault: { at: number; kind: Fault } | undefined;
  const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status });

  const fetchMock = vi.fn(async (input: unknown, init?: RequestInit) => {
    if (options.delay !== false) await new Promise((resolve) => setTimeout(resolve, Math.random() * 4));
    const url = new URL(String(input));
    const method = init?.method ?? 'GET';
    const path = decodeURIComponent(url.pathname.replace('/_matrix/client/v3', ''));
    const body = init?.body === undefined ? undefined : JSON.parse(String(init.body));
    requests.push({ method, path });
    for (const intercept of [...interceptors]) {
      const answer = intercept({ method, path, user: url.searchParams.get('user_id'), body });
      if (answer) return answer;
    }
    const now = fault && fault.at === requests.length ? fault.kind : undefined;
    if (now === '500') return json(500, { errcode: 'M_UNKNOWN' });
    if (now === 'throw') throw new TypeError('fetch failed');
    const response = serve(url, method, path, body, init);
    if (now === 'applied-500') return json(500, { errcode: 'M_UNKNOWN' });
    if (now === 'applied-throw') throw new TypeError('fetch failed');
    return response;
  });

  function serve(url: URL, method: string, path: string, body: any, init?: RequestInit): Response {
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
  }

  const hs = {
    fetchMock,
    writes,
    requests,
    accounts,
    /** The `nth` request from now (1-based) fails as `kind`. */
    fault(nth: number, kind: Fault) {
      fault = { at: requests.length + nth, kind };
    },
    clearFault() {
      fault = undefined;
    },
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

    await setMatrixIgnore(ALICE, BOB, true, config); // the host's target changes; the list does not
    expect(hs.writes.filter((w) => w.type === LIST)).toEqual([]);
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
    ['a non-object record', (hs) => hs.set(A, RECORD, ['x'])],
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

describe('ownership: a claim stays until its removal is confirmed', () => {
  it('list write fails on on; a retry completes it and off then removes it', async () => {
    const hs = fakeHomeserver([A]);
    vi.stubGlobal('fetch', hs.fetchMock);
    hs.failNth(isList(A));
    await expect(setMatrixIgnore(ALICE, BOB, true, config)).rejects.toMatchObject({ kind: 'refused', status: 500 });
    expect(hs.owned(A)).toEqual([B]);
    expect(await setMatrixIgnore(ALICE, BOB, true, config)).toEqual({ mxid: A, status: 'updated' });
    expect(hs.ignored(A)).toEqual([B]);
    await setMatrixIgnore(ALICE, BOB, false, config);
    expect(hs.ignored(A)).toEqual([]);
  });

  it('the list write fails on off; the retry and reconcile([]) lift the block and say so', async () => {
    for (const lift of [() => setMatrixIgnore(ALICE, BOB, false, config), () => reconcileMatrixIgnores(ALICE, [], config)]) {
      const hs = fakeHomeserver([A]);
      vi.stubGlobal('fetch', hs.fetchMock);
      await setMatrixIgnore(ALICE, BOB, true, config);
      hs.failNth(isList(A));
      await expect(setMatrixIgnore(ALICE, BOB, false, config)).rejects.toThrow();
      expect(hs.ignored(A)).toEqual([B]);
      expect(await lift()).toEqual({ mxid: A, status: 'updated' });
      expect(hs.ignored(A)).toEqual([]);
      expect(hs.get(A, RECORD)).toEqual({ target: [], users: [], own: [] });
    }
  });

  it('the record write after an off fails; the retry confirms the removal', async () => {
    const hs = fakeHomeserver([A]);
    vi.stubGlobal('fetch', hs.fetchMock);
    await setMatrixIgnore(ALICE, BOB, true, config);
    hs.failNth(isRecordPut(A), 2); // the write after the list's
    await expect(setMatrixIgnore(ALICE, BOB, false, config)).rejects.toMatchObject({ kind: 'refused' });
    expect(hs.ignored(A)).toEqual([]);
    expect(await setMatrixIgnore(ALICE, BOB, false, config)).toEqual({ mxid: A, status: 'updated' });
    expect(hs.get(A, RECORD)).toEqual({ target: [], users: [], own: [] });
  });

  it('documented trade-off: the person ignoring the same counterpart while the package holds it loses it at unblock', async () => {
    const hs = fakeHomeserver([A]);
    vi.stubGlobal('fetch', hs.fetchMock);
    hs.failNth(isList(A));
    await expect(setMatrixIgnore(ALICE, BOB, true, config)).rejects.toThrow();
    hs.clientIgnores(A, B);
    await reconcileMatrixIgnores(ALICE, [], config);
    expect(hs.ignored(A)).toEqual([]);
  });

  it("control: an entry in the list before the package wanted it is the person's, through on and off", async () => {
    const hs = fakeHomeserver([A]);
    vi.stubGlobal('fetch', hs.fetchMock);
    hs.clientIgnores(A, B);
    await setMatrixIgnore(ALICE, BOB, true, config);
    expect(hs.owned(A)).toEqual([]);
    await reconcileMatrixIgnores(ALICE, [], config);
    expect(hs.ignored(A)).toEqual([B]);
    expect(hs.owned(A)).toEqual([]);
  });

  it("an owned entry the person removed and re-added is theirs, not the package's", async () => {
    const hs = fakeHomeserver([A]);
    vi.stubGlobal('fetch', hs.fetchMock);
    await setMatrixIgnore(ALICE, BOB, true, config);
    hs.set(A, LIST, { ignored_users: {} }); // the person un-ignores...
    await reconcileMatrixIgnores(ALICE, [CAROL], config); // ...the package confirms it gone
    hs.clientIgnores(A, B); // ...and ignores again, themselves
    await setMatrixIgnore(ALICE, BOB, false, config);
    expect(hs.ignored(A)).toEqual([B, C].sort());
  });
});

describe('a failed off is never undone by a later, unrelated call', () => {
  for (const [name, fail] of [
    ['the record write after the list', (hs: ReturnType<typeof fakeHomeserver>) => hs.failNth(isRecordPut(A), 2)],
    ['the list write', (hs: ReturnType<typeof fakeHomeserver>) => hs.failNth(isList(A))],
  ] as const) {
    it(`${name} fails on off(B); then on(C) leaves B unblocked`, async () => {
      const hs = fakeHomeserver([A]);
      vi.stubGlobal('fetch', hs.fetchMock);
      await setMatrixIgnore(ALICE, BOB, true, config);
      fail(hs);
      await expect(setMatrixIgnore(ALICE, BOB, false, config)).rejects.toThrow();
      await setMatrixIgnore(ALICE, CAROL, true, config);
      expect(hs.ignored(A)).toEqual([C]);
      expect(hs.get(A, RECORD)).toEqual({ target: [C], users: [C], own: [] });
    });
  }

  it('an unconfirmed removal seen settled by a later call no longer claims a hand-set ignore', async () => {
    const hs = fakeHomeserver([A]);
    vi.stubGlobal('fetch', hs.fetchMock);
    await setMatrixIgnore(ALICE, BOB, true, config);
    hs.failNth(isRecordPut(A), 2);
    await expect(setMatrixIgnore(ALICE, BOB, false, config)).rejects.toThrow();
    await setMatrixIgnore(ALICE, CAROL, true, config); // observes B gone and untargeted
    hs.clientIgnores(A, B);
    await reconcileMatrixIgnores(ALICE, [CAROL], config);
    expect(hs.ignored(A)).toEqual([B, C].sort());
  });
});

describe('seeded fuzz: sets, reconciles, faults, abandoned calls and own edits', () => {
  const OWNS = ['@own1:chat.example.org', '@own2:chat.example.org', '@own3:chat.example.org'];
  const faults: Fault[] = ['500', 'throw', 'applied-500', 'applied-throw'];

  function prng(seed: number) {
    return () => {
      seed = (seed + 0x6d2b79f5) | 0;
      let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }

  it('500 runs', async () => {
    const people = [BOB, CAROL, DAVE];
    const mxidOf = new Map([[BOB, B], [CAROL, C], [DAVE, D]]);
    for (let run = 0; run < 500; run++) {
      const rand = prng(run + 1);
      const pick = <T,>(items: readonly T[]) => items[Math.floor(rand() * items.length)]!;
      const subset = <T,>(items: readonly T[]) => items.filter(() => rand() < 0.5);
      const hs = fakeHomeserver([A], { delay: false });
      vi.stubGlobal('fetch', hs.fetchMock);
      const own = new Set(subset(OWNS));
      hs.set(A, LIST, { ignored_users: Object.fromEntries([...own].map((u) => [u, {}])) });
      let truth = new Set<string>();
      const log: string[] = [];

      // Counterparts with abandoned requests since their last successful one, and the states
      // those requests asked for: the package may have applied any of them, or none.
      const unsettled = new Map<string, Set<boolean>>();
      const label = () => `run ${run}: ${log.join('; ')}`;

      /** Runs `op` with faults; a host sometimes abandons a failed call. Returns whether it succeeded. */
      const attempt = async (op: () => Promise<unknown>, touches: readonly string[], asked: (who: string) => boolean) => {
        const listBefore = new Set(hs.ignored(A));
        const tryOnce = async (faulty: boolean) => {
          if (faulty) hs.fault(1 + Math.floor(rand() * 9), pick(faults));
          const ok = await op().then(() => true, () => false);
          hs.clearFault();
          return ok;
        };
        let ok = await tryOnce(rand() < 0.6);
        if (!ok && rand() < 0.35) {
          log.push('abandoned');
          for (const who of touches) unsettled.set(who, (unsettled.get(who) ?? new Set()).add(asked(who)));
          return;
        }
        if (!ok) ok = await tryOnce(rand() < 0.4);
        if (!ok) await op(); // a clean retry always succeeds
        for (const who of touches) unsettled.delete(who);
        // After a call that succeeded: every settled counterpart matches the host's request,
        // own entries are exactly the person's, and an unsettled counterpart changes only to a
        // state one of its abandoned requests asked for (an unrelated call never undoes one).
        const list = new Set(hs.ignored(A));
        for (const entry of OWNS) expect(list.has(entry), label()).toBe(own.has(entry));
        for (const who of people) {
          const mxid = mxidOf.get(who)!;
          const pending = unsettled.get(who);
          if (!pending) expect(list.has(mxid), `${label()} ${who}`).toBe(truth.has(who));
          else if (list.has(mxid) !== listBefore.has(mxid)) {
            expect(pending.has(list.has(mxid)), `${label()} ${who} moved against every request`).toBe(true);
          }
        }
        expect(list.size, label()).toBe(own.size + people.filter((w) => list.has(mxidOf.get(w)!)).length);
      };
      const settled = () => [...own, ...[...truth].map((w) => mxidOf.get(w)!)].sort();

      for (let step = 0; step < 6; step++) {
        const roll = rand();
        if (roll < 0.45) {
          const who = pick(people);
          const on = rand() < 0.6;
          on ? truth.add(who) : truth.delete(who);
          log.push(`set ${who.slice(8, 11)} ${on}`);
          await attempt(() => setMatrixIgnore(ALICE, who, on, config), [who], () => on);
        } else if (roll < 0.75) {
          truth = new Set(subset(people));
          log.push(`reconcile ${[...truth].map((w) => w.slice(8, 11))}`);
          const snapshot = [...truth];
          await attempt(() => reconcileMatrixIgnores(ALICE, snapshot, config), people, (who) => snapshot.includes(who));
        } else {
          const entry = pick(OWNS);
          own.has(entry) ? own.delete(entry) : own.add(entry);
          log.push(`client ${entry.slice(1, 5)} ${own.has(entry)}`);
          hs.set(A, LIST, {
            ignored_users: Object.fromEntries(
              [...hs.ignored(A).filter((u) => u !== entry), ...(own.has(entry) ? [entry] : [])].map((u) => [u, {}])
            ),
          });
        }
      }

      // The host's truth counts abandoned calls as requested.
      await reconcileMatrixIgnores(ALICE, [...truth], config);
      expect(hs.ignored(A), label()).toEqual(settled());
      expect(await reconcileMatrixIgnores(ALICE, [...truth], config), label()).toEqual({ mxid: A, status: 'unchanged' });
    }
  }, 60_000);
});

describe('every failure is repaired by the next call', () => {
  const OWN = '@own:chat.example.org';
  const faults: Fault[] = ['500', 'throw', 'applied-500', 'applied-throw'];
  const scenarios: { name: string; setup: () => Promise<unknown>; op: () => Promise<unknown>; target: () => string[]; targetWebIds: string[] }[] = [
    { name: 'add', setup: async () => {}, op: () => setMatrixIgnore(ALICE, BOB, true, config), target: () => [B], targetWebIds: [BOB] },
    { name: 'remove', setup: () => setMatrixIgnore(ALICE, BOB, true, config), op: () => setMatrixIgnore(ALICE, BOB, false, config), target: () => [], targetWebIds: [] },
    { name: 'reconcile-add', setup: async () => {}, op: () => reconcileMatrixIgnores(ALICE, [BOB, CAROL], config), target: () => [B, C], targetWebIds: [BOB, CAROL] },
    { name: 'reconcile-remove', setup: () => reconcileMatrixIgnores(ALICE, [BOB, CAROL], config), op: () => reconcileMatrixIgnores(ALICE, [CAROL], config), target: () => [C], targetWebIds: [CAROL] },
  ];

  async function arrange() {
    const hs = fakeHomeserver([A], { delay: false });
    vi.stubGlobal('fetch', hs.fetchMock);
    hs.set(A, LIST, { ignored_users: { [OWN]: { note: 'mine' } } });
    return hs;
  }

  for (const scenario of scenarios) {
    it(`${scenario.name}: every step x every failure ends at own + target, with nothing stuck`, async () => {
      const clean = await arrange();
      await scenario.setup();
      const start = clean.requests.length;
      await scenario.op();
      const steps = clean.requests.length - start;
      expect(steps).toBeGreaterThan(2);

      for (let step = 1; step <= steps; step++) {
        for (const kind of faults) {
          const label = `${scenario.name} step ${step} (${clean.requests[start + step - 1]!.method} ${clean.requests[start + step - 1]!.path}) ${kind}`;
          const hs = await arrange();
          await scenario.setup();
          hs.fault(step, kind);
          await scenario.op().catch(() => undefined);
          await scenario.op(); // the retry never throws
          const expected = [OWN, ...scenario.target()].sort();
          expect(hs.ignored(A), label).toEqual(expected);
          expect(hs.get(A)?.ignored_users?.[OWN], label).toEqual({ note: 'mine' });
          expect(hs.get(A, RECORD), label).toEqual({ target: scenario.target().sort(), users: scenario.target().sort(), own: [OWN] });
          expect(await reconcileMatrixIgnores(ALICE, scenario.targetWebIds, config), label).toEqual({ mxid: A, status: 'unchanged' });
          expect(hs.ignored(A), label).toEqual(expected);
        }
      }
    });
  }
});

describe('an unreadable record is rebuilt, not refused', () => {
  const OWN = '@own:chat.example.org';
  it('users unreadable, own readable: entries not known as own are the package\'s', async () => {
    const hs = fakeHomeserver([A]);
    vi.stubGlobal('fetch', hs.fetchMock);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    hs.set(A, LIST, { ignored_users: { [OWN]: {}, [B]: {} } });
    hs.set(A, RECORD, { users: B, own: [OWN] });
    expect((await reconcileMatrixIgnores(ALICE, [], config)).status).toBe('updated');
    expect(hs.ignored(A)).toEqual([OWN]);
    expect(hs.get(A, RECORD)).toEqual({ target: [], users: [], own: [OWN] });
    expect(warn).toHaveBeenCalled();
  });

  it('nothing readable: the targeted entries become the package\'s, everything else is kept', async () => {
    const hs = fakeHomeserver([A]);
    vi.stubGlobal('fetch', hs.fetchMock);
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    hs.set(A, LIST, { ignored_users: { [OWN]: {}, [B]: {}, [C]: {} } });
    hs.set(A, RECORD, { users: [7] });
    await reconcileMatrixIgnores(ALICE, [BOB], config);
    expect(hs.ignored(A)).toEqual([OWN, B, C].sort());
    expect(hs.owned(A)).toEqual([B]);
    await reconcileMatrixIgnores(ALICE, [], config);
    expect(hs.ignored(A)).toEqual([OWN, C].sort());
  });

  it('a session still starts', async () => {
    const hs = fakeHomeserver([]);
    vi.stubGlobal('fetch', hs.fetchMock);
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    hs.set(B, RECORD, { users: 'broken' });
    const identity = await ensureMatrixSession(BOB, { ...config, ignoredWebIdsFor: () => [ALICE] });
    expect(identity.mxid).toBe(B);
    expect(hs.ignored(B)).toEqual([A]);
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

  it('a stale client write that brings back a removed entry is merged, and the removal still lands', async () => {
    const hs = fakeHomeserver([A]);
    vi.stubGlobal('fetch', hs.fetchMock);
    await setMatrixIgnore(ALICE, BOB, true, config);
    let puts = 0;
    hs.intercept(({ method, path }) => {
      if (method === 'GET' && path === `/user/${A}/account_data/${LIST}` && puts === 1) {
        puts += 1;
        hs.set(A, LIST, { ignored_users: { [B]: {}, [D]: {} } }); // a client that never saw the removal
      }
      if (isList(A)(method, path)) puts += 1;
    });
    expect(await setMatrixIgnore(ALICE, BOB, false, config)).toEqual({ mxid: A, status: 'updated' });
    expect(hs.ignored(A)).toEqual([D]);
    expect(hs.get(A, RECORD)).toEqual({ target: [], users: [], own: [D] });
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

  it('the hook is read inside the person\'s queue, so an unblock landing meanwhile is not undone', async () => {
    const hs = fakeHomeserver([A]);
    vi.stubGlobal('fetch', hs.fetchMock);
    await reconcileMatrixIgnores(ALICE, [BOB], config);
    let truth = [BOB];
    let lift: Promise<unknown> | undefined;
    const ignoredWebIdsFor = () => {
      const snapshot = [...truth];
      truth = [];
      lift = reconcileMatrixIgnores(ALICE, truth, config); // the unblock, right after the read
      return new Promise<string[]>((resolve) => setTimeout(() => resolve(snapshot), 20));
    };
    await ensureMatrixSession(ALICE, { ...config, ignoredWebIdsFor });
    await lift;
    expect(hs.ignored(A)).toEqual([]);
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
