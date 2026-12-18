import { vi } from 'vitest';

/**
 * In-memory homeserver shared by the backend tests: appservice auth, accounts,
 * per-user account data behind the `user_id` assertion, request log, faults
 * and interceptors. Every response waits a random few milliseconds so
 * concurrent calls really interleave. Extensions (`relayFakeHomeserver.ts`)
 * add routes through `route`.
 */
export const SERVER = 'chat.example.org';
export const AS_TOKEN = 'as-token';
export const LIST = 'm.ignored_user_list';
export const RECORD = 'cm.linked.managed_ignores';

export type Fault = '500' | 'throw' | 'applied-500' | 'applied-throw';
export interface FakeRequest {
  method: string;
  path: string;
  user: string | null;
  body: any;
  signal?: AbortSignal | null;
}
type Answer = Response | Promise<Response> | void;

export const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status });

export function baseHomeserver(
  options: {
    registered?: Iterable<string>;
    delay?: boolean;
    /** Register refuses an existing account (`M_USER_IN_USE`) and honours `inhibit_login`. */
    strictRegister?: boolean;
    /** Routes of an extension, tried after the base ones; `undefined` falls through to the default. */
    route?: (req: FakeRequest, actor: string) => Response | undefined;
    /** The answer for an unknown route: `200 {}` by default. */
    unknown?: () => Response;
  } = {},
) {
  const accounts = new Set(options.registered ?? []);
  const accountData = new Map<string, Map<string, unknown>>();
  const devices = new Map<string, string[]>();
  const writes: { mxid: string; type: string; content: any }[] = [];
  const requests: FakeRequest[] = [];
  const interceptors: ((req: FakeRequest) => Answer)[] = [];
  let fault: { at: number; kind: Fault } | undefined;

  const fetchMock = vi.fn(async (input: unknown, init?: RequestInit) => {
    if (options.delay !== false) await new Promise((resolve) => setTimeout(resolve, Math.random() * 3));
    const url = new URL(String(input));
    const method = init?.method ?? 'GET';
    const path = decodeURIComponent(url.pathname.replace('/_matrix/client/v3', ''));
    const body = init?.body === undefined ? undefined : JSON.parse(String(init.body));
    const req = { method, path, user: url.searchParams.get('user_id'), body, signal: init?.signal };
    requests.push(req);
    for (const intercept of [...interceptors]) {
      const answer = intercept(req);
      if (answer) return answer;
    }
    const now = fault && fault.at === requests.length ? fault.kind : undefined;
    if (now === '500') return json(500, { errcode: 'M_UNKNOWN' });
    if (now === 'throw') throw new TypeError('fetch failed');
    const response = serve(req, init);
    if (now === 'applied-500') return json(500, { errcode: 'M_UNKNOWN' });
    if (now === 'applied-throw') throw new TypeError('fetch failed');
    return response;
  });

  function serve(req: FakeRequest, init?: RequestInit): Response {
    const { method, path, user, body } = req;
    const token = (init?.headers as Record<string, string>)?.Authorization;
    // A login the homeserver issued (despite inhibit_login) can end itself.
    if (method === 'POST' && path === '/logout') return json(token ? 200 : 401, {});
    if (token !== `Bearer ${AS_TOKEN}`) return json(401, { errcode: 'M_UNKNOWN_TOKEN' });
    const actor = user ?? '';
    let m: RegExpMatchArray | null;
    if ((m = path.match(/^\/profile\/([^/]+)$/)) && method === 'GET') {
      return accounts.has(m[1]!) ? json(200, {}) : json(404, { errcode: 'M_NOT_FOUND' });
    }
    if ((m = path.match(/^\/user\/([^/]+)\/account_data\/([^/]+)$/))) {
      const [, mxid, type] = m as unknown as [string, string, string];
      if (user !== mxid) return json(403, { errcode: 'M_FORBIDDEN' });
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
    if (method === 'POST' && path === '/register') {
      const mxid = `@${body.username}:${SERVER}`;
      if (options.strictRegister) {
        if (accounts.has(mxid)) return json(400, { errcode: 'M_USER_IN_USE' });
        accounts.add(mxid);
        if (body.inhibit_login === true) return json(200, { user_id: mxid });
      } else {
        accounts.add(mxid);
      }
      devices.set(mxid, ['DEV']);
      return json(200, { user_id: mxid, access_token: `token-${body.username}`, device_id: 'DEV' });
    }
    if (method === 'GET' && path === '/devices') {
      return json(200, { devices: (devices.get(actor) ?? []).map((device_id) => ({ device_id })) });
    }
    if (method === 'POST' && path === '/logout/all' && user) {
      devices.delete(actor);
      return json(200, {});
    }
    return options.route?.(req, actor) ?? options.unknown?.() ?? json(200, {});
  }

  const hs = {
    fetchMock,
    requests,
    writes,
    accounts,
    devices,
    json,
    /** The `nth` request from now (1-based) fails as `kind`. */
    fault(nth: number, kind: Fault) {
      fault = { at: requests.length + nth, kind };
    },
    clearFault() {
      fault = undefined;
    },
    intercept(fn: (req: FakeRequest) => Answer) {
      interceptors.push(fn);
    },
    /** Answer the `nth` (1-based) request matching `match` with `status`, once. */
    failNth(match: (method: string, path: string) => boolean, nth = 1, status = 500) {
      let seen = 0;
      hs.intercept(({ method, path }) => {
        if (!match(method, path)) return;
        seen += 1;
        if (seen === nth) return json(status, { errcode: 'M_UNKNOWN', error: 'boom' });
      });
    },
    /** Requests matching `match` never answer until their signal aborts. */
    hang(match: (req: FakeRequest) => boolean) {
      interceptors.unshift((req) => {
        if (!match(req)) return;
        return new Promise<Response>((_, reject) => {
          req.signal?.addEventListener('abort', () => reject(req.signal!.reason ?? new Error('aborted')));
        });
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
