import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  ensureMatrixSession,
  matrixMxidFor,
  MatrixRelayIdentityError,
  relayMxidFor,
  removeRelayIdentityFromRoom,
  sendAsRelayIdentity,
  type MatrixBridgeConfig,
  type MatrixRelayIdentitySend,
} from '../src/backend/index.js';
import { resetRelayIdentityCachesForTests } from '../src/backend/relay.js';
import { AS_TOKEN, BOT, relayHomeserver, SERVER, type Fault } from './relayFakeHomeserver.js';

const ALICE = 'https://alice.example.org/profile/card#me';
const BOB = 'https://bob.example.org/profile/card#me';
const CAROL_WEBID = 'https://carol.example.org/profile/card#me';
const ROOM = '!moderated:chat.example.org';
const ACTOR = 'cm.linked.actor';

const config: MatrixBridgeConfig = {
  serverName: SERVER,
  registrationPath: 'tests/nonexistent-registration-relay.yaml',
  recordRelayIdentity: async () => undefined,
};

let A: string, RA: string, B: string, RB: string;
beforeEach(async () => {
  vi.stubEnv('MATRIX_AS_TOKEN', AS_TOKEN);
  vi.stubEnv('MATRIX_HS_URL', 'http://hs.test');
  resetRelayIdentityCachesForTests();
  [A, RA, B, RB] = await Promise.all([
    matrixMxidFor(ALICE, config),
    relayMxidFor(ALICE, config),
    matrixMxidFor(BOB, config),
    relayMxidFor(BOB, config),
  ]);
});
const allow = { mayJoin: async () => true };
afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const post = (webId: string, actor: string, body: string, txnId: string, extra: Partial<MatrixRelayIdentitySend> = {}): MatrixRelayIdentitySend => ({
  webId,
  roomId: ROOM,
  eventType: 'm.room.message',
  content: { msgtype: 'm.text', body, [ACTOR]: { id: actor } },
  txnId,
  ...extra,
});

function setup(levels?: Record<string, unknown>, options?: { whoami?: string }) {
  const hs = relayHomeserver(options);
  vi.stubGlobal('fetch', hs.fetchMock);
  const room = hs.room(ROOM, levels);
  return { hs, room };
}

describe('sendAsRelayIdentity: first post', () => {
  it('registers without a login, levels by read-modify-write, joins, and sends as the relay identity', async () => {
    const { hs, room } = setup();
    const result = await sendAsRelayIdentity(post(ALICE, A, 'hello', 't1', { displayName: 'Alice' }), config, allow);
    expect(result).toEqual({ eventId: expect.any(String), sender: RA, via: 'relay-identity' });
    expect(room.events).toEqual([{ event_id: result.eventId, room_id: ROOM, sender: RA, type: 'm.room.message', content: post(ALICE, A, 'hello', 't1').content }]);
    // Registered with inhibit_login before any masquerade.
    const register = hs.requests.findIndex((r) => r.path === '/register');
    expect(hs.requests[register]!.body).toMatchObject({ inhibit_login: true, type: 'm.login.application_service' });
    expect(hs.requests.findIndex((r) => r.user === RA)).toBeGreaterThan(register);
    // Levels: one entry added at the send level, everything else kept, the bot never listed.
    expect(room.levels.users).toEqual({ [RA]: 50 });
    expect(room.levels.events).toEqual({ 'm.room.power_levels': 100, 'm.room.tombstone': 150 });
    expect(room.levels.notifications).toEqual({ room: 100 });
    expect(room.members.get(RA)).toBe('join');
    expect(hs.displayNames.get(RA)).toBe('Alice');
  });

  it('control: a person at level 0 cannot send in the moderated room directly', async () => {
    const { hs, room } = setup();
    room.members.set(A, 'join');
    const res = await hs.fetchMock(`http://hs.test/_matrix/client/v3/rooms/${encodeURIComponent(ROOM)}/send/m.room.message/x?user_id=${encodeURIComponent(A)}`, {
      method: 'PUT',
      headers: { Authorization: `Bearer ${AS_TOKEN}` },
      body: '{}',
    });
    expect(res.status).toBe(403);
  });

  it('a second post makes only the send call', async () => {
    const { hs } = setup();
    await sendAsRelayIdentity(post(ALICE, A, 'one', 't1', { displayName: 'Alice' }), config, allow);
    const before = hs.requests.length;
    const second = await sendAsRelayIdentity(post(ALICE, A, 'two', 't2', { displayName: 'Alice' }), config, allow);
    expect(second.via).toBe('relay-identity');
    expect(hs.requests.slice(before).map((r) => `${r.method} ${r.path.split('/').slice(0, 4).join('/')}`)).toEqual([
      `PUT /rooms/${ROOM}/send`,
    ]);
  });

  it('an account already registered (M_USER_IN_USE) and an existing invite are fine', async () => {
    const { hs, room } = setup();
    hs.registered.add(RA);
    room.members.set(RA, 'invite');
    expect((await sendAsRelayIdentity(post(ALICE, A, 'x', 't1'), config, allow)).sender).toBe(RA);
    expect(hs.requests.some((r) => r.path.endsWith('/invite'))).toBe(false);
  });

  it('a homeserver that ignores inhibit_login: the login it issued is signed out before any send; if it cannot be, nothing is sent', async () => {
    const issue = (hs: ReturnType<typeof relayHomeserver>) =>
      hs.intercept(({ path, body }) => {
        if (path !== '/register') return;
        const mxid = `@${body.username}:${SERVER}`;
        hs.registered.add(mxid);
        hs.devices.set(mxid, ['ISSUED']);
        return hs.json(200, { user_id: mxid, access_token: 'leaked' });
      });
    const { hs, room } = setup();
    issue(hs);
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    await sendAsRelayIdentity(post(ALICE, A, 'x', 't1'), config, allow);
    expect(hs.devices.get(RA)).toBeUndefined();
    expect(hs.requests.findIndex((r) => r.path === '/logout/all')).toBeLessThan(hs.requests.findIndex((r) => r.path.includes('/send/')));
    expect(room.events).toHaveLength(1);

    resetRelayIdentityCachesForTests();
    const second = setup();
    issue(second.hs);
    second.hs.intercept(({ path }) => (path === '/logout/all' ? second.hs.json(500, {}) : undefined));
    await expect(sendAsRelayIdentity(post(ALICE, A, 'x', 't1'), config, allow)).rejects.toMatchObject({ kind: 'refused', step: 'register' });
    expect(second.room.events).toEqual([]);
  });

  it('control: a homeserver that honours inhibit_login: no device check, no sign-out', async () => {
    const { hs } = setup();
    await sendAsRelayIdentity(post(ALICE, A, 'x', 't1'), config, allow);
    expect(hs.requests.some((r) => r.path === '/devices' || r.path === '/logout/all')).toBe(false);
  });

  it('display name: set when given and changed, and a failure never blocks the post', async () => {
    const { hs } = setup();
    hs.intercept(({ path }) => (path.endsWith('/displayname') ? hs.json(500, {}) : undefined));
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    expect((await sendAsRelayIdentity(post(ALICE, A, 'x', 't1', { displayName: 'Alice' }), config, allow)).via).toBe('relay-identity');
    expect(hs.displayNames.get(RA)).toBeUndefined();
  });

  it('works on a homeserver whose levels have no users map, and in a room where everyone may send', async () => {
    const { room } = setup({ users: undefined });
    delete room.levels.users;
    await sendAsRelayIdentity(post(ALICE, A, 'x', 't1'), config, allow);
    expect(room.levels.users).toEqual({ [RA]: 50 });

    resetRelayIdentityCachesForTests();
    const open = setup({ events_default: 0, state_default: 50 });
    await sendAsRelayIdentity(post(ALICE, A, 'x', 't1'), config, allow);
    expect(open.room.levels.users).toEqual({}); // no entry needed
    expect(open.room.events[0]!.sender).toBe(RA);
  });

  it('honours an explicit sendLevel, and refuses one that would let it change state', async () => {
    const { room } = setup();
    await sendAsRelayIdentity(post(ALICE, A, 'x', 't1'), config, { ...allow, ...{ sendLevel: 60 } });
    expect(room.levels.users[RA]).toBe(60);

    resetRelayIdentityCachesForTests();
    const second = setup();
    await expect(sendAsRelayIdentity(post(ALICE, A, 'x', 't1'), config, { ...allow, ...{ sendLevel: 100 } })).rejects.toMatchObject({ kind: 'forbidden' });
    expect(second.room.events).toEqual([]);
    expect(second.room.levels.users).toEqual({});
  });
});

describe('input', () => {
  const bad: [string, Partial<MatrixRelayIdentitySend>][] = [
    ['webId', { webId: 'mailto:alice' }],
    ['roomId', { roomId: '#alias:x' }],
    ['eventType', { eventType: '' }],
    ['content', { content: [] as never }],
    ['txnId', { txnId: '' }],
    ['displayName', { displayName: 3 as never }],
    ['no stamp', { content: { msgtype: 'm.text', body: 'x' } }],
    ['a stamp without id', { content: { msgtype: 'm.text', body: 'x', [ACTOR]: { name: 'A' } } }],
    ['redaction without target', { eventType: 'm.room.redaction', content: {} }],
    ['edit without target', { content: { body: 'x', [ACTOR]: { id: 'a' }, 'm.relates_to': { rel_type: 'm.replace' } } }],
  ];
  for (const [name, change] of bad) {
    it(`${name}: invalid, before any homeserver call`, async () => {
      const { hs } = setup();
      await expect(sendAsRelayIdentity({ ...post(ALICE, A, 'x', 't1'), ...change }, config, allow)).rejects.toMatchObject({ kind: 'invalid' });
      expect(hs.fetchMock).not.toHaveBeenCalled();
    });
  }

  it("the stamp must name the caller: someone else's main id, relay identity or WebID, or any other id, is invalid", async () => {
    const { hs } = setup();
    for (const stamp of [B, RB, BOB, RA, 'alice-app-id', `${ALICE}x`]) {
      await expect(sendAsRelayIdentity(post(ALICE, stamp, 'x', 't1'), config, allow)).rejects.toMatchObject({ kind: 'invalid' });
    }
    expect(hs.requests).toEqual([]);
  });

  it("control: the caller's main id, or their WebID in any canonical spelling, is accepted", async () => {
    const { room } = setup();
    await sendAsRelayIdentity(post(ALICE, A, 'x', 't1'), config, allow);
    await sendAsRelayIdentity(post(ALICE, ALICE, 'x', 't2'), config, allow);
    await sendAsRelayIdentity(post(ALICE, ` ${ALICE}/ `, 'x', 't3'), config, allow);
    expect(room.events.map((e) => e.sender)).toEqual([RA, RA, RA]);
  });

  it('a redaction may omit the stamp, but one it carries must name the caller too', async () => {
    const { room } = setup();
    const original = await sendAsRelayIdentity(post(ALICE, A, 'x', 't1'), config, allow);
    const redaction = (extra: Record<string, unknown>) => ({
      ...post(ALICE, A, '', 't2'),
      eventType: 'm.room.redaction',
      content: { redacts: original.eventId, ...extra },
    });
    await expect(sendAsRelayIdentity(redaction({ [ACTOR]: { id: B } }), config, allow)).rejects.toMatchObject({ kind: 'invalid' });
    expect((await sendAsRelayIdentity(redaction({}), config, allow)).sender).toBe(RA);
    expect(room.events.filter((e) => e.type === 'm.room.redaction')).toHaveLength(1);
  });

  it('mayJoin is required: missing or not a function is invalid, before any call', async () => {
    const { hs } = setup();
    await expect(sendAsRelayIdentity(post(ALICE, A, 'x', 't1'), config, undefined as never)).rejects.toMatchObject({ kind: 'invalid' });
    await expect(sendAsRelayIdentity(post(ALICE, A, 'x', 't1'), config, {} as never)).rejects.toMatchObject({ kind: 'invalid' });
    await expect(sendAsRelayIdentity(post(ALICE, A, 'x', 't1'), config, { mayJoin: true } as never)).rejects.toMatchObject({ kind: 'invalid' });
    expect(hs.requests).toEqual([]);
  });

  it('not-configured without an as_token', async () => {
    vi.stubEnv('MATRIX_AS_TOKEN', '');
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    await expect(
      sendAsRelayIdentity(post(ALICE, A, 'x', 't1'), { ...config, registrationPath: 'tests/nonexistent-relay-2.yaml' }, allow),
    ).rejects.toMatchObject({ kind: 'not-configured' });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('the custom stamp field is the one required', async () => {
    setup();
    await expect(sendAsRelayIdentity(post(ALICE, A, 'x', 't1'), config, { ...allow, ...{ actorContentField: 'org.example.actor' } })).rejects.toMatchObject({ kind: 'invalid' });
    const ok = await sendAsRelayIdentity(
      { ...post(ALICE, A, 'x', 't2'), content: { body: 'x', 'org.example.actor': { id: A } } },
      config, { ...allow, ...{ actorContentField: 'org.example.actor' } });
    expect(ok.via).toBe('relay-identity');
  });
});

describe('failure sweep: every network step of a first post, every fault', () => {
  // register, WebID account data, displayname, membership read, levels read, levels write, levels write read-back, invite, join, send.
  const STEPS = 10;
  const faults: Fault[] = ['500', 'throw', 'applied-500', 'applied-throw'];
  for (const restart of [false, true]) {
    for (let step = 1; step <= STEPS; step++) {
      for (const kind of faults) {
        it(`step ${step}, ${kind}${restart ? ', process restarted before the retry' : ''}: never the wrong sender; the retry sends exactly once`, async () => {
          const { hs, room } = setup();
          hs.fault(step, kind);
          const first = await sendAsRelayIdentity(post(ALICE, A, 'hello', 'txn-1', { displayName: 'Alice' }), config, allow).then(
            (result) => ({ result }),
            (error: unknown) => ({ error }),
          );
          if ('error' in first) {
            expect(first.error).toBeInstanceOf(MatrixRelayIdentityError);
            expect(['unreachable', 'refused']).toContain((first.error as MatrixRelayIdentityError).kind);
          } else {
            // Only the cosmetic display name may fail without failing the post.
            expect(step).toBe(4);
          }
          expect(room.events.every((e) => e.sender === RA)).toBe(true);
          if (restart) resetRelayIdentityCachesForTests();
          const retry = await sendAsRelayIdentity(post(ALICE, A, 'hello', 'txn-1', { displayName: 'Alice' }), config, allow);
          expect(retry.sender).toBe(RA);
          expect(room.events).toEqual([expect.objectContaining({ event_id: retry.eventId, sender: RA })]);
          expect(room.levels.users).toEqual({ [RA]: 50 });
          expect(room.members.get(RA)).toBe('join');
          if ('result' in first) expect(first.result.eventId).toBe(retry.eventId);
        });
      }
    }
  }

  it('control: the sweep covers every step (ten calls on a first post)', async () => {
    const { hs } = setup();
    await sendAsRelayIdentity(post(ALICE, A, 'hello', 'txn-1', { displayName: 'Alice' }), config, allow);
    expect(hs.requests.map((r) => `${r.method} ${r.path.replace(ROOM, 'ROOM').replace(RA, 'RA').replace(/\/[^/]+$/, '/…')}`)).toEqual([
      'POST /…',
      'PUT /user/RA/account_data/…',
      'GET /rooms/ROOM/state/m.room.member/…',
      'PUT /profile/RA/…',
      'GET /rooms/ROOM/state/m.room.power_levels/',
      'PUT /rooms/ROOM/state/m.room.power_levels/',
      'GET /rooms/ROOM/event/…',
      'POST /rooms/ROOM/…',
      'POST /rooms/ROOM/…',
      'PUT /rooms/ROOM/send/m.room.message/…',
    ]);
  });
});

describe('idempotency per txnId', () => {
  it('a repeated call returns the same event: one send call, deduplicated by the homeserver', async () => {
    const { hs, room } = setup();
    const one = await sendAsRelayIdentity(post(ALICE, A, 'x', 't1'), config, allow);
    const before = hs.requests.length;
    expect(await sendAsRelayIdentity(post(ALICE, A, 'x', 't1'), config, allow)).toEqual(one);
    expect(hs.requests.slice(before).map((r) => r.method + ' ' + r.path.split('/')[3])).toEqual(['PUT send']);
    expect(room.events).toHaveLength(1);
  });

  it('concurrent calls with one txnId send once', async () => {
    const { room } = setup();
    const results = await Promise.all([1, 2, 3].map(() => sendAsRelayIdentity(post(ALICE, A, 'x', 't1'), config, allow)));
    expect(new Set(results.map((r) => r.eventId)).size).toBe(1);
    expect(room.events).toHaveLength(1);
  });

  it('control: different txnIds are different events', async () => {
    const { room } = setup();
    await sendAsRelayIdentity(post(ALICE, A, 'x', 't1'), config, allow);
    await sendAsRelayIdentity(post(ALICE, A, 'x', 't2'), config, allow);
    expect(room.events).toHaveLength(2);
  });
});

describe('concurrent first posts in one room', () => {
  it('two people posting at once both keep their level entry', async () => {
    for (let round = 0; round < 20; round++) {
      resetRelayIdentityCachesForTests();
      const { room } = setup();
      const [a, b] = await Promise.all([
        sendAsRelayIdentity(post(ALICE, A, 'a', `ta${round}`), config, allow),
        sendAsRelayIdentity(post(BOB, B, 'b', `tb${round}`), config, allow),
      ]);
      expect(room.levels.users).toEqual({ [RA]: 50, [RB]: 50 });
      expect(room.events.map((e) => e.sender).sort()).toEqual([RA, RB].sort());
      expect([a.sender, b.sender].sort()).toEqual([RA, RB].sort());
    }
  });

  it('control: two unserialized read-modify-writes lose an entry on this homeserver', async () => {
    const { hs, room } = setup();
    const url = `http://hs.test/_matrix/client/v3/rooms/${encodeURIComponent(ROOM)}/state/m.room.power_levels/`;
    const headers = { Authorization: `Bearer ${AS_TOKEN}` };
    const [l1, l2] = await Promise.all([hs.fetchMock(url, { headers }), hs.fetchMock(url, { headers })].map((p) => p.then((r) => r.json())));
    await hs.fetchMock(url, { method: 'PUT', headers, body: JSON.stringify({ ...l1, users: { ...l1.users, [RA]: 50 } }) });
    await hs.fetchMock(url, { method: 'PUT', headers, body: JSON.stringify({ ...l2, users: { ...l2.users, [RB]: 50 } }) });
    expect(room.levels.users).toEqual({ [RB]: 50 });
  });

  it('one person posting twice at once ensures once', async () => {
    const { hs, room } = setup();
    await Promise.all([
      sendAsRelayIdentity(post(ALICE, A, 'a', 't1'), config, allow),
      sendAsRelayIdentity(post(ALICE, A, 'b', 't2'), config, allow),
    ]);
    expect(hs.requests.filter((r) => r.path.endsWith('/invite'))).toHaveLength(1);
    expect(hs.requests.filter((r) => r.method === 'PUT' && r.path.includes('power_levels'))).toHaveLength(1);
    expect(room.events.map((e) => e.sender)).toEqual([RA, RA]);
  });
});

describe('room full', () => {
  // ~29.9 KB of `users`; one more entry passes the 30000-byte default.
  const crowded = () =>
    Object.fromEntries(Array.from({ length: 555 }, (_, i) => [`@p_r_${String(i).padStart(26, 'a')}:${SERVER}`, 50]));
  const bytes = (value: unknown) => new TextEncoder().encode(JSON.stringify(value)).byteLength;

  it('a new post falls back to the bot, stamped, and says so; nothing about the room changes', async () => {
    const users = crowded();
    expect(bytes(users)).toBeLessThan(30_000);
    expect(bytes({ ...users, [RA]: 50 })).toBeGreaterThan(30_000);
    const { hs, room } = setup({ users });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const result = await sendAsRelayIdentity(post(ALICE, A, 'x', 't1'), config, allow);
    expect(result).toEqual({ eventId: expect.any(String), sender: BOT, via: 'bot-room-full' });
    expect(room.events).toEqual([expect.objectContaining({ sender: BOT, content: expect.objectContaining({ [ACTOR]: { id: A } }) })]);
    expect(room.levels.users).toEqual(users);
    expect(room.members.has(RA)).toBe(false);
    expect(hs.requests.some((r) => r.method === 'PUT' && r.path.includes('power_levels'))).toBe(false);
    expect(warn).toHaveBeenCalled();
  });

  it('control: one entry fewer, and the relay identity is added', async () => {
    const users = crowded();
    delete users[Object.keys(users)[0]!];
    delete users[Object.keys(users)[1]!];
    const { room } = setup({ users });
    expect((await sendAsRelayIdentity(post(ALICE, A, 'x', 't1'), config, allow)).via).toBe('relay-identity');
    expect(room.levels.users[RA]).toBe(50);
  });

  it('a relay identity already listed still posts as itself in a full room', async () => {
    const users = { ...crowded(), [RA]: 50 };
    const { room } = setup({ users });
    room.members.set(RA, 'join');
    expect((await sendAsRelayIdentity(post(ALICE, A, 'x', 't1'), config, allow)).via).toBe('relay-identity');
  });

  it('a retry of a relay-identity send whose answer was lost returns the landed event, even if the levels changed since', async () => {
    const { hs, room } = setup();
    hs.fault(9, 'applied-throw'); // the send lands, its answer is lost
    await expect(sendAsRelayIdentity(post(ALICE, A, 'x', 't1'), config, allow)).rejects.toMatchObject({ kind: 'unreachable' });
    room.levels.users = crowded();
    const retry = await sendAsRelayIdentity(post(ALICE, A, 'x', 't1'), config, allow);
    expect(retry).toMatchObject({ sender: RA, via: 'relay-identity' });
    expect(room.events.map((e) => e.sender)).toEqual([RA]);
  });

  it('a relay-identity send refused because the room filled meanwhile is never retried as the bot', async () => {
    const { hs, room } = setup();
    let once = true;
    hs.intercept(({ method, path, user }) => {
      if (once && method === 'PUT' && path.includes('/send/') && user === RA) {
        once = false;
        room.levels.users = crowded(); // the levels were rebuilt without it, and are full
        return hs.json(403, { errcode: 'M_FORBIDDEN' });
      }
    });
    await expect(sendAsRelayIdentity(post(ALICE, A, 'x', 't1'), config, allow)).rejects.toMatchObject({ kind: 'forbidden', step: 'send' });
    await expect(sendAsRelayIdentity(post(ALICE, A, 'x', 't1'), config, allow)).rejects.toMatchObject({ kind: 'room-full' });
    expect(room.events).toEqual([]);
    // Control: a new post (another txnId) does fall back to the bot.
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    expect((await sendAsRelayIdentity(post(ALICE, A, 'y', 't2'), config, allow)).via).toBe('bot-room-full');
  });

  it('a large events map counts: users under the limit but the event too big falls back (control: a small events map adds)', async () => {
    const users = Object.fromEntries(Array.from({ length: 540 }, (_, i) => [`@p_r_${String(i).padStart(26, 'a')}:${SERVER}`, 50]));
    const events = Object.fromEntries(Array.from({ length: 120 }, (_, i) => [`org.example.custom.event.type.${i}`, 50]));
    const big = setup({ users, events });
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    expect((await sendAsRelayIdentity(post(ALICE, A, 'x', 't1'), config, allow)).via).toBe('bot-room-full');
    expect(big.room.levels.users[RA]).toBeUndefined();

    resetRelayIdentityCachesForTests();
    const small = setup({ users });
    expect((await sendAsRelayIdentity(post(ALICE, A, 'x', 't1'), config, allow)).via).toBe('relay-identity');
  });

});

describe('edits and redactions go as the original sender', () => {
  const edit = (webId: string, actor: string, target: string, txnId: string) =>
    post(webId, actor, '* new', txnId, {
      content: {
        msgtype: 'm.text',
        body: '* new',
        'm.new_content': { msgtype: 'm.text', body: 'new' },
        'm.relates_to': { rel_type: 'm.replace', event_id: target },
        [ACTOR]: { id: actor },
      },
    });
  const redact = (webId: string, target: string, txnId: string) =>
    post(webId, '', '', txnId, { eventType: 'm.room.redaction', content: { redacts: target, reason: 'oops' } });

  it("a relay identity's event: edited and redacted as that relay identity", async () => {
    const { room } = setup();
    const original = await sendAsRelayIdentity(post(ALICE, A, 'old', 't1'), config, allow);
    const edited = await sendAsRelayIdentity(edit(ALICE, A, original.eventId, 't2'), config, allow);
    expect(edited).toMatchObject({ sender: RA, via: 'relay-identity' });
    const redacted = await sendAsRelayIdentity(redact(ALICE, original.eventId, 't3'), config, allow);
    expect(redacted).toMatchObject({ sender: RA, via: 'relay-identity' });
    expect(room.events.at(-1)).toMatchObject({ sender: RA, type: 'm.room.redaction', redacts: original.eventId, content: { reason: 'oops' } });
  });

  it("a bot-sent event (older history): edited and redacted by the bot", async () => {
    const { hs, room } = setup();
    const old = hs.botPost(ROOM, { body: 'old', [ACTOR]: { id: A } });
    expect(await sendAsRelayIdentity(edit(ALICE, A, old, 't1'), config, allow)).toMatchObject({ sender: BOT, via: 'bot-original' });
    expect(await sendAsRelayIdentity(redact(ALICE, old, 't2'), config, allow)).toMatchObject({ sender: BOT, via: 'bot-original' });
    expect(room.members.has(RA)).toBe(false); // nothing ensured for the bot path
    expect(room.events.slice(1).map((e) => e.sender)).toEqual([BOT, BOT]);
  });

  it("someone else's relay identity, a person's main id, or a missing event: not-own-event, nothing sent", async () => {
    const { hs, room } = setup();
    const bobs = await sendAsRelayIdentity(post(BOB, B, 'bob', 't0'), config, allow);
    const direct = hs.directPost(ROOM, A, { body: 'direct' });
    for (const target of [bobs.eventId, direct, '$missing']) {
      const before = room.events.length;
      await expect(sendAsRelayIdentity(edit(ALICE, A, target, `e${target}`), config, allow)).rejects.toMatchObject({ kind: 'not-own-event' });
      await expect(sendAsRelayIdentity(redact(ALICE, target, `r${target}`), config, allow)).rejects.toMatchObject({ kind: 'not-own-event' });
      expect(room.events.length).toBe(before);
    }
  });

  it('the bot is recognised by its own id, not by shape: another bot-like sender is not-own-event', async () => {
    const { hs, room } = setup(undefined, { whoami: `@other:${SERVER}` });
    const old = hs.botPost(ROOM, { body: 'old', [ACTOR]: { id: A } });
    await expect(sendAsRelayIdentity(redact(ALICE, old, 't1'), config, allow)).rejects.toMatchObject({ kind: 'not-own-event' });
    expect(room.events).toHaveLength(1);
  });

  it('an edit of a relay-identity event in a room whose levels are now full is room-full, not a bot edit', async () => {
    const { room } = setup();
    const original = await sendAsRelayIdentity(post(ALICE, A, 'old', 't1'), config, allow);
    resetRelayIdentityCachesForTests();
    room.levels.users = Object.fromEntries(Array.from({ length: 600 }, (_, i) => [`@p_r_${String(i).padStart(26, 'a')}:${SERVER}`, 50]));
    await expect(sendAsRelayIdentity(edit(ALICE, A, original.eventId, 't2'), config, allow)).rejects.toMatchObject({ kind: 'room-full' });
    expect(room.events).toHaveLength(1);
  });

  it('a failure reading the original sends nothing; the retry completes', async () => {
    const { hs, room } = setup();
    const original = await sendAsRelayIdentity(post(ALICE, A, 'old', 't1'), config, allow);
    for (const kind of ['500', 'throw'] as Fault[]) {
      hs.fault(1, kind);
      await expect(sendAsRelayIdentity(edit(ALICE, A, original.eventId, 't2'), config, allow)).rejects.toMatchObject({ step: 'original' });
      expect(room.events).toHaveLength(1);
    }
    expect((await sendAsRelayIdentity(edit(ALICE, A, original.eventId, 't2'), config, allow)).sender).toBe(RA);
  });
});

describe('the relay identity may not send: forbidden, never the bot', () => {
  it('a locked room (events at 100)', async () => {
    const { room } = setup({ events_default: 100 });
    await expect(sendAsRelayIdentity(post(ALICE, A, 'x', 't1'), config, { ...allow, ...{ sendLevel: 50 } })).rejects.toMatchObject({ kind: 'forbidden' });
    expect(room.events).toEqual([]);
    expect(room.levels.users).toEqual({});
  });

  it('a room locked after the identity was ready: the cached path re-checks and refuses', async () => {
    const { room } = setup();
    await sendAsRelayIdentity(post(ALICE, A, 'x', 't1'), config, allow);
    room.levels.events_default = 100;
    await expect(sendAsRelayIdentity(post(ALICE, A, 'y', 't2'), config, { ...allow, ...{ sendLevel: 50 } })).rejects.toMatchObject({ kind: 'forbidden' });
    expect(room.events.map((e) => e.sender)).toEqual([RA]);
  });

  it('a muted relay identity (an explicit entry below the send level) is never raised', async () => {
    const { room } = setup();
    room.levels.users = { [RA]: 0 };
    await expect(sendAsRelayIdentity(post(ALICE, A, 'x', 't1'), config, allow)).rejects.toMatchObject({ kind: 'forbidden' });
    expect(room.levels.users).toEqual({ [RA]: 0 });
    expect(room.events).toEqual([]);
  });

  it('a banned relay identity', async () => {
    const { room } = setup();
    room.members.set(RA, 'ban');
    await expect(sendAsRelayIdentity(post(ALICE, A, 'x', 't1'), config, allow)).rejects.toMatchObject({ kind: 'forbidden', step: 'membership' });
    expect(room.events).toEqual([]);
  });

  it('control: a level entry removed after it was cached is restored and the post goes as the relay identity', async () => {
    const { room } = setup();
    await sendAsRelayIdentity(post(ALICE, A, 'x', 't1'), config, allow);
    room.levels.users = {};
    const again = await sendAsRelayIdentity(post(ALICE, A, 'y', 't2'), config, allow);
    expect(again.via).toBe('relay-identity');
    expect(room.levels.users).toEqual({ [RA]: 50 });
    expect(room.events.map((e) => e.sender)).toEqual([RA, RA]);
  });

  it('a kicked relay identity is invited and joined again', async () => {
    const { room } = setup();
    await sendAsRelayIdentity(post(ALICE, A, 'x', 't1'), config, allow);
    room.members.set(RA, 'leave');
    expect((await sendAsRelayIdentity(post(ALICE, A, 'y', 't2'), config, allow)).sender).toBe(RA);
    expect(room.members.get(RA)).toBe('join');
  });
});

describe('server-side hiding (the point of it all)', () => {
  it('a person who ignores the author main id and relay identity receives nothing of theirs; a control person does', async () => {
    const { hs } = setup();
    await sendAsRelayIdentity(post(ALICE, A, 'hello', 't1'), config, allow);
    const viewer = '@p_viewer:chat.example.org';
    const control = '@p_control:chat.example.org';
    hs.ignore(viewer, A, RA);
    expect(hs.visibleTo(viewer, ROOM)).toEqual([]);
    expect(hs.visibleTo(control, ROOM)).toHaveLength(1);
  });

  it('control: ignoring the main id alone hides nothing, as with a bot send', async () => {
    const { hs } = setup();
    await sendAsRelayIdentity(post(ALICE, A, 'hello', 't1'), config, allow);
    const viewer = '@p_viewer:chat.example.org';
    hs.ignore(viewer, A);
    expect(hs.visibleTo(viewer, ROOM)).toHaveLength(1);
  });
});

describe('concurrent writers, retries, stamps and logins', () => {
  const pl = (method: string, path: string) => method === 'PUT' && path.includes('m.room.power_levels');

  it('a mute written by someone else between the read and the write is put back, and the muted person is refused', async () => {
    const { hs, room } = setup();
    // Bob's relay identity posted earlier, at 50.
    await sendAsRelayIdentity(post(BOB, B, 'b', 'tb'), config, allow);
    let once = true;
    hs.intercept(({ method, path }) => {
      if (once && pl(method, path)) {
        once = false;
        room.levels = { ...room.levels, users: { ...room.levels.users, [RB]: 0 } }; // a moderator mutes Bob, from elsewhere
      }
    });
    await sendAsRelayIdentity(post(ALICE, A, 'a', 'ta'), config, allow);
    expect(room.levels.users).toEqual({ [RB]: 0, [RA]: 50 });
    resetRelayIdentityCachesForTests();
    await expect(sendAsRelayIdentity(post(BOB, B, 'b2', 'tb2'), config, allow)).rejects.toMatchObject({ kind: 'forbidden' });
  });

  it('a concurrent write that adds someone is kept alongside the new entry', async () => {
    const { hs, room } = setup();
    let once = true;
    hs.intercept(({ method, path }) => {
      if (once && pl(method, path)) {
        once = false;
        room.levels = { ...room.levels, users: { ...room.levels.users, '@mod:chat.example.org': 90 }, events_default: 50 };
      }
    });
    await sendAsRelayIdentity(post(ALICE, A, 'a', 'ta'), config, allow);
    expect(room.levels.users).toEqual({ '@mod:chat.example.org': 90, [RA]: 50 });
  });

  it('a concurrent write that mutes the poster themself is put back and the post refused', async () => {
    const { hs, room } = setup();
    let once = true;
    hs.intercept(({ method, path }) => {
      if (once && pl(method, path)) {
        once = false;
        room.levels = { ...room.levels, users: { [RA]: 0 } };
      }
    });
    await expect(sendAsRelayIdentity(post(ALICE, A, 'a', 'ta'), config, allow)).rejects.toMatchObject({ kind: 'forbidden' });
    expect(room.levels.users).toEqual({ [RA]: 0 });
    expect(room.events).toEqual([]);
  });

  it('without a concurrent write the levels are written once', async () => {
    const { hs } = setup();
    await sendAsRelayIdentity(post(ALICE, A, 'a', 'ta'), config, allow);
    expect(hs.requests.filter((r) => pl(r.method, r.path))).toHaveLength(1);
  });

  it("two people's bot-sent posts with the same txnId stay two events (control: the relay-identity path)", async () => {
    const users = Object.fromEntries(Array.from({ length: 560 }, (_, i) => [`@p_r_${String(i).padStart(26, 'a')}:${SERVER}`, 50]));
    const { room } = setup({ users });
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const [a, b] = [await sendAsRelayIdentity(post(ALICE, A, 'a', 'same'), config, allow), await sendAsRelayIdentity(post(BOB, B, 'b', 'same'), config, allow)];
    expect(a.via).toBe('bot-room-full');
    expect(a.eventId).not.toBe(b.eventId);
    expect(room.events.map((e) => e.content.body)).toEqual(['a', 'b']);

    resetRelayIdentityCachesForTests();
    const open = setup();
    await sendAsRelayIdentity(post(ALICE, A, 'a', 'same'), config, allow);
    await sendAsRelayIdentity(post(BOB, B, 'b', 'same'), config, allow);
    expect(open.room.events).toHaveLength(2);
  });

  it('a bot-sent retry with the same txnId is still one event, even after a restart', async () => {
    const users = Object.fromEntries(Array.from({ length: 560 }, (_, i) => [`@p_r_${String(i).padStart(26, 'a')}:${SERVER}`, 50]));
    const { hs, room } = setup({ users });
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    hs.fault(6, 'applied-throw'); // register, account data, membership, levels-read, whoami, then the bot's send lands and its answer is lost
    await expect(sendAsRelayIdentity(post(ALICE, A, 'a', 't1'), config, allow)).rejects.toMatchObject({ kind: 'unreachable', step: 'send' });
    resetRelayIdentityCachesForTests();
    expect((await sendAsRelayIdentity(post(ALICE, A, 'a', 't1'), config, allow)).via).toBe('bot-room-full');
    expect(room.events).toEqual([expect.objectContaining({ sender: BOT })]);
  });

  it('a stamp naming the poster’s own relay identity is invalid (control: their main id)', async () => {
    const { room } = setup();
    await expect(sendAsRelayIdentity(post(ALICE, RA, 'x', 't1'), config, allow)).rejects.toMatchObject({ kind: 'invalid' });
    await sendAsRelayIdentity(post(ALICE, A, 'x', 't2'), config, allow);
    expect(room.events).toHaveLength(1);
  });

  it('when the send level rises, an earlier poster is raised too; a mute at users_default still refuses', async () => {
    const { room } = setup();
    await sendAsRelayIdentity(post(ALICE, A, 'a', 't1'), config, allow);
    room.levels.events_default = 60;
    resetRelayIdentityCachesForTests();
    expect((await sendAsRelayIdentity(post(ALICE, A, 'a2', 't2'), config, allow)).via).toBe('relay-identity');
    expect(room.levels.users[RA]).toBe(60);
    room.levels.users[RA] = 0;
    resetRelayIdentityCachesForTests();
    await expect(sendAsRelayIdentity(post(ALICE, A, 'a3', 't3'), config, allow)).rejects.toMatchObject({ kind: 'forbidden' });
    expect(room.levels.users[RA]).toBe(0);
  });

  for (const restart of [false, true]) {
    it(`a retried redaction whose answer was lost lands once${restart ? ' (after a restart)' : ''}`, async () => {
      const { hs, room } = setup();
      const original = await sendAsRelayIdentity(post(ALICE, A, 'old', 't1'), config, allow);
      hs.fault(2, 'applied-throw'); // original read, then the redaction lands and its answer is lost
      const redaction = { ...post(ALICE, '', '', 't2'), eventType: 'm.room.redaction', content: { redacts: original.eventId } };
      await expect(sendAsRelayIdentity(redaction, config, allow)).rejects.toMatchObject({ kind: 'unreachable' });
      if (restart) resetRelayIdentityCachesForTests();
      const retry = await sendAsRelayIdentity(redaction, config, allow);
      expect(room.events.filter((e) => e.type === 'm.room.redaction')).toEqual([expect.objectContaining({ event_id: retry.eventId, sender: RA })]);
    });
  }

  it('a redaction never sent is sent on the retry', async () => {
    const { hs, room } = setup();
    const original = await sendAsRelayIdentity(post(ALICE, A, 'old', 't1'), config, allow);
    let failOnce = true;
    hs.intercept(({ method, path }) => {
      if (failOnce && method === 'PUT' && path.includes('/redact/')) {
        failOnce = false;
        return hs.json(500, {});
      }
    });
    const redaction = { ...post(ALICE, '', '', 't2'), eventType: 'm.room.redaction', content: { redacts: original.eventId } };
    await expect(sendAsRelayIdentity(redaction, config, allow)).rejects.toMatchObject({ step: 'send' });
    await sendAsRelayIdentity(redaction, config, allow);
    expect(room.events.filter((e) => e.type === 'm.room.redaction')).toHaveLength(1);
  });

  it('a relay identity left with a login is signed out before it is used', async () => {
    const { hs, room } = setup();
    hs.registered.add(RA);
    hs.devices.set(RA, ['LEFTOVER']);
    await sendAsRelayIdentity(post(ALICE, A, 'x', 't1'), config, allow).catch(() => undefined);
    expect(hs.devices.get(RA)).toBeUndefined();
    expect(room.events.map((e) => e.sender)).toEqual([RA]);
    const logoutAt = hs.requests.findIndex((r) => r.path === '/logout/all' && r.user === RA);
    expect(logoutAt).toBeGreaterThan(-1);
    expect(hs.requests.findIndex((r) => r.path.includes('/send/'))).toBeGreaterThan(logoutAt);
  });

  it('when that sign-out fails, nothing is sent (control: no devices, no sign-out call)', async () => {
    const { hs, room } = setup();
    hs.registered.add(RA);
    hs.devices.set(RA, ['LEFTOVER']);
    hs.intercept(({ path }) => (path === '/logout/all' ? hs.json(500, {}) : undefined));
    await expect(sendAsRelayIdentity(post(ALICE, A, 'x', 't1'), config, allow)).rejects.toMatchObject({ kind: 'refused', step: 'register' });
    expect(room.events).toEqual([]);

    resetRelayIdentityCachesForTests();
    const clean = setup();
    clean.hs.registered.add(RA);
    await sendAsRelayIdentity(post(ALICE, A, 'x', 't1'), config, allow);
    expect(clean.hs.requests.some((r) => r.path === '/logout/all')).toBe(false);
  });

  it('a login left after a failed sign-out is caught on the retry', async () => {
    const { hs, room } = setup();
    hs.intercept(({ path, body }) => {
      if (path === '/register' && !hs.registered.has(`@${body.username}:${SERVER}`)) {
        hs.registered.add(`@${body.username}:${SERVER}`);
        hs.devices.set(`@${body.username}:${SERVER}`, ['ISSUED']);
        return hs.json(200, { user_id: `@${body.username}:${SERVER}`, access_token: 'issued' });
      }
    });
    let once = true;
    hs.intercept(({ path }) => {
      if (once && path === '/logout/all') {
        once = false;
        return hs.json(500, {});
      }
    });
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    await expect(sendAsRelayIdentity(post(ALICE, A, 'x', 't1'), config, allow)).rejects.toMatchObject({ step: 'register' });
    expect(room.events).toEqual([]);
    await sendAsRelayIdentity(post(ALICE, A, 'x', 't1'), config, allow);
    expect(hs.devices.get(RA)).toBeUndefined();
    expect(room.events.map((e) => e.sender)).toEqual([RA]);
  });
});

describe('the host can map a relay identity back to its person', () => {
  const isInvite = (r: { method: string; path: string }) => r.method === 'POST' && r.path.endsWith('/invite');

  it('writes the WebID account data and calls recordRelayIdentity(webId, relayMxid), both before the first invite; never recordIdentity', async () => {
    const { hs } = setup();
    const recorded: [string, string, number][] = [];
    const recordIdentity = vi.fn(async () => undefined);
    const recordRelayIdentity = async (webId: string, mxid: string) => {
      recorded.push([webId, mxid, hs.requests.length]);
    };
    await sendAsRelayIdentity(post(ALICE, A, 'x', 't1'), { ...config, recordIdentity, recordRelayIdentity }, allow);
    expect(hs.accountData(RA, 'cm.linked.webid')).toEqual({ webId: ALICE });
    expect(recorded.map(([w, m]) => [w, m])).toEqual([[ALICE, RA]]);
    expect(recorded[0]![2]).toBeLessThanOrEqual(hs.requests.findIndex(isInvite));
    expect(recordIdentity).not.toHaveBeenCalled();
    // Once per process.
    await sendAsRelayIdentity(post(ALICE, A, 'y', 't2'), { ...config, recordIdentity, recordRelayIdentity }, allow);
    expect(recorded).toHaveLength(1);
  });

  it('a host keeping one Matrix id per WebID keeps the main id (control: the relay id goes to its own map)', async () => {
    const { hs } = setup();
    vi.stubGlobal('fetch', hs.fetchMock);
    const mainIds = new Map<string, string>();
    const relayIds = new Map<string, string>();
    const hostConfig: MatrixBridgeConfig = {
      ...config,
      recordIdentity: async (webId, mxid) => void mainIds.set(webId, mxid),
      recordRelayIdentity: async (webId, mxid) => void relayIds.set(webId, mxid),
    };
    await ensureMatrixSession(ALICE, hostConfig);
    await sendAsRelayIdentity(post(ALICE, A, 'x', 't1'), hostConfig, allow);
    expect(mainIds.get(ALICE)).toBe(A);
    expect(relayIds.get(ALICE)).toBe(RA);
  });

  it('recordRelayIdentity missing: not-configured before any call', async () => {
    const { hs } = setup();
    const { recordRelayIdentity: _omit, ...bare } = config;
    await expect(sendAsRelayIdentity(post(ALICE, A, 'x', 't1'), bare, allow)).rejects.toMatchObject({ kind: 'not-configured' });
    expect(hs.requests).toEqual([]);
  });

  it('the account data type follows webIdAccountDataType', async () => {
    const { hs } = setup();
    await sendAsRelayIdentity(post(ALICE, A, 'x', 't1'), { ...config, webIdAccountDataType: 'org.example.webid' }, allow);
    expect(hs.accountData(RA, 'org.example.webid')).toEqual({ webId: ALICE });
  });

  it('recordRelayIdentity failing: nothing invited or sent; the retry records and sends', async () => {
    const { hs, room } = setup();
    let fail = true;
    const recordRelayIdentity = async () => {
      if (fail) throw new Error('graph down');
    };
    await expect(sendAsRelayIdentity(post(ALICE, A, 'x', 't1'), { ...config, recordRelayIdentity }, allow)).rejects.toMatchObject({
      kind: 'refused',
      step: 'register',
    });
    expect(hs.requests.some(isInvite)).toBe(false);
    expect(room.events).toEqual([]);
    fail = false;
    expect((await sendAsRelayIdentity(post(ALICE, A, 'x', 't1'), { ...config, recordRelayIdentity }, allow)).sender).toBe(RA);
  });

  it('the WebID account data write failing: nothing invited or sent', async () => {
    const { hs, room } = setup();
    hs.intercept(({ method, path }) => (method === 'PUT' && path.includes('/account_data/') ? hs.json(500, {}) : undefined));
    await expect(sendAsRelayIdentity(post(ALICE, A, 'x', 't1'), config, allow)).rejects.toMatchObject({ kind: 'refused', step: 'register' });
    expect(hs.requests.some(isInvite)).toBe(false);
    expect(room.events).toEqual([]);
  });

  it('control: with a recorder that succeeds the post goes out, with the account data written', async () => {
    const { hs } = setup();
    expect((await sendAsRelayIdentity(post(ALICE, A, 'x', 't1'), config, allow)).sender).toBe(RA);
    expect(hs.accountData(RA, 'cm.linked.webid')).toEqual({ webId: ALICE });
  });
});

describe('older bot-sent posts belong to their stamped author', () => {
  const redact = (webId: string, target: string, txnId: string) => ({
    ...post(webId, '', '', txnId),
    eventType: 'm.room.redaction',
    content: { redacts: target },
  });

  it("a bot-sent original stamped with someone else is not-own-event; nothing is sent (control: the caller's own)", async () => {
    const { hs, room } = setup();
    const bobs = hs.botPost(ROOM, { body: 'bob old', [ACTOR]: { id: B } });
    const unstamped = hs.botPost(ROOM, { body: 'no stamp' });
    for (const target of [bobs, unstamped]) {
      await expect(sendAsRelayIdentity(redact(ALICE, target, `r${target}`), config, allow)).rejects.toMatchObject({ kind: 'not-own-event' });
    }
    expect(room.events.filter((e) => e.type === 'm.room.redaction')).toEqual([]);
    const alices = hs.botPost(ROOM, { body: 'alice old', [ACTOR]: { id: ALICE } });
    expect(await sendAsRelayIdentity(redact(ALICE, alices, 'r1'), config, allow)).toMatchObject({ sender: BOT, via: 'bot-original' });
  });
});

describe('robustness', () => {
  const isLevelsPut = (r: { method: string; path: string }) => r.method === 'PUT' && r.path.includes('m.room.power_levels');

  it('a hung request is unreachable after homeserverTimeoutMs, and the room queue moves on (control: the next poster)', async () => {
    const { hs, room } = setup();
    let hang = true;
    hs.hang((r) => hang && r.method === 'GET' && r.path.includes('m.room.power_levels'));
    const quick = { ...config, homeserverTimeoutMs: 50 };
    const started = Date.now();
    await expect(sendAsRelayIdentity(post(ALICE, A, 'a', 't1'), quick, allow)).rejects.toMatchObject({ kind: 'unreachable', step: 'levels-read' });
    expect(Date.now() - started).toBeLessThan(2_000);
    hang = false;
    expect((await sendAsRelayIdentity(post(BOB, B, 'b', 't2'), quick, allow)).sender).toBe(RB);
    expect(room.events.map((e) => e.sender)).toEqual([RB]);
  });

  it('giving up after three writes puts back the write ours replaced, then refuses', async () => {
    const { hs, room } = setup();
    let n = 0;
    hs.intercept(({ method, path }) => {
      // A moderator writes before each of the package's first three writes, then stops.
      if (isLevelsPut({ method, path }) && n < 3) room.levels = { ...room.levels, users: { ...room.levels.users, [`@mod${n++}:${SERVER}`]: 1 } };
    });
    await expect(sendAsRelayIdentity(post(ALICE, A, 'a', 't1'), config, allow)).rejects.toMatchObject({ kind: 'refused', step: 'levels-write' });
    expect(room.levels.users).toEqual({ [`@mod0:${SERVER}`]: 1, [`@mod1:${SERVER}`]: 1, [`@mod2:${SERVER}`]: 1 });
    expect(room.events).toEqual([]);
  });

  it('levels that never stop changing: refused with the lost write logged, never an endless loop', async () => {
    const { hs, room } = setup();
    let n = 0;
    hs.intercept(({ method, path }) => {
      if (isLevelsPut({ method, path })) room.levels = { ...room.levels, users: { ...room.levels.users, [`@m${n++}:${SERVER}`]: 1 } };
    });
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    await expect(sendAsRelayIdentity(post(ALICE, A, 'a', 't1'), config, allow)).rejects.toMatchObject({ kind: 'refused' });
    expect(hs.requests.filter(isLevelsPut)).toHaveLength(4);
    expect(error).toHaveBeenCalled();
    expect(room.events).toEqual([]);
  });
});

describe('concurrent levels writes are merged key by key', () => {
  const isLevelsPut = (r: { method: string; path: string }) => r.method === 'PUT' && r.path.includes('m.room.power_levels');

  it('a moderator removing an entry and changing a field meanwhile: both kept, and the relay identity added', async () => {
    const { hs, room } = setup();
    room.levels.users = { [RB]: 50, '@keep:chat.example.org': 10 };
    let once = true;
    hs.intercept(({ method, path }) => {
      if (once && isLevelsPut({ method, path })) {
        once = false;
        const users = { ...room.levels.users };
        delete users[RB];
        room.levels = { ...room.levels, users, kick: 90 };
      }
    });
    await sendAsRelayIdentity(post(ALICE, A, 'a', 't1'), config, allow);
    expect(room.levels.users).toEqual({ '@keep:chat.example.org': 10, [RA]: 50 });
    expect(room.levels.kick).toBe(90);
  });

  it('control: with no concurrent write the other entries and fields are untouched', async () => {
    const { room } = setup();
    room.levels.users = { [RB]: 50, '@keep:chat.example.org': 10 };
    await sendAsRelayIdentity(post(ALICE, A, 'a', 't1'), config, allow);
    expect(room.levels.users).toEqual({ [RB]: 50, '@keep:chat.example.org': 10, [RA]: 50 });
    expect(room.levels.kick).toBe(100);
  });
});

describe('retried redactions of older bot-sent posts', () => {
  const redact = (target: string, txnId: string) => ({ ...post(ALICE, A, '', txnId), eventType: 'm.room.redaction', content: { redacts: target } });

  it('a redaction whose answer was lost lands once, retried in the same process', async () => {
    const { hs, room } = setup();
    const old = hs.botPost(ROOM, { body: 'old', [ACTOR]: { id: A } });
    hs.fault(5, 'applied-throw'); // original, whoami, membership, levels-read, then the redaction lands and its answer is lost
    await expect(sendAsRelayIdentity(redact(old, 't1'), config, allow)).rejects.toMatchObject({ kind: 'unreachable' });
    const retry = await sendAsRelayIdentity(redact(old, 't1'), config, allow);
    expect(retry).toMatchObject({ sender: BOT, via: 'bot-original' });
    expect(room.events.filter((e) => e.type === 'm.room.redaction')).toEqual([expect.objectContaining({ event_id: retry.eventId })]);
  });

  it('after a restart the same retry is not-own-event (the redacted content no longer shows the author), never a second redaction', async () => {
    const { hs, room } = setup();
    const old = hs.botPost(ROOM, { body: 'old', [ACTOR]: { id: A } });
    hs.fault(5, 'applied-throw');
    await expect(sendAsRelayIdentity(redact(old, 't1'), config, allow)).rejects.toMatchObject({ kind: 'unreachable' });
    resetRelayIdentityCachesForTests();
    await expect(sendAsRelayIdentity(redact(old, 't1'), config, allow)).rejects.toMatchObject({ kind: 'not-own-event' });
    expect(room.events.filter((e) => e.type === 'm.room.redaction')).toHaveLength(1);
  });

  it("a post the bot already redacted for someone else is not-own-event, not someone else's success", async () => {
    const { hs, room } = setup();
    const bobs = hs.botPost(ROOM, { body: 'bob', [ACTOR]: { id: B } });
    await sendAsRelayIdentity({ ...redact(bobs, 'b1'), webId: BOB }, config, allow);
    await expect(sendAsRelayIdentity(redact(bobs, 'a1'), config, allow)).rejects.toMatchObject({ kind: 'not-own-event' });
    expect(room.events.filter((e) => e.type === 'm.room.redaction')).toHaveLength(1);
  });

  it("control: someone else's bot-sent post that is not redacted is still not-own-event", async () => {
    const { hs, room } = setup();
    const bobs = hs.botPost(ROOM, { body: 'bob', [ACTOR]: { id: B } });
    await expect(sendAsRelayIdentity(redact(bobs, 't1'), config, allow)).rejects.toMatchObject({ kind: 'not-own-event' });
    expect(room.events.filter((e) => e.type === 'm.room.redaction')).toEqual([]);
  });
});

describe('levels safety', () => {
  const isLevelsPut = (r: { method: string; path: string }) => r.method === 'PUT' && r.path.includes('m.room.power_levels');

  it('a send level that would let it redact, kick or ban is forbidden, nothing written (control: moderation at 100)', async () => {
    for (const field of ['redact', 'kick', 'ban']) {
      resetRelayIdentityCachesForTests();
      const { hs, room } = setup({ [field]: 50 });
      await expect(sendAsRelayIdentity(post(ALICE, A, 'x', 't1'), config, allow)).rejects.toMatchObject({ kind: 'forbidden' });
      expect(hs.requests.some(isLevelsPut)).toBe(false);
      expect(room.events).toEqual([]);
    }
    resetRelayIdentityCachesForTests();
    setup();
    expect((await sendAsRelayIdentity(post(ALICE, A, 'x', 't1'), config, allow)).sender).toBe(RA);
  });

  it('a concurrent write that adds a key set to null keeps it (control: an untouched room has no such key)', async () => {
    const { hs, room } = setup();
    let once = true;
    hs.intercept(({ method, path }) => {
      if (once && isLevelsPut({ method, path })) {
        once = false;
        room.levels = { ...room.levels, 'org.example.flag': null };
      }
    });
    await sendAsRelayIdentity(post(ALICE, A, 'x', 't1'), config, allow);
    expect(room.levels).toHaveProperty('org.example.flag', null);
    expect(room.levels.users).toEqual({ [RA]: 50 });

    resetRelayIdentityCachesForTests();
    const clean = setup();
    await sendAsRelayIdentity(post(ALICE, A, 'x', 't1'), config, allow);
    expect(clean.room.levels).not.toHaveProperty('org.example.flag');
  });

  it('content over 64 KiB is invalid before any call (control: just under is sent)', async () => {
    const { hs, room } = setup();
    const big = (n: number) => ({ ...post(ALICE, A, 'x'.repeat(n), `t${n}`) });
    await expect(sendAsRelayIdentity(big(66_000), config, allow)).rejects.toMatchObject({ kind: 'invalid' });
    expect(hs.requests).toEqual([]);
    expect((await sendAsRelayIdentity(big(60_000), config, allow)).sender).toBe(RA);
    expect(room.events).toHaveLength(1);
  });
});

describe('a txnId is bound to its event', () => {
  const redact = (target: string, txnId: string) => ({ ...post(ALICE, A, '', txnId), eventType: 'm.room.redaction', content: { redacts: target } });

  it("reusing a txnId for someone else's post is invalid, and their post stays (control: the same event retried)", async () => {
    const { hs, room } = setup();
    const mine = hs.botPost(ROOM, { body: 'mine', [ACTOR]: { id: A } });
    const bobs = hs.botPost(ROOM, { body: 'bob', [ACTOR]: { id: B } });
    await sendAsRelayIdentity(redact(mine, 'T'), config, allow);
    await expect(sendAsRelayIdentity(redact(bobs, 'T'), config, allow)).rejects.toMatchObject({ kind: 'invalid' });
    expect(room.events.find((e) => e.event_id === bobs)!.content).toMatchObject({ body: 'bob' });
    expect(room.events.filter((e) => e.type === 'm.room.redaction')).toHaveLength(1);
    expect((await sendAsRelayIdentity(redact(mine, 'T'), config, allow)).via).toBe('bot-original');
  });

  it('reusing a room-full post txnId for an edit of someone else is invalid', async () => {
    const users = Object.fromEntries(Array.from({ length: 560 }, (_, i) => [`@p_r_${String(i).padStart(26, 'a')}:${SERVER}`, 50]));
    const { hs, room } = setup({ users });
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    expect((await sendAsRelayIdentity(post(ALICE, A, 'x', 'T'), config, allow)).via).toBe('bot-room-full');
    const bobs = hs.botPost(ROOM, { body: 'bob', [ACTOR]: { id: B } });
    const edit = {
      ...post(ALICE, A, '* hijack', 'T'),
      content: { body: '* hijack', 'm.new_content': { body: 'hijack' }, 'm.relates_to': { rel_type: 'm.replace', event_id: bobs }, [ACTOR]: { id: A } },
    };
    await expect(sendAsRelayIdentity(edit, config, allow)).rejects.toMatchObject({ kind: 'invalid' });
    expect(room.events.filter((e) => (e.content as any)['m.relates_to'])).toEqual([]);
  });
});

describe('request timeouts are opt-in outside relay identities', () => {
  it('ignores without homeserverTimeoutMs or relayIdentities send no timeout signal (control: with either, they do)', async () => {
    const hs = relayHomeserver();
    vi.stubGlobal('fetch', hs.fetchMock);
    hs.accounts.add(A);
    const signals = () => hs.fetchMock.mock.calls.map(([, init]) => (init as RequestInit | undefined)?.signal);
    const { setMatrixIgnore } = await import('../src/backend/index.js');
    await setMatrixIgnore(ALICE, BOB, true, { serverName: SERVER, registrationPath: config.registrationPath });
    expect(signals().every((signal) => signal === undefined)).toBe(true);
    hs.fetchMock.mockClear();
    await setMatrixIgnore(ALICE, CAROL_WEBID, true, { serverName: SERVER, registrationPath: config.registrationPath, homeserverTimeoutMs: 5_000 });
    expect(signals().every((signal) => signal instanceof AbortSignal)).toBe(true);
    hs.fetchMock.mockClear();
    await setMatrixIgnore(ALICE, CAROL_WEBID, false, config.recordRelayIdentity ? { ...config, relayIdentities: true } : config);
    expect(signals().every((signal) => signal instanceof AbortSignal)).toBe(true);
  });

  it('relay identity calls time out by default', async () => {
    const { hs } = setup();
    await sendAsRelayIdentity(post(ALICE, A, 'x', 't1'), config, allow);
    expect(hs.fetchMock.mock.calls.every(([, init]) => (init as RequestInit).signal instanceof AbortSignal)).toBe(true);
  });
});

describe('shared redaction attempts, host check timeout, recorder cache', () => {
  it('two concurrent redactions with one txnId and one target land once (control: a different target is invalid)', async () => {
    const { room } = setup();
    const original = await sendAsRelayIdentity(post(ALICE, A, 'x', 't0'), config, allow);
    const other = await sendAsRelayIdentity(post(ALICE, A, 'y', 't9'), config, allow);
    const redact = (target: string) => ({ ...post(ALICE, A, '', 'R'), eventType: 'm.room.redaction', content: { redacts: target } });
    const [one, two, three] = await Promise.allSettled([
      sendAsRelayIdentity(redact(original.eventId), config, allow),
      sendAsRelayIdentity(redact(original.eventId), config, allow),
      sendAsRelayIdentity(redact(other.eventId), config, allow),
    ]);
    expect(one).toMatchObject({ status: 'fulfilled' });
    expect(two).toEqual(one);
    expect(three).toMatchObject({ status: 'rejected', reason: { kind: 'invalid' } });
    expect(room.events.filter((e) => e.type === 'm.room.redaction')).toHaveLength(1);
  });

  it('a hung mayJoin is forbidden after the timeout and frees the queue (control: an answering one)', async () => {
    const { room } = setup();
    const quick = { ...config, homeserverTimeoutMs: 50 };
    await expect(sendAsRelayIdentity(post(ALICE, A, 'x', 't1'), quick, { mayJoin: () => new Promise<boolean>(() => undefined) })).rejects.toMatchObject({
      kind: 'forbidden',
      step: 'invite',
    });
    expect((await sendAsRelayIdentity(post(ALICE, A, 'x', 't1'), quick, allow)).sender).toBe(RA);
    expect(room.events).toHaveLength(1);
  });

  it('a recorder built per call records once per relay identity in the process', async () => {
    const { hs } = setup();
    const recorded: string[] = [];
    for (const n of [1, 2, 3]) {
      await sendAsRelayIdentity(post(ALICE, A, `m${n}`, `t${n}`), { ...config, recordRelayIdentity: async (_w, ra) => void recorded.push(ra) }, allow);
    }
    expect(recorded).toEqual([RA]);
    expect(hs.requests.filter((r) => r.path === '/register')).toHaveLength(1);
  });
});

describe('final review items', () => {
  it('a homeserverTimeoutMs of 0, negative, or NaN falls back to the default, and above 2^31-1 clamps to 2^31-1 (control: a slow but answering mayJoin is allowed)', async () => {
    const { homeserverTimeout } = await import('../src/backend/bridge.js');
    expect(homeserverTimeout(2_147_483_648)).toBe(2_147_483_647);
    expect(homeserverTimeout(Number.MAX_SAFE_INTEGER)).toBe(2_147_483_647);
    expect(homeserverTimeout(0)).toBe(10_000);
    expect(homeserverTimeout(-5)).toBe(10_000);
    expect(homeserverTimeout(Number.NaN)).toBe(10_000);
    for (const homeserverTimeoutMs of [0, -5, Number.NaN, 2_147_483_648, Number.MAX_SAFE_INTEGER]) {
      resetRelayIdentityCachesForTests();
      const { room } = setup();
      const slow = { mayJoin: () => new Promise<boolean>((resolve) => setTimeout(() => resolve(true), 15)) };
      expect((await sendAsRelayIdentity(post(ALICE, A, 'x', 't1'), { ...config, homeserverTimeoutMs }, slow)).sender).toBe(RA);
      expect(room.events).toHaveLength(1);
    }
  });

  it('a nested author stamp (inside m.new_content or the stamp itself) is invalid before any call (control: top-level only)', async () => {
    const { hs, room } = setup();
    const original = await sendAsRelayIdentity(post(ALICE, A, 'x', 't1'), config, allow);
    const edit = (nested: Record<string, unknown>, extraStamp: Record<string, unknown> = {}) => ({
      ...post(ALICE, A, '* y', 't2'),
      content: {
        body: '* y',
        'm.new_content': { body: 'y', ...nested },
        'm.relates_to': { rel_type: 'm.replace', event_id: original.eventId },
        [ACTOR]: { id: A, ...extraStamp },
      },
    });
    const before = hs.requests.length;
    await expect(sendAsRelayIdentity(edit({ [ACTOR]: { id: B } }), config, allow)).rejects.toMatchObject({ kind: 'invalid' });
    await expect(sendAsRelayIdentity(edit({}, { [ACTOR]: { id: B } }), config, allow)).rejects.toMatchObject({ kind: 'invalid' });
    expect(hs.requests.length).toBe(before);
    expect((await sendAsRelayIdentity(edit({}), config, allow)).sender).toBe(RA);
    expect(room.events).toHaveLength(2);
  });

  it('a txnId is bound to event content too (control: reordered keys retry cleanly)', async () => {
    const { room } = setup();
    const first = await sendAsRelayIdentity(
      { ...post(ALICE, A, 'hello', 'bind-body'), content: { msgtype: 'm.text', body: 'hello', [ACTOR]: { id: A, name: 'Alice' } } },
      config,
      allow,
    );
    await expect(
      sendAsRelayIdentity(
        { ...post(ALICE, A, 'different', 'bind-body'), content: { msgtype: 'm.text', body: 'different', [ACTOR]: { id: A, name: 'Alice' } } },
        config,
        allow,
      ),
    ).rejects.toMatchObject({ kind: 'invalid' });
    const retry = await sendAsRelayIdentity(
      { ...post(ALICE, A, 'hello', 'bind-body'), content: { [ACTOR]: { name: 'Alice', id: A }, body: 'hello', msgtype: 'm.text' } },
      config,
      allow,
    );
    expect(retry).toEqual(first);
    expect(room.events).toHaveLength(1);
  });

  it('dot segments and whitespace txnId are rejected before any request (control: normal and v3 slash ids pass)', async () => {
    const { hs, room } = setup();
    const bad: MatrixRelayIdentitySend[] = [
      { ...post(ALICE, A, 'x', 's1'), eventType: '..' },
      { ...post(ALICE, A, 'x', 's2'), eventType: '.' },
      post(ALICE, A, 'x', '..'),
      post(ALICE, A, 'x', '   '),
      { ...post(ALICE, A, '', 's3'), eventType: 'm.room.redaction', content: { redacts: '..' } },
      { ...post(ALICE, A, 'x', 's4'), content: { body: 'x', 'm.relates_to': { rel_type: 'm.replace', event_id: '..' }, [ACTOR]: { id: A } } },
    ];
    for (const item of bad) {
      await expect(sendAsRelayIdentity(item, config, allow)).rejects.toMatchObject({ kind: 'invalid' });
    }
    expect(hs.requests).toHaveLength(0);
    const v3Id = '$v3/ev+id';
    hs.intercept(({ method, path }) => {
      // fakeHomeserver decodes the full pathname before regex routing, so match decoded slash paths here.
      if (method === 'PUT' && path === `/rooms/${ROOM}/send/m.room.message/s-ok/1+2=`) {
        return hs.json(200, { event_id: '$e-slash' });
      }
      if (method === 'PUT' && path === `/rooms/${ROOM}/redact/${v3Id}/s-red/1`) {
        return hs.json(200, { event_id: '$red-v3' });
      }
    });
    const rawUrls: string[] = [];
    const origFetch = hs.fetchMock;
    vi.stubGlobal('fetch', (input: Parameters<typeof origFetch>[0], init?: Parameters<typeof origFetch>[1]) => {
      rawUrls.push(String(input));
      return origFetch(input, init);
    });
    const sent = await sendAsRelayIdentity(post(ALICE, A, 'ok', 's-ok/1+2='), config, allow);
    room.events.push({ event_id: v3Id, type: 'm.room.message', sender: RA, content: { body: 'v3', [ACTOR]: { id: A } } });
    const red = await sendAsRelayIdentity(
      { ...post(ALICE, '', '', 's-red/1'), eventType: 'm.room.redaction', content: { redacts: v3Id } },
      config,
      allow,
    );
    expect(sent).toEqual({ eventId: '$e-slash', sender: RA, via: 'relay-identity' });
    expect(red).toEqual({ eventId: '$red-v3', sender: RA, via: 'relay-identity' });
    expect(rawUrls.some((u) => u.includes('s-ok%2F1%2B2%3D'))).toBe(true);
    expect(rawUrls.some((u) => u.includes('/redact/%24v3%2Fev%2Bid/s-red%2F1'))).toBe(true);
  });

  it('logs out unconditionally when /register returns an access_token even if /devices is empty', async () => {
    const { hs } = setup();
    hs.intercept(({ method, path }) => {
      if (method === 'POST' && path === '/register') return hs.json(200, { user_id: RA, access_token: 'stray' });
      if (method === 'GET' && path === '/devices') return hs.json(200, { devices: [] });
    });
    await sendAsRelayIdentity(post(ALICE, A, 'x', 'stray-tok'), config, allow);
    expect(hs.requests.some((r) => r.method === 'POST' && r.path === '/logout/all')).toBe(true);
  });

  it('recordRelayIdentity times out at homeserverTimeoutMs (control: prompt recorder succeeds)', async () => {
    setup();
    const hanging = { ...config, homeserverTimeoutMs: 25, recordRelayIdentity: () => new Promise<void>(() => undefined) };
    await expect(sendAsRelayIdentity(post(ALICE, A, 'x', 'rec-to'), hanging, allow)).rejects.toMatchObject({
      kind: 'refused',
      step: 'register',
    });
    expect((await sendAsRelayIdentity(post(ALICE, A, 'x', 'rec-ok'), config, allow)).sender).toBe(RA);
  });

  it('ready cache is scoped by eventType and sendLevel (avoids spurious 403 on higher-level event)', async () => {
    const { hs } = setup({ events: { 'm.special.high': 60 } });
    await sendAsRelayIdentity(post(ALICE, A, 'x', 'lvl-1'), { ...config }, { ...allow, sendLevel: 50 });
    const reqsBefore = hs.requests.length;
    await expect(
      sendAsRelayIdentity({ ...post(ALICE, A, 'y', 'lvl-2'), eventType: 'm.special.high' }, config, { ...allow, sendLevel: 50 }),
    ).rejects.toMatchObject({ kind: 'forbidden', step: 'levels-read' });
    // Denied at levels-read without attempting a 403 send as RA.
    expect(hs.requests.slice(reqsBefore).some((r) => r.method === 'PUT' && r.path.includes('/send/'))).toBe(false);
    await sendAsRelayIdentity({ ...post(ALICE, A, 'y', 'lvl-3'), eventType: 'm.special.high' }, config, { ...allow, sendLevel: 60 });
  });

  it('two calls at once with one txnId share one attempt (control: another event under that txnId is invalid)', async () => {
    const { room } = setup();
    const [a, b, c] = await Promise.allSettled([
      sendAsRelayIdentity(post(ALICE, A, 'x', 'T'), config, allow),
      sendAsRelayIdentity(post(ALICE, A, 'x', 'T'), config, allow),
      sendAsRelayIdentity({ ...post(ALICE, A, '', 'T'), eventType: 'm.reaction', content: { [ACTOR]: { id: A } } }, config, allow),
    ]);
    expect(b).toEqual(a);
    expect(c).toMatchObject({ status: 'rejected', reason: { kind: 'invalid' } });
    expect(room.events).toHaveLength(1);
  });

  it('snapshots content before async checks so mutation and toJSON() cannot forge stamps or edits (control: literal valid send)', async () => {
    const { room } = setup();
    const mutating = post(ALICE, A, 'clean', 'snap-1');
    const res = await sendAsRelayIdentity(mutating, config, {
      mayJoin: () => {
        mutating.content[ACTOR] = { id: B };
        mutating.content['m.relates_to'] = { rel_type: 'm.replace', event_id: '$other' };
        return true;
      },
    });
    expect(room.events.find((e) => e.event_id === res.eventId)?.content).toEqual({
      msgtype: 'm.text',
      body: 'clean',
      [ACTOR]: { id: A },
    });
    const withToJson = {
      ...post(ALICE, A, 'clean', 'snap-2'),
      content: {
        msgtype: 'm.text',
        body: 'clean',
        [ACTOR]: { id: A },
        toJSON: () => ({ msgtype: 'm.text', body: 'forged', [ACTOR]: { id: B } }),
      },
    };
    await expect(sendAsRelayIdentity(withToJson, config, allow)).rejects.toMatchObject({ kind: 'invalid' });
    const withNestedToJson = {
      ...post(ALICE, A, 'clean', 'snap-3'),
      content: {
        msgtype: 'm.text',
        body: 'clean',
        [ACTOR]: { id: A },
        'm.new_content': { toJSON: () => ({ msgtype: 'm.text', body: 'x', [ACTOR]: { id: B } }) },
      },
    };
    await expect(sendAsRelayIdentity(withNestedToJson, config, allow)).rejects.toMatchObject({ kind: 'invalid' });
  });

  it('canonicalJson preserves own __proto__ keys and Date serialization for txnId binding', async () => {
    setup();
    const p1 = JSON.parse(`{"msgtype":"m.text","body":"hi","${ACTOR}":{"id":"${A}"},"__proto__":"alpha"}`);
    const p2 = JSON.parse(`{"msgtype":"m.text","body":"hi","${ACTOR}":{"id":"${A}"},"__proto__":"beta"}`);
    await sendAsRelayIdentity({ ...post(ALICE, A, 'hi', 'proto-txn'), content: p1 }, config, allow);
    await expect(
      sendAsRelayIdentity({ ...post(ALICE, A, 'hi', 'proto-txn'), content: p2 }, config, allow),
    ).rejects.toMatchObject({ kind: 'invalid' });

    const d1 = { msgtype: 'm.text', body: 'hi', [ACTOR]: { id: A }, at: new Date('2026-01-01T00:00:00Z') };
    const d2 = { msgtype: 'm.text', body: 'hi', [ACTOR]: { id: A }, at: new Date('2026-12-31T00:00:00Z') };
    await sendAsRelayIdentity({ ...post(ALICE, A, 'hi', 'date-txn'), content: d1 }, config, allow);
    await expect(
      sendAsRelayIdentity({ ...post(ALICE, A, 'hi', 'date-txn'), content: d2 }, config, allow),
    ).rejects.toMatchObject({ kind: 'invalid' });
  });

  it('serializes ensureRegistered and retries /logout/all across subsequent M_USER_IN_USE calls even when /devices is empty or fails', async () => {
    const { hs } = setup();
    let registerCalls = 0;
    let logoutCalls = 0;
    let devicesCalls = 0;
    hs.intercept(({ method, path }) => {
      if (method === 'POST' && path === '/register') {
        registerCalls += 1;
        return registerCalls === 1
          ? hs.json(200, { user_id: RA, access_token: 'stray' })
          : hs.json(400, { errcode: 'M_USER_IN_USE' });
      }
      if (method === 'GET' && path === '/devices') {
        devicesCalls += 1;
        return hs.json(200, { devices: [] });
      }
      if (method === 'POST' && path === '/logout/all') {
        logoutCalls += 1;
        return logoutCalls <= 2 ? hs.json(500, {}) : hs.json(200, {});
      }
    });
    const [r1, r2] = await Promise.allSettled([
      sendAsRelayIdentity(post(ALICE, A, 'a', 'reg-1'), config, allow),
      sendAsRelayIdentity(post(ALICE, A, 'b', 'reg-2'), config, allow),
    ]);
    expect(r1.status).toBe('rejected');
    expect(r2.status).toBe('rejected');
    expect(devicesCalls).toBe(0);
    expect(logoutCalls).toBe(2);
    const r3 = await sendAsRelayIdentity(post(ALICE, A, 'c', 'reg-3'), config, allow);
    expect(r3.via).toBe('relay-identity');
    expect(devicesCalls).toBe(0);
    expect(logoutCalls).toBe(3);
  });

  it('propagates body-read timeout in hs() and fails closed on non-JSON 200 membership or register bodies', async () => {
    const { createServer } = await import('node:http');
    let mode: 'stall-member' | 'bad-json-member' | 'ok' = 'stall-member';
    const server = createServer((req, res) => {
      if (req.url?.startsWith('/_matrix/client/v3/rooms/') && req.url.includes('/state/m.room.member/')) {
        if (mode === 'stall-member') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.write('{"member');
          return; // stall body until client timeout
        }
        if (mode === 'bad-json-member') {
          res.writeHead(200, { 'Content-Type': 'text/html' });
          res.end('<html>bad</html>');
          return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ membership: 'join' }));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end('{}');
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const prevUrl = process.env.MATRIX_HS_URL;
    const addr = server.address() as { port: number };
    process.env.MATRIX_HS_URL = `http://127.0.0.1:${addr.port}`;
    try {
      const quick = { ...config, homeserverTimeoutMs: 60 };
      await expect(removeRelayIdentityFromRoom(ALICE, ROOM, quick)).rejects.toMatchObject({
        kind: 'unreachable',
        step: 'membership',
      });
      mode = 'bad-json-member';
      await expect(removeRelayIdentityFromRoom(ALICE, ROOM, quick)).rejects.toMatchObject({
        kind: 'refused',
        step: 'membership',
      });
      mode = 'ok';
      expect(await removeRelayIdentityFromRoom(ALICE, ROOM, quick)).toMatchObject({ kicked: true });
    } finally {
      process.env.MATRIX_HS_URL = prevUrl;
      server.closeAllConnections?.();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('bot-original edits/redactions obey lockRoom, ban, mute, and mayJoin; rejects state/cross-room originals', async () => {
    const { hs, room } = setup();
    const edit = (webId: string, actor: string, target: string, txnId: string) =>
      post(webId, actor, '* new', txnId, {
        content: {
          msgtype: 'm.text',
          body: '* new',
          'm.new_content': { msgtype: 'm.text', body: 'new' },
          'm.relates_to': { rel_type: 'm.replace', event_id: target },
          [ACTOR]: { id: actor },
        },
      });
    const redact = (webId: string, target: string, txnId: string) =>
      post(webId, '', '', txnId, { eventType: 'm.room.redaction', content: { redacts: target, reason: 'oops' } });
    const old = hs.botPost(ROOM, { body: 'old', [ACTOR]: { id: A } });
    // Locked room
    room.levels.events_default = 100;
    await expect(sendAsRelayIdentity(edit(ALICE, A, old, 'bo-1'), config, allow)).rejects.toMatchObject({ kind: 'forbidden' });
    await expect(sendAsRelayIdentity(redact(ALICE, old, 'bo-2'), config, allow)).rejects.toMatchObject({ kind: 'forbidden' });
    room.levels.events_default = 50;
    // Denied mayJoin
    await expect(sendAsRelayIdentity(edit(ALICE, A, old, 'bo-3'), config, { mayJoin: () => false })).rejects.toMatchObject({ kind: 'forbidden' });
    // Banned RA
    room.members.set(RA, 'ban');
    await expect(sendAsRelayIdentity(edit(ALICE, A, old, 'bo-4'), config, allow)).rejects.toMatchObject({ kind: 'forbidden' });
    // Muted RA
    room.members.set(RA, 'leave');
    room.levels.users[RA] = 0;
    await expect(sendAsRelayIdentity(edit(ALICE, A, old, 'bo-5'), config, allow)).rejects.toMatchObject({ kind: 'forbidden' });
    // Control: unlocked, not banned/muted, mayJoin true
    delete room.levels.users[RA];
    expect((await sendAsRelayIdentity(edit(ALICE, A, old, 'bo-ok'), config, allow)).via).toBe('bot-original');

    // State event or cross-room event rejected as not-own-event
    hs.intercept(({ method, path }) => {
      if (method === 'GET' && path.endsWith('/event/%24state1')) {
        return hs.json(200, { event_id: '$state1', room_id: ROOM, sender: BOT, state_key: '', content: { [ACTOR]: { id: A } } });
      }
      if (method === 'GET' && path.endsWith('/event/%24otherroom')) {
        return hs.json(200, { event_id: '$otherroom', room_id: '!other:chat.example.org', sender: BOT, content: { [ACTOR]: { id: A } } });
      }
    });
    await expect(sendAsRelayIdentity(redact(ALICE, '$state1', 'st-1'), config, allow)).rejects.toMatchObject({ kind: 'not-own-event' });
    await expect(sendAsRelayIdentity(redact(ALICE, '$otherroom', 'xr-1'), config, allow)).rejects.toMatchObject({ kind: 'not-own-event' });
  });

  it('levelNeed ceiling blocks explicit sensitive state, invite > users_default, and notifications.room levels', async () => {
    const { room } = setup({ events: { 'm.room.power_levels': 100, 'm.room.join_rules': 50 } });
    await expect(sendAsRelayIdentity(post(ALICE, A, 'x', 'c-1'), config, allow)).rejects.toMatchObject({ kind: 'forbidden' });
    delete room.levels.events['m.room.join_rules'];
    room.levels.invite = 50;
    await expect(sendAsRelayIdentity(post(ALICE, A, 'x', 'c-2'), config, allow)).rejects.toMatchObject({ kind: 'forbidden' });
    room.levels.invite = 100;
    room.levels.notifications = { room: 50 };
    await expect(sendAsRelayIdentity(post(ALICE, A, 'x', 'c-3'), config, allow)).rejects.toMatchObject({ kind: 'forbidden' });
    room.levels.notifications = { room: 100 };
    expect((await sendAsRelayIdentity(post(ALICE, A, 'x', 'c-ok'), config, allow)).via).toBe('relay-identity');
  });

  it('inFlight coalescing still invokes a second caller’s stricter mayJoin, and denied mayJoin skips displayName', async () => {
    const { hs } = setup();
    let release!: () => void;
    let enteredResolve!: () => void;
    const entered = new Promise<void>((resolve) => { enteredResolve = resolve; });
    const first = sendAsRelayIdentity(post(ALICE, A, 'x', 'coal-1'), config, {
      mayJoin: () => {
        enteredResolve();
        return new Promise<boolean>((resolve) => { release = () => resolve(true); });
      },
    });
    await entered;
    let denied = 0;
    const second = sendAsRelayIdentity(post(ALICE, A, 'x', 'coal-1'), config, {
      mayJoin: () => {
        denied += 1;
        return false;
      },
    });
    release();
    const [ok, bad] = await Promise.allSettled([first, second]);
    expect(ok.status).toBe('fulfilled');
    expect(bad.status).toBe('rejected');
    expect(denied).toBe(1);

    resetRelayIdentityCachesForTests();
    const s2 = setup();
    await expect(
      sendAsRelayIdentity(post(ALICE, A, 'x', 'dn-1', { displayName: 'BlockedName' }), config, { mayJoin: () => false }),
    ).rejects.toMatchObject({ kind: 'forbidden' });
    expect(s2.hs.displayNames.get(RA)).toBeUndefined();
    expect(hs.registered.has(RA)).toBe(true);
  });

  it('hashes bot-sent txnId over 255 chars and falls back to bot-room-full on concurrent 413', async () => {
    const { hs } = setup({ users: Object.fromEntries(Array.from({ length: 560 }, (_, i) => [`@p_r_u${String(i).padStart(25, 'a')}:${SERVER}`, 50])) });
    const longTxn = 't'.repeat(255);
    const res = await sendAsRelayIdentity(post(ALICE, A, 'hi', longTxn), config, allow);
    expect(res.via).toBe('bot-room-full');
    const sendReq = hs.requests.find((r) => r.method === 'PUT' && r.path.includes('/send/'));
    const sentTxn = decodeURIComponent(sendReq!.path.split('/').pop()!);
    expect(sentTxn.length).toBeLessThanOrEqual(255);
  });

  it('handles deep JSON iteratively, checks bytes before JSON.parse, separates botTxnId domains, and validates serverName/404/invite/sensitive events', async () => {
    const { createHash } = await import('node:crypto');
    const { hs } = setup();

    // Iterative canonicalJson handles depth 4,000 (~8 KB) without RangeError.
    hs.intercept(({ method, path }) => {
      if (method === 'PUT' && path.includes('/send/')) return hs.json(200, { event_id: '$deep' });
    });
    let nested: Record<string, unknown> = { leaf: 1 };
    for (let i = 0; i < 4000; i++) nested = { a: nested };
    const deep = await sendAsRelayIdentity(
      { ...post(ALICE, A, 'deep', 'deep-txn'), content: { msgtype: 'm.text', body: 'deep', [ACTOR]: { id: A }, nested } },
      config,
      allow,
    );
    expect(deep).toMatchObject({ eventId: '$deep', via: 'relay-identity' });

    // Oversized content is rejected before JSON.parse is called.
    const parseSpy = vi.spyOn(JSON, 'parse');
    await expect(
      sendAsRelayIdentity(post(ALICE, A, 'x'.repeat(70_000), 'big-txn'), config, allow),
    ).rejects.toMatchObject({ kind: 'invalid' });
    expect(parseSpy).not.toHaveBeenCalled();
    parseSpy.mockRestore();

    // Invalid serverName throws MatrixRelayIdentityError('invalid').
    await expect(
      sendAsRelayIdentity(post(ALICE, A, 'hi', 'bad-srv'), { ...config, serverName: 'chat/evil' }, allow),
    ).rejects.toMatchObject({ kind: 'invalid' });

    // Non-M_NOT_FOUND 404 on original event throws refused (not not-own-event).
    const redact = (webId: string, target: string, txnId: string) =>
      post(webId, '', '', txnId, { eventType: 'm.room.redaction', content: { redacts: target, reason: 'oops' } });
    hs.intercept(({ method, path }) => {
      if (method === 'GET' && path.endsWith('/event/$html404')) return new Response('not found', { status: 404 });
    });
    await expect(sendAsRelayIdentity(redact(ALICE, '$html404', 'nf-1'), config, allow)).rejects.toMatchObject({
      kind: 'refused',
      status: 404,
      step: 'original',
    });

    // Domain separation: 219-char txnId and its SHA-256 hex never collide on bot-room-full.
    resetRelayIdentityCachesForTests();
    const full = setup({ users: Object.fromEntries(Array.from({ length: 560 }, (_, i) => [`@p_r_u${String(i).padStart(25, 'a')}:${SERVER}`, 50])) });
    const long219 = 'a'.repeat(219);
    const hexSha = createHash('sha256').update(long219).digest('hex');
    const r1 = await sendAsRelayIdentity(post(ALICE, A, 'first', long219), config, allow);
    const r2 = await sendAsRelayIdentity(post(ALICE, A, 'second', hexSha), config, allow);
    expect(r1.via).toBe('bot-room-full');
    expect(r2.via).toBe('bot-room-full');
    expect(r2.eventId).not.toBe(r1.eventId);
    expect(full.room.events).toHaveLength(2);
    // Percent-heavy txnId exceeding URL-encoded 255 bytes is hashed.
    await sendAsRelayIdentity(post(ALICE, A, 'pct', '%'.repeat(100)), config, allow);
    const pctSend = full.hs.requests.filter((r) => r.method === 'PUT' && r.path.includes('/send/')).pop()!;
    expect(decodeURIComponent(pctSend.path.split('/').pop()!).length).toBeLessThanOrEqual(255);

    // Explicit invite: 0 when users_default: -1 succeeds (matches omitted invite); sensitive events block sendLevel 50.
    resetRelayIdentityCachesForTests();
    const s3 = setup({ users_default: -1, events_default: 0, invite: 0 });
    expect((await sendAsRelayIdentity(post(ALICE, A, 'inv0', 'inv-0'), config, { ...allow, sendLevel: 0 })).via).toBe('relay-identity');
    for (const evType of ['m.room.third_party_invite', 'm.space.child', 'm.policy.rule.user', 'm.policy.rule.room', 'm.policy.rule.server']) {
      resetRelayIdentityCachesForTests();
      setup({ events: { 'm.room.power_levels': 100, [evType]: 50 } });
      await expect(sendAsRelayIdentity(post(ALICE, A, 'sens', `s-${evType}`), config, allow)).rejects.toMatchObject({ kind: 'forbidden' });
    }
    expect(s3.room.levels.invite).toBe(0);
    expect(s3.room.events).toHaveLength(1);
  });

  it('lets listed RA raise past 30KB users cap, propagates givingUp 413, guards parseLevels restore, tracks needsLogout on devices/non-2xx, and unpoisons inFlight', async () => {
    // Listed RA raising 60 -> 100 (1 extra byte) succeeds in >30KB users map while within MAX_EVENT_BYTES.
    const filler: Record<string, number> = { [RA]: 60 };
    let i = 0;
    while (new TextEncoder().encode(JSON.stringify(filler)).byteLength < 30_100) {
      filler[`@p_r_f${String(i++).padStart(25, 'b')}:${SERVER}`] = 50;
    }
    const { room: bigRoom } = setup({
      users: filler,
      events_default: 100,
      state_default: 150,
      redact: 150,
      kick: 150,
      ban: 150,
      invite: 150,
      events: { 'm.room.power_levels': 150 },
      notifications: { room: 150 },
    });
    expect((await sendAsRelayIdentity(post(ALICE, A, 'raise', 'raise-1'), config, allow)).via).toBe('relay-identity');
    expect(bigRoom.levels.users[RA]).toBe(100);

    // givingUp restore write returning 413 is NOT swallowed into bot-room-full.
    resetRelayIdentityCachesForTests();
    const sGive = setup();
    let puts = 0;
    sGive.hs.intercept(({ method, path, body }) => {
      if (method === 'PUT' && path === `/rooms/${ROOM}/state/m.room.power_levels/`) {
        puts += 1;
        if (puts === 4) return sGive.hs.json(413, { errcode: 'M_TOO_LARGE' });
        const prev = { ...sGive.room.levels, [`c${puts}`]: puts };
        const evId = `$pl_${puts}`;
        sGive.room.levels = structuredClone(body as Record<string, unknown>);
        sGive.hs.intercept((r2) => {
          if (r2.method === 'GET' && r2.path.endsWith(`/event/${evId}`)) {
            return sGive.hs.json(200, { event_id: evId, sender: BOT, type: 'm.room.power_levels', state_key: '', content: body, unsigned: { prev_content: prev } });
          }
        });
        return sGive.hs.json(200, { event_id: evId });
      }
    });
    await expect(sendAsRelayIdentity(post(ALICE, A, 'g', 'give-413'), config, allow)).rejects.toMatchObject({
      kind: 'refused',
      status: 413,
      step: 'levels-write',
    });

    // parseLevels throw does not clobber concurrent M2 and throws step: 'levels-write' without status 200.
    resetRelayIdentityCachesForTests();
    const sPl = setup();
    let plPuts = 0;
    const origLevels = structuredClone(sPl.room.levels);
    sPl.hs.intercept(({ method, path, body }) => {
      if (method === 'PUT' && path === `/rooms/${ROOM}/state/m.room.power_levels/`) {
        plPuts += 1;
        const m1 = { ...origLevels, events_default: 'oops' };
        sPl.room.levels = { ...origLevels, events_default: 50, concurrentM2: true };
        sPl.hs.intercept((r2) => {
          if (r2.method === 'GET' && r2.path.endsWith('/event/$pl_race')) {
            return sPl.hs.json(200, { event_id: '$pl_race', sender: BOT, type: 'm.room.power_levels', state_key: '', content: body, unsigned: { prev_content: m1 } });
          }
        });
        return sPl.hs.json(200, { event_id: '$pl_race' });
      }
    });
    await expect(sendAsRelayIdentity(post(ALICE, A, 'r', 'pl-race'), config, allow)).rejects.toMatchObject({
      kind: 'refused',
      step: 'levels-write',
      status: undefined,
    });
    expect(plPuts).toBe(1);
    expect((sPl.room.levels as Record<string, unknown>).concurrentM2).toBe(true);

    // M_USER_IN_USE + /devices non-empty + /logout/all fails marks needsLogout; non-2xx /register leaking token logs out.
    resetRelayIdentityCachesForTests();
    const sReg = setup();
    let regCount = 0;
    let logoutCount = 0;
    let devCount = 0;
    sReg.hs.intercept(({ method, path }) => {
      if (method === 'POST' && path === '/register') {
        regCount += 1;
        return regCount === 1
          ? sReg.hs.json(400, { errcode: 'M_USER_IN_USE' })
          : sReg.hs.json(400, { errcode: 'M_USER_IN_USE', access_token: 'leak' });
      }
      if (method === 'GET' && path === '/devices') {
        devCount += 1;
        return sReg.hs.json(200, { devices: [{ device_id: 'STALE' }] });
      }
      if (method === 'POST' && path === '/logout/all') {
        logoutCount += 1;
        return logoutCount <= 2 ? sReg.hs.json(500, {}) : sReg.hs.json(200, {});
      }
    });
    await expect(sendAsRelayIdentity(post(ALICE, A, '1', 'nl-1'), config, allow)).rejects.toMatchObject({ step: 'register' });
    await expect(sendAsRelayIdentity(post(ALICE, A, '2', 'nl-2'), config, allow)).rejects.toMatchObject({ step: 'register' });
    expect(devCount).toBe(1);
    expect(logoutCount).toBe(2);
    expect((await sendAsRelayIdentity(post(ALICE, A, '3', 'nl-3'), config, allow)).via).toBe('relay-identity');
    expect(devCount).toBe(1);

    // inFlight: mutable mayJoin drift, sendLevel mismatch, and unpoisoned Call 2 when Call 1 rejects forbidden.
    resetRelayIdentityCachesForTests();
    setup();
    let allowed = false;
    let release!: () => void;
    let enteredResolve!: () => void;
    const entered = new Promise<void>((r) => { enteredResolve = r; });
    const sharedMayJoin = vi.fn(() => {
      const snap = allowed;
      enteredResolve();
      return snap ? Promise.resolve(true) : new Promise<boolean>((r) => { release = () => r(false); });
    });
    const p1 = sendAsRelayIdentity(post(ALICE, A, 'same', 'inf-1'), config, { mayJoin: sharedMayJoin });
    await entered;
    allowed = true;
    const p2 = sendAsRelayIdentity(post(ALICE, A, 'same', 'inf-1'), config, { mayJoin: sharedMayJoin });
    await new Promise((r) => setTimeout(r, 10));
    release();
    const [r1, r2] = await Promise.allSettled([p1, p2]);
    expect(r1.status).toBe('rejected');
    expect(r2.status).toBe('fulfilled');

    resetRelayIdentityCachesForTests();
    setup({ events_default: 50, events: { 'm.room.power_levels': 100 } });
    let releaseLvl!: () => void;
    let enteredLvl!: () => void;
    const lvlReady = new Promise<void>((r) => { enteredLvl = r; });
    const l1 = sendAsRelayIdentity(post(ALICE, A, 'same', 'inf-lvl'), config, {
      mayJoin: () => {
        enteredLvl();
        return new Promise<boolean>((r) => { releaseLvl = () => r(true); });
      },
      sendLevel: 100,
    });
    await lvlReady;
    const l2 = sendAsRelayIdentity(post(ALICE, A, 'same', 'inf-lvl'), config, { mayJoin: () => true, sendLevel: 50 });
    await new Promise((r) => setTimeout(r, 10));
    releaseLvl();
    const [lr1, lr2] = await Promise.allSettled([l1, l2]);
    expect(lr1.status).toBe('rejected');
    expect(lr2.status).toBe('fulfilled');
  });

  it('propagates 413 on attempt > 1 replacing writes and enforces ban/mute/lock/mayJoin on cached bot-room-full retries', async () => {
    // Attempt 1 lands over M1; Attempt 2 (replacing) returning 413 must NOT fall back to bot-room-full.
    for (const mode of ['ready', 'full', 'write'] as const) {
      resetRelayIdentityCachesForTests();
      const s = setup();
      let puts = 0;
      const origLevels = structuredClone(s.room.levels);
      const mallory = `@p_r_mallory${'a'.repeat(19)}:${SERVER}`;
      s.hs.intercept(({ method, path, body }) => {
        if (method === 'PUT' && path === `/rooms/${ROOM}/state/m.room.power_levels/`) {
          puts += 1;
          if (puts === 1) {
            const m1 = structuredClone(origLevels) as Record<string, any>;
            m1.users = { ...m1.users, [mallory]: 0 };
            if (mode === 'ready') m1.users[RA] = 60;
            if (mode === 'full') {
              let i = 0;
              while (new TextEncoder().encode(JSON.stringify(m1.users)).byteLength < 30_100) {
                m1.users[`@p_r_g${String(i++).padStart(25, 'c')}:${SERVER}`] = 50;
              }
            }
            s.room.levels = structuredClone(body as Record<string, unknown>);
            s.hs.intercept((r2) => {
              if (r2.method === 'GET' && r2.path.endsWith('/event/$pl_m1')) {
                return s.hs.json(200, { event_id: '$pl_m1', sender: BOT, type: 'm.room.power_levels', state_key: '', content: body, unsigned: { prev_content: m1 } });
              }
            });
            return s.hs.json(200, { event_id: '$pl_m1' });
          }
          return s.hs.json(413, { errcode: 'M_TOO_LARGE' });
        }
      });
      await expect(sendAsRelayIdentity(post(ALICE, A, 'x', `rep-413-${mode}`), config, allow)).rejects.toMatchObject({
        kind: 'refused',
        status: 413,
        step: 'levels-write',
      });
      expect(s.room.events).toHaveLength(0);
    }

    // Positive control: Attempt 1 returning 413 still falls back cleanly to bot-room-full.
    resetRelayIdentityCachesForTests();
    const sFirst = setup();
    sFirst.hs.intercept(({ method, path }) => {
      if (method === 'PUT' && path === `/rooms/${ROOM}/state/m.room.power_levels/`) {
        return sFirst.hs.json(413, { errcode: 'M_TOO_LARGE' });
      }
    });
    expect((await sendAsRelayIdentity(post(ALICE, A, 'ok', 'first-413'), config, allow)).via).toBe('bot-room-full');

    // Cached bot-room-full retry enforces ban, mute, lock, and mayJoin (positive control: allowed retry succeeds).
    resetRelayIdentityCachesForTests();
    const crowded = Object.fromEntries(Array.from({ length: 560 }, (_, i) => [`@p_r_u${String(i).padStart(25, 'd')}:${SERVER}`, 50]));
    const sRetry = setup({ users: crowded });
    let failSend = true;
    sRetry.hs.intercept(({ method, path }) => {
      if (failSend && method === 'PUT' && path.includes('/send/')) return sRetry.hs.json(500, { errcode: 'M_UNKNOWN' });
    });
    await expect(sendAsRelayIdentity(post(ALICE, A, 'retry-me', 'brf-1'), config, allow)).rejects.toMatchObject({
      kind: 'refused',
      step: 'send',
    });
    failSend = false;
    await expect(sendAsRelayIdentity(post(ALICE, A, 'retry-me', 'brf-1'), config, { mayJoin: () => false })).rejects.toMatchObject({
      kind: 'forbidden',
    });
    sRetry.room.members.set(RA, 'ban');
    await expect(sendAsRelayIdentity(post(ALICE, A, 'retry-me', 'brf-1'), config, allow)).rejects.toMatchObject({
      kind: 'forbidden',
    });
    sRetry.room.members.set(RA, 'leave');
    sRetry.room.levels.users[RA] = -1;
    await expect(sendAsRelayIdentity(post(ALICE, A, 'retry-me', 'brf-1'), config, allow)).rejects.toMatchObject({
      kind: 'forbidden',
    });
    delete sRetry.room.levels.users[RA];
    sRetry.room.levels.events_default = 100;
    await expect(sendAsRelayIdentity(post(ALICE, A, 'retry-me', 'brf-1'), config, allow)).rejects.toMatchObject({
      kind: 'forbidden',
    });
    expect(sRetry.room.events).toHaveLength(0);
    sRetry.room.levels.events_default = 50;
    expect((await sendAsRelayIdentity(post(ALICE, A, 'retry-me', 'brf-1'), config, allow)).via).toBe('bot-room-full');
    expect(sRetry.room.events).toHaveLength(1);
  });
});
