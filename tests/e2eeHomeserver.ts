/**
 * An in-memory homeserver, just enough of the client-server API for real
 * matrix-js-sdk clients with Rust crypto to share an encrypted room: sync with
 * rooms, to-device messages and device lists, device and one-time keys, key
 * claims, to-device sends and room sends. Tests drive membership the way an
 * app's server does (create, join, leave) and sign people in on new devices.
 *
 * `deviceLists` picks how `device_lists.changed` is filled when two people
 * come to share a room again:
 * - `spec`: each is told about the other (client-server spec, "now share an
 *   encrypted room").
 * - `last-joiner`: only the person who joins is told about the members
 *   already there; they are not told about the joiner. This is what
 *   Continuwuity 26.7.1 to 26.11.1 does.
 */
export type DeviceListMode = 'spec' | 'last-joiner';

interface Device {
  userId: string;
  deviceId: string;
  token: string;
  keys?: Record<string, unknown>;
  oneTimeKeys: Map<string, unknown>;
  fallbackKeys: Map<string, unknown>;
  toDevice: Array<{ type: string; sender: string; content: unknown }>;
  changed: Set<string>;
  left: Set<string>;
  since: number;
}

interface RoomEvent {
  event_id: string;
  room_id: string;
  type: string;
  sender: string;
  origin_server_ts: number;
  content: Record<string, unknown>;
  state_key?: string;
  unsigned: Record<string, unknown>;
  pos: number;
}

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
const notFound = () => json(404, { errcode: 'M_NOT_FOUND', error: 'not found' });

export function e2eeHomeserver(options: { serverName?: string; deviceLists?: DeviceListMode } = {}) {
  const serverName = options.serverName ?? 'chat.example.org';
  let mode: DeviceListMode = options.deviceLists ?? 'spec';
  let queryDelayMs = 0;
  /** A hostile homeserver: every `/keys/query` answer adds a made-up device for this user. */
  let forgeFor: string | undefined;
  let failQuery: ((fromSdk: boolean) => boolean) | undefined;
  /** The SDK's `/keys/query` answers send their headers at once and their body this much later. */
  let sdkQueryBodyDelayMs = 0;
  /** While set, the SDK's `/keys/query` answers send their headers and never their body. */
  let hangSdkQueryBodies = false;
  let hung: ReadableStreamDefaultController<Uint8Array>[] = [];
  /** Servers that can't be reached over federation: `/keys/query` lists them under `failures`. */
  let unreachable = new Set<string>();
  const serverOf = (userId: string) => userId.slice(userId.indexOf(':') + 1);
  const devices = new Map<string, Device>(); // by token
  const rooms = new Map<string, RoomEvent[]>();
  let pos = 0;
  let counter = 0;
  let waiters: Array<() => void> = [];
  const requests: Array<{ method: string; path: string; user: string; device: string; body?: any; at: number; fromSdk: boolean }> = [];

  const wake = () => {
    const now = waiters;
    waiters = [];
    for (const resolve of now) resolve();
  };
  const devicesOf = (userId: string) => [...devices.values()].filter((d) => d.userId === userId);

  function stateAt(roomId: string, at: number): Map<string, RoomEvent> {
    const state = new Map<string, RoomEvent>();
    for (const event of rooms.get(roomId) ?? []) {
      if (event.pos > at) break;
      if (event.state_key !== undefined) state.set(`${event.type}\u0000${event.state_key}`, event);
    }
    return state;
  }
  const membershipAt = (roomId: string, userId: string, at: number) =>
    (stateAt(roomId, at).get(`m.room.member\u0000${userId}`)?.content.membership as string | undefined) ?? 'leave';
  const joinedAt = (roomId: string, at: number) =>
    [...stateAt(roomId, at).values()]
      .filter((e) => e.type === 'm.room.member' && e.content.membership === 'join')
      .map((e) => e.state_key!);
  /** Users sharing a joined room with `userId` at `at`, `except` one room. */
  function sharing(userId: string, at: number, except?: string): Set<string> {
    const out = new Set<string>();
    for (const roomId of rooms.keys()) {
      if (roomId === except) continue;
      const joined = joinedAt(roomId, at);
      if (!joined.includes(userId)) continue;
      for (const other of joined) if (other !== userId) out.add(other);
    }
    return out;
  }
  const tell = (observer: string, subject: string, kind: 'changed' | 'left') => {
    for (const device of devicesOf(observer)) {
      device[kind].add(subject);
      (kind === 'changed' ? device.left : device.changed).delete(subject);
    }
  };

  function append(roomId: string, event: Omit<RoomEvent, 'event_id' | 'room_id' | 'origin_server_ts' | 'unsigned' | 'pos'>): RoomEvent {
    const before = pos;
    const full: RoomEvent = {
      ...event,
      event_id: `$e${++counter}:${serverName}`,
      room_id: roomId,
      origin_server_ts: Date.now(),
      unsigned: {},
      pos: ++pos,
    };
    rooms.get(roomId)!.push(full);
    if (full.type === 'm.room.member') {
      const subject = full.state_key!;
      const was = membershipAt(roomId, subject, before);
      const now = full.content.membership;
      if (now === 'join' && was !== 'join') {
        const shared = sharing(subject, before, roomId);
        for (const other of joinedAt(roomId, full.pos)) {
          if (other === subject || shared.has(other)) continue;
          tell(subject, other, 'changed'); // the joiner hears about the members
          if (mode === 'spec') tell(other, subject, 'changed'); // and, per spec, they about the joiner
        }
      }
      if (now !== 'join' && was === 'join') {
        const still = sharing(subject, full.pos);
        for (const other of joinedAt(roomId, before)) {
          if (other === subject || still.has(other)) continue;
          tell(subject, other, 'left');
          tell(other, subject, 'left');
        }
      }
    }
    wake();
    return full;
  }

  // ── what tests call, as the app's server would ──

  function register(localpart: string, server = serverName): string {
    return `@${localpart}:${server}`;
  }

  /** A new sign-in: a new device and access token for `userId`. */
  function login(userId: string): { mxid: string; deviceId: string; accessToken: string } {
    const n = ++counter;
    const device: Device = {
      userId,
      deviceId: `DEV${n}`,
      token: `tok-${n}`,
      oneTimeKeys: new Map(),
      fallbackKeys: new Map(),
      toDevice: [],
      changed: new Set(),
      left: new Set(),
      since: 0,
    };
    devices.set(device.token, device);
    return { mxid: userId, deviceId: device.deviceId, accessToken: device.token };
  }

  function createRoom(
    creator: string,
    extraState: Array<{ type: string; state_key?: string; content: Record<string, unknown> }> = [],
    encrypted = true
  ): string {
    const roomId = `!r${++counter}:${serverName}`;
    rooms.set(roomId, []);
    append(roomId, { type: 'm.room.create', sender: creator, state_key: '', content: { creator, room_version: '10' } });
    append(roomId, { type: 'm.room.member', sender: creator, state_key: creator, content: { membership: 'join' } });
    append(roomId, {
      type: 'm.room.power_levels',
      sender: creator,
      state_key: '',
      content: { users: { [creator]: 100 }, users_default: 50, events_default: 0, state_default: 50 },
    });
    append(roomId, { type: 'm.room.join_rules', sender: creator, state_key: '', content: { join_rule: 'public' } });
    append(roomId, { type: 'm.room.history_visibility', sender: creator, state_key: '', content: { history_visibility: 'shared' } });
    if (encrypted) append(roomId, { type: 'm.room.encryption', sender: creator, state_key: '', content: { algorithm: 'm.megolm.v1.aes-sha2' } });
    for (const state of extraState) append(roomId, { ...state, sender: creator, state_key: state.state_key ?? '' });
    return roomId;
  }
  const randomKey = (bytes: number) => Buffer.from(globalThis.crypto.getRandomValues(new Uint8Array(bytes))).toString('base64').replace(/=+$/, '');
  /**
   * A device for `userId` whose keys carry a garbage self-signature, as one
   * `/keys/upload` can make on Continuwuity (which accepts and lists it).
   */
  function addBadDevice(userId: string, deviceId = 'BAD'): void {
    const device: Device = {
      userId,
      deviceId,
      token: `bad-${++counter}`,
      keys: {
        user_id: userId,
        device_id: deviceId,
        algorithms: ['m.olm.v1.curve25519-aes-sha2', 'm.megolm.v1.aes-sha2'],
        keys: { [`curve25519:${deviceId}`]: randomKey(32), [`ed25519:${deviceId}`]: randomKey(32) },
        signatures: { [userId]: { [`ed25519:${deviceId}`]: randomKey(64) } },
      },
      oneTimeKeys: new Map([[`signed_curve25519:AAAA${counter}`, { key: randomKey(32), signatures: { [userId]: { [`ed25519:${deviceId}`]: randomKey(64) } } }]]),
      fallbackKeys: new Map(),
      toDevice: [],
      changed: new Set(),
      left: new Set(),
      since: 0,
    };
    devices.set(device.token, device);
    tell(userId, userId, 'changed');
    for (const other of sharing(userId, pos)) tell(other, userId, 'changed');
    wake();
  }
  /** Any state event, as an admin or the app's server would set it. */
  const setState = (roomId: string, sender: string, type: string, content: Record<string, unknown>, stateKey = '') =>
    append(roomId, { type, sender, state_key: stateKey, content });
  const join = (roomId: string, userId: string) =>
    append(roomId, { type: 'm.room.member', sender: userId, state_key: userId, content: { membership: 'join' } });
  const invite = (roomId: string, by: string, userId: string) =>
    append(roomId, { type: 'm.room.member', sender: by, state_key: userId, content: { membership: 'invite' } });
  const leave = (roomId: string, userId: string) =>
    append(roomId, { type: 'm.room.member', sender: userId, state_key: userId, content: { membership: 'leave' } });

  // ── the client-server API ──

  function roomSection(device: Device, roomId: string, since: number) {
    const events = rooms.get(roomId)!;
    const now = membershipAt(roomId, device.userId, pos);
    const then = since === 0 ? 'leave' : membershipAt(roomId, device.userId, since);
    const strip = ({ pos: _pos, ...event }: RoomEvent) => event;
    if (now === 'join' || now === 'invite') {
      if (now === 'invite') {
        if (then === 'invite') return undefined;
        const state = [...stateAt(roomId, pos).values()].map(({ type, state_key, content, sender }) => ({ type, state_key, content, sender }));
        return { kind: 'invite' as const, body: { invite_state: { events: state } } };
      }
      let timeline: RoomEvent[];
      let state: RoomEvent[] = [];
      if (then === 'join') {
        timeline = events.filter((e) => e.pos > since);
        if (timeline.length === 0) return undefined;
      } else {
        // Newly joined (or back): state up to the join, timeline from it.
        const joinEvent = [...events].reverse().find((e) => e.type === 'm.room.member' && e.state_key === device.userId && e.content.membership === 'join')!;
        state = [...stateAt(roomId, joinEvent.pos - 1).values()];
        timeline = events.filter((e) => e.pos >= joinEvent.pos);
      }
      return {
        kind: 'join' as const,
        body: {
          state: { events: state.map(strip) },
          timeline: { events: timeline.map(strip), limited: then !== 'join', prev_batch: `p${since}` },
          ephemeral: { events: [] },
          account_data: { events: [] },
          unread_notifications: {},
          summary: {},
        },
      };
    }
    if (then === 'join' || then === 'invite') {
      const timeline = events.filter((e) => e.pos > since);
      return { kind: 'leave' as const, body: { state: { events: [] }, timeline: { events: timeline.map(strip), limited: false } } };
    }
    return undefined;
  }

  function syncBody(device: Device, since: number) {
    const join: Record<string, unknown> = {};
    const invite: Record<string, unknown> = {};
    const leave: Record<string, unknown> = {};
    for (const roomId of rooms.keys()) {
      const section = roomSection(device, roomId, since);
      if (!section) continue;
      ({ join, invite, leave })[section.kind][roomId] = section.body;
    }
    const busy =
      Object.keys(join).length + Object.keys(invite).length + Object.keys(leave).length > 0 ||
      device.toDevice.length > 0 ||
      (since > 0 && (device.changed.size > 0 || device.left.size > 0));
    return { busy, join, invite, leave };
  }

  async function sync(device: Device, url: URL, signal?: AbortSignal | null): Promise<Response> {
    const since = Number(url.searchParams.get('since') ?? 0) || 0;
    const timeout = Math.min(Number(url.searchParams.get('timeout') ?? 0) || 0, 30_000);
    let body = syncBody(device, since);
    if (!body.busy && timeout > 0) {
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(done, timeout);
        function done() {
          clearTimeout(timer);
          signal?.removeEventListener('abort', aborted);
          resolve();
        }
        function aborted() {
          clearTimeout(timer);
          waiters = waiters.filter((w) => w !== done);
          reject(new DOMException('aborted', 'AbortError'));
        }
        if (signal?.aborted) return aborted();
        signal?.addEventListener('abort', aborted);
        waiters.push(done);
      });
      body = syncBody(device, since);
    }
    const toDevice = device.toDevice.splice(0);
    const changed = since > 0 ? [...device.changed] : [];
    const left = since > 0 ? [...device.left] : [];
    if (since > 0) {
      device.changed.clear();
      device.left.clear();
    }
    device.since = pos;
    return json(200, {
      next_batch: String(pos),
      rooms: { join: body.join, invite: body.invite, leave: body.leave },
      to_device: { events: toDevice },
      device_lists: { changed, left },
      device_one_time_keys_count: { signed_curve25519: device.oneTimeKeys.size },
      device_unused_fallback_key_types: device.fallbackKeys.size ? ['signed_curve25519'] : [],
      account_data: { events: [] },
      presence: { events: [] },
    });
  }

  async function handle(method: string, url: URL, device: Device, body: any, signal: AbortSignal | null | undefined, fromSdk: boolean): Promise<Response> {
    const path = url.pathname.replace(/^\/_matrix\/client\/(v1|v3|r0|unstable)\//, '/');
    requests.push({ method, path, user: device.userId, device: device.deviceId, body, at: performance.now(), fromSdk });
    let m: RegExpMatchArray | null;
    if (path === '/sync') return sync(device, url, signal);
    if (path === '/account/whoami') return json(200, { user_id: device.userId, device_id: device.deviceId });
    if (path === '/pushrules/' || path === '/pushrules') return json(200, { global: {} });
    if (path === '/capabilities') return json(200, { capabilities: {} });
    if ((m = path.match(/^\/user\/[^/]+\/filter$/))) return json(200, { filter_id: '1' });
    if (path.match(/^\/user\/[^/]+\/filter\/[^/]+$/)) return json(200, {});
    if (path === '/keys/upload') {
      if (body?.device_keys) {
        const first = !device.keys;
        device.keys = body.device_keys;
        if (first) {
          tell(device.userId, device.userId, 'changed');
          for (const other of sharing(device.userId, pos)) tell(other, device.userId, 'changed');
          wake();
        }
      }
      for (const [id, key] of Object.entries(body?.one_time_keys ?? {})) device.oneTimeKeys.set(id, key);
      for (const [id, key] of Object.entries(body?.fallback_keys ?? {})) device.fallbackKeys.set(id, key);
      return json(200, { one_time_key_counts: { signed_curve25519: device.oneTimeKeys.size } });
    }
    if (path === '/keys/query') {
      if (queryDelayMs) await new Promise((resolve) => setTimeout(resolve, queryDelayMs));
      if (failQuery?.(fromSdk)) return json(500, { errcode: 'M_UNKNOWN', error: 'failed' });
      const deviceKeys: Record<string, Record<string, unknown>> = {};
      const failures: Record<string, unknown> = {};
      for (const userId of Object.keys(body?.device_keys ?? {})) {
        if (unreachable.has(serverOf(userId))) {
          failures[serverOf(userId)] = { errcode: 'M_UNREACHABLE' };
          continue;
        }
        deviceKeys[userId] = {};
        for (const d of devicesOf(userId)) if (d.keys) deviceKeys[userId][d.deviceId] = d.keys;
        const real = Object.values(deviceKeys[userId])[0] as any;
        if (userId === forgeFor && real) {
          // A real device's keys under another id: its self-signature no longer matches.
          const forged = JSON.parse(JSON.stringify(real));
          forged.device_id = 'FORGED';
          forged.keys = Object.fromEntries(Object.entries(forged.keys).map(([k, v]) => [k.replace(/:.*/, ':FORGED'), v]));
          deviceKeys[userId].FORGED = forged;
        }
      }
      return json(200, { device_keys: deviceKeys, failures, master_keys: {}, self_signing_keys: {}, user_signing_keys: {} });
    }
    if (path === '/keys/claim') {
      const out: Record<string, Record<string, Record<string, unknown>>> = {};
      for (const [userId, wanted] of Object.entries(body?.one_time_keys ?? {}) as Array<[string, Record<string, string>]>) {
        for (const deviceId of Object.keys(wanted)) {
          const target = devicesOf(userId).find((d) => d.deviceId === deviceId);
          if (!target) continue;
          const [id, key] = target.oneTimeKeys.entries().next().value ?? target.fallbackKeys.entries().next().value ?? [];
          if (!id) continue;
          target.oneTimeKeys.delete(id);
          ((out[userId] ??= {})[deviceId] ??= {})[id] = key;
        }
      }
      return json(200, { one_time_keys: out, failures: {} });
    }
    if ((m = path.match(/^\/sendToDevice\/([^/]+)\/[^/]+$/))) {
      const type = decodeURIComponent(m[1]!);
      for (const [userId, byDevice] of Object.entries(body?.messages ?? {}) as Array<[string, Record<string, unknown>]>) {
        for (const [deviceId, content] of Object.entries(byDevice)) {
          for (const target of devicesOf(userId)) {
            if (deviceId === '*' || deviceId === target.deviceId) target.toDevice.push({ type, sender: device.userId, content });
          }
        }
      }
      wake();
      return json(200, {});
    }
    if ((m = path.match(/^\/rooms\/([^/]+)\/send\/([^/]+)\/[^/]+$/))) {
      const roomId = decodeURIComponent(m[1]!);
      if (!rooms.has(roomId) || membershipAt(roomId, device.userId, pos) !== 'join') return json(403, { errcode: 'M_FORBIDDEN' });
      const event = append(roomId, { type: decodeURIComponent(m[2]!), sender: device.userId, content: body ?? {} });
      return json(200, { event_id: event.event_id });
    }
    if ((m = path.match(/^\/rooms\/([^/]+)\/members$/))) {
      const roomId = decodeURIComponent(m[1]!);
      const chunk = [...stateAt(roomId, pos).values()].filter((e) => e.type === 'm.room.member').map(({ pos: _p, ...e }) => e);
      return json(200, { chunk });
    }
    if (path.match(/^\/rooms\/[^/]+\/messages$/)) return json(200, { chunk: [], start: 's', end: 's' });
    if (path === '/room_keys/version' || path.startsWith('/user/') || path.startsWith('/profile/')) return notFound();
    if (path.match(/^\/rooms\/[^/]+\/(typing|receipt|read_markers)/) || path.startsWith('/presence/')) return json(200, {});
    return json(404, { errcode: 'M_UNRECOGNIZED', error: `unknown ${method} ${path}` });
  }

  /** A `fetch` for the SDK clients: routes by access token. */
  async function fetchFn(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
    const url = new URL(input instanceof Request ? input.url : String(input));
    const method = (init?.method ?? 'GET').toUpperCase();
    if (url.pathname === '/_matrix/client/versions') {
      return json(200, { versions: ['v1.1', 'v1.5', 'v1.11', 'v1.12'], unstable_features: {} });
    }
    const headers = new Headers(init?.headers);
    const auth = headers.get('Authorization') ?? '';
    const device = devices.get(auth.replace(/^Bearer /, ''));
    if (!device) return json(401, { errcode: 'M_UNKNOWN_TOKEN', error: 'unknown token' });
    const raw = init?.body;
    const body = typeof raw === 'string' && raw ? JSON.parse(raw) : undefined;
    await new Promise((resolve) => setTimeout(resolve, 1));
    // matrix-js-sdk always sends `Accept: application/json`; the transport's own device query doesn't.
    const fromSdk = headers.get('Accept') === 'application/json';
    const answer = await handle(method, url, device, body, init?.signal, fromSdk);
    if (fromSdk && hangSdkQueryBodies && url.pathname.endsWith('/keys/query')) {
      return new Response(
        new ReadableStream<Uint8Array>({
          start(controller) {
            hung.push(controller);
          },
        }),
        { status: answer.status, headers: answer.headers }
      );
    }
    if (fromSdk && sdkQueryBodyDelayMs && url.pathname.endsWith('/keys/query')) {
      const text = await answer.text();
      const delay = sdkQueryBodyDelayMs;
      return new Response(
        new ReadableStream({
          start(controller) {
            setTimeout(() => {
              controller.enqueue(new TextEncoder().encode(text));
              controller.close();
            }, delay);
          },
        }),
        { status: answer.status, headers: answer.headers }
      );
    }
    return answer;
  }

  return {
    serverName,
    fetch: fetchFn,
    register,
    login,
    createRoom,
    join,
    invite,
    leave,
    addBadDevice,
    setState,
    requests,
    /** Send the body of the SDK's `/keys/query` answers `ms` after their headers. */
    setSdkQueryBodyDelay: (ms: number) => {
      sdkQueryBodyDelayMs = ms;
    },
    /** Send the headers of the SDK's `/keys/query` answers and never their body, until `dropHungBodies`. */
    hangSdkQueryBodies: () => {
      hangSdkQueryBodies = true;
    },
    /** Drop the connections of the hung answers (their bodies error), and stop hanging new ones. */
    dropHungBodies: () => {
      hangSdkQueryBodies = false;
      for (const controller of hung) controller.error(new TypeError('connection reset'));
      hung = [];
    },
    hungBodies: () => hung.length,
    /** Make these servers unreachable: `/keys/query` lists them under `failures`. */
    setUnreachable: (servers: string[]) => {
      unreachable = new Set(servers);
    },
    /** Answer `/keys/query` with a 500 when `fails(fromSdk)` says so. */
    failKeyQueries: (fails: ((fromSdk: boolean) => boolean) | undefined) => {
      failQuery = fails;
    },
    /** Make every `/keys/query` answer also list a made-up device for `userId` (a hostile homeserver). */
    forgeDevicesFor: (userId: string | undefined) => {
      forgeFor = userId;
    },
    setDeviceLists: (next: DeviceListMode) => {
      mode = next;
    },
    /** Answer `/keys/query` only after `ms`, as a slow network or server would. */
    setQueryDelay: (ms: number) => {
      queryDelayMs = ms;
    },
    /** The stream position now. */
    position: () => pos,
    /** The stream position of the last sync answer sent to the device signed in with `accessToken`. */
    deliveredTo: (accessToken: string) => devices.get(accessToken)?.since ?? 0,
    /** True once the device signed in with `accessToken` has uploaded its device keys and one-time keys. */
    keysUploaded: (accessToken: string) => {
      const device = devices.get(accessToken);
      return !!device?.keys && device.oneTimeKeys.size > 0;
    },
    /** Wake every waiting sync (and so every client), without a change. */
    poke: wake,
  };
}
