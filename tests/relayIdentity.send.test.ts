import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  matrixMxidFor,
  MatrixRelayIdentityError,
  relayMxidFor,
  sendAsRelayIdentity,
  type MatrixBridgeConfig,
  type MatrixRelayIdentitySend,
} from '../src/backend/index.js';
import { resetRelayIdentityCachesForTests } from '../src/backend/relay.js';
import { AS_TOKEN, BOT, relayHomeserver, SERVER, type Fault } from './relayFakeHomeserver.js';

const ALICE = 'https://alice.example.org/profile/card#me';
const BOB = 'https://bob.example.org/profile/card#me';
const ROOM = '!moderated:chat.example.org';
const ACTOR = 'cm.linked.actor';

const config: MatrixBridgeConfig = {
  serverName: SERVER,
  registrationPath: 'tests/nonexistent-registration-relay.yaml',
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
    const result = await sendAsRelayIdentity(post(ALICE, A, 'hello', 't1', { displayName: 'Alice' }), config);
    expect(result).toEqual({ eventId: expect.any(String), sender: RA, via: 'relay-identity' });
    expect(room.events).toEqual([{ event_id: result.eventId, sender: RA, type: 'm.room.message', content: post(ALICE, A, 'hello', 't1').content }]);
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
    await sendAsRelayIdentity(post(ALICE, A, 'one', 't1', { displayName: 'Alice' }), config);
    const before = hs.requests.length;
    const second = await sendAsRelayIdentity(post(ALICE, A, 'two', 't2', { displayName: 'Alice' }), config);
    expect(second.via).toBe('relay-identity');
    expect(hs.requests.slice(before).map((r) => `${r.method} ${r.path.split('/').slice(0, 4).join('/')}`)).toEqual([
      `PUT /rooms/${ROOM}/send`,
    ]);
  });

  it('an account already registered (M_USER_IN_USE) and an existing invite are fine', async () => {
    const { hs, room } = setup();
    hs.registered.add(RA);
    room.members.set(RA, 'invite');
    expect((await sendAsRelayIdentity(post(ALICE, A, 'x', 't1'), config)).sender).toBe(RA);
    expect(hs.requests.some((r) => r.path.endsWith('/invite'))).toBe(false);
  });

  it('a homeserver that ignores inhibit_login has that login ended; if it cannot be, nothing is sent', async () => {
    const { hs, room } = setup();
    hs.intercept(({ path, body }) => (path === '/register' ? hs.json(200, { user_id: `@${body.username}:${SERVER}`, access_token: 'leaked' }) : undefined));
    await sendAsRelayIdentity(post(ALICE, A, 'x', 't1'), config);
    expect(hs.requests.filter((r) => r.path === '/logout')).toHaveLength(1);

    resetRelayIdentityCachesForTests();
    const { hs: hs2, room: room2 } = setup();
    hs2.intercept(({ path, body }) => (path === '/register' ? hs2.json(200, { user_id: `@${body.username}:${SERVER}`, access_token: 'leaked' }) : undefined));
    hs2.intercept(({ path }) => (path === '/logout' ? hs2.json(500, {}) : undefined));
    await expect(sendAsRelayIdentity(post(ALICE, A, 'x', 't1'), config)).rejects.toMatchObject({ kind: 'refused', step: 'register' });
    expect(room2.events).toEqual([]);
    expect(room.events).toHaveLength(1);
  });

  it('display name: set when given and changed, and a failure never blocks the post', async () => {
    const { hs } = setup();
    hs.intercept(({ path }) => (path.endsWith('/displayname') ? hs.json(500, {}) : undefined));
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    expect((await sendAsRelayIdentity(post(ALICE, A, 'x', 't1', { displayName: 'Alice' }), config)).via).toBe('relay-identity');
    expect(hs.displayNames.get(RA)).toBeUndefined();
  });

  it('works on a homeserver whose levels have no users map, and in a room where everyone may send', async () => {
    const { room } = setup({ users: undefined });
    delete room.levels.users;
    await sendAsRelayIdentity(post(ALICE, A, 'x', 't1'), config);
    expect(room.levels.users).toEqual({ [RA]: 50 });

    resetRelayIdentityCachesForTests();
    const open = setup({ events_default: 0, state_default: 50 });
    await sendAsRelayIdentity(post(ALICE, A, 'x', 't1'), config);
    expect(open.room.levels.users).toEqual({}); // no entry needed
    expect(open.room.events[0]!.sender).toBe(RA);
  });

  it('honours an explicit sendLevel, and refuses one that would let it change state', async () => {
    const { room } = setup();
    await sendAsRelayIdentity(post(ALICE, A, 'x', 't1'), config, { sendLevel: 60 });
    expect(room.levels.users[RA]).toBe(60);

    resetRelayIdentityCachesForTests();
    const second = setup();
    await expect(sendAsRelayIdentity(post(ALICE, A, 'x', 't1'), config, { sendLevel: 100 })).rejects.toMatchObject({ kind: 'forbidden' });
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
      await expect(sendAsRelayIdentity({ ...post(ALICE, A, 'x', 't1'), ...change }, config)).rejects.toMatchObject({ kind: 'invalid' });
      expect(hs.fetchMock).not.toHaveBeenCalled();
    });
  }

  it("a stamp naming someone else's main id is invalid; the person's own, or a host id, is fine", async () => {
    const { hs, room } = setup();
    await expect(sendAsRelayIdentity(post(ALICE, B, 'x', 't1'), config)).rejects.toMatchObject({ kind: 'invalid' });
    await expect(sendAsRelayIdentity(post(ALICE, RB, 'x', 't1'), config)).rejects.toMatchObject({ kind: 'invalid' });
    expect(hs.requests).toEqual([]);
    await sendAsRelayIdentity(post(ALICE, A, 'x', 't2'), config);
    await sendAsRelayIdentity(post(ALICE, 'alice-app-id', 'x', 't3'), config);
    expect(room.events.map((e) => e.sender)).toEqual([RA, RA]);
  });

  it('not-configured without an as_token', async () => {
    vi.stubEnv('MATRIX_AS_TOKEN', '');
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    await expect(
      sendAsRelayIdentity(post(ALICE, A, 'x', 't1'), { ...config, registrationPath: 'tests/nonexistent-relay-2.yaml' }),
    ).rejects.toMatchObject({ kind: 'not-configured' });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('the custom stamp field is the one required', async () => {
    setup();
    await expect(sendAsRelayIdentity(post(ALICE, A, 'x', 't1'), config, { actorContentField: 'org.example.actor' })).rejects.toMatchObject({ kind: 'invalid' });
    const ok = await sendAsRelayIdentity(
      { ...post(ALICE, A, 'x', 't2'), content: { body: 'x', 'org.example.actor': { id: A } } },
      config,
      { actorContentField: 'org.example.actor' },
    );
    expect(ok.via).toBe('relay-identity');
  });
});

describe('failure sweep: every network step of a first post, every fault', () => {
  // register, displayname, membership read, levels read, levels write, levels write read-back, invite, join, send.
  const STEPS = 9;
  const faults: Fault[] = ['500', 'throw', 'applied-500', 'applied-throw'];
  for (const restart of [false, true]) {
    for (let step = 1; step <= STEPS; step++) {
      for (const kind of faults) {
        it(`step ${step}, ${kind}${restart ? ', process restarted before the retry' : ''}: never the wrong sender; the retry sends exactly once`, async () => {
          const { hs, room } = setup();
          hs.fault(step, kind);
          const first = await sendAsRelayIdentity(post(ALICE, A, 'hello', 'txn-1', { displayName: 'Alice' }), config).then(
            (result) => ({ result }),
            (error: unknown) => ({ error }),
          );
          if ('error' in first) {
            expect(first.error).toBeInstanceOf(MatrixRelayIdentityError);
            expect(['unreachable', 'refused']).toContain((first.error as MatrixRelayIdentityError).kind);
          } else {
            // Only the cosmetic display name may fail without failing the post.
            expect(step).toBe(2);
          }
          expect(room.events.every((e) => e.sender === RA)).toBe(true);
          if (restart) resetRelayIdentityCachesForTests();
          const retry = await sendAsRelayIdentity(post(ALICE, A, 'hello', 'txn-1', { displayName: 'Alice' }), config);
          expect(retry.sender).toBe(RA);
          expect(room.events).toEqual([expect.objectContaining({ event_id: retry.eventId, sender: RA })]);
          expect(room.levels.users).toEqual({ [RA]: 50 });
          expect(room.members.get(RA)).toBe('join');
          if ('result' in first) expect(first.result.eventId).toBe(retry.eventId);
        });
      }
    }
  }

  it('control: the sweep covers every step (nine calls on a first post)', async () => {
    const { hs } = setup();
    await sendAsRelayIdentity(post(ALICE, A, 'hello', 'txn-1', { displayName: 'Alice' }), config);
    expect(hs.requests.map((r) => `${r.method} ${r.path.replace(ROOM, 'ROOM').replace(RA, 'RA').replace(/\/[^/]+$/, '/…')}`)).toEqual([
      'POST /…',
      'PUT /profile/RA/…',
      'GET /rooms/ROOM/state/m.room.member/…',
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
  it('a repeated call returns the same event and calls nothing', async () => {
    const { hs, room } = setup();
    const one = await sendAsRelayIdentity(post(ALICE, A, 'x', 't1'), config);
    const before = hs.requests.length;
    expect(await sendAsRelayIdentity(post(ALICE, A, 'x', 't1'), config)).toEqual(one);
    expect(hs.requests.length).toBe(before);
    expect(room.events).toHaveLength(1);
  });

  it('concurrent calls with one txnId send once', async () => {
    const { room } = setup();
    const results = await Promise.all([1, 2, 3].map(() => sendAsRelayIdentity(post(ALICE, A, 'x', 't1'), config)));
    expect(new Set(results.map((r) => r.eventId)).size).toBe(1);
    expect(room.events).toHaveLength(1);
  });

  it('control: different txnIds are different events', async () => {
    const { room } = setup();
    await sendAsRelayIdentity(post(ALICE, A, 'x', 't1'), config);
    await sendAsRelayIdentity(post(ALICE, A, 'x', 't2'), config);
    expect(room.events).toHaveLength(2);
  });
});

describe('concurrent first posts in one room', () => {
  it('two people posting at once both keep their level entry', async () => {
    for (let round = 0; round < 20; round++) {
      resetRelayIdentityCachesForTests();
      const { room } = setup();
      const [a, b] = await Promise.all([
        sendAsRelayIdentity(post(ALICE, A, 'a', `ta${round}`), config),
        sendAsRelayIdentity(post(BOB, B, 'b', `tb${round}`), config),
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
      sendAsRelayIdentity(post(ALICE, A, 'a', 't1'), config),
      sendAsRelayIdentity(post(ALICE, A, 'b', 't2'), config),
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
    const result = await sendAsRelayIdentity(post(ALICE, A, 'x', 't1'), config);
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
    expect((await sendAsRelayIdentity(post(ALICE, A, 'x', 't1'), config)).via).toBe('relay-identity');
    expect(room.levels.users[RA]).toBe(50);
  });

  it('a relay identity already listed still posts as itself in a full room', async () => {
    const users = { ...crowded(), [RA]: 50 };
    const { room } = setup({ users });
    room.members.set(RA, 'join');
    expect((await sendAsRelayIdentity(post(ALICE, A, 'x', 't1'), config)).via).toBe('relay-identity');
  });

  it('a retry of a relay-identity send whose answer was lost returns the landed event, even if the levels changed since', async () => {
    const { hs, room } = setup();
    hs.fault(8, 'applied-throw'); // the send lands, its answer is lost
    await expect(sendAsRelayIdentity(post(ALICE, A, 'x', 't1'), config)).rejects.toMatchObject({ kind: 'unreachable' });
    room.levels.users = crowded();
    const retry = await sendAsRelayIdentity(post(ALICE, A, 'x', 't1'), config);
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
    await expect(sendAsRelayIdentity(post(ALICE, A, 'x', 't1'), config)).rejects.toMatchObject({ kind: 'forbidden', step: 'send' });
    await expect(sendAsRelayIdentity(post(ALICE, A, 'x', 't1'), config)).rejects.toMatchObject({ kind: 'room-full' });
    expect(room.events).toEqual([]);
    // Control: a new post (another txnId) does fall back to the bot.
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    expect((await sendAsRelayIdentity(post(ALICE, A, 'y', 't2'), config)).via).toBe('bot-room-full');
  });

  it('the whole levels event is sized, not just users: a configured limit past what the homeserver holds still falls back, never a 413', async () => {
    const users = Object.fromEntries(Array.from({ length: 1100 }, (_, i) => [`@p_r_${String(i).padStart(26, 'a')}:${SERVER}`, 50]));
    const { hs, room } = setup({ users });
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const result = await sendAsRelayIdentity(post(ALICE, A, 'x', 't1'), { ...config, relayIdentityUsersLimitBytes: 70_000 });
    expect(result.via).toBe('bot-room-full');
    expect(hs.requests.some((r) => r.method === 'PUT' && r.path.includes('power_levels'))).toBe(false);
    expect(room.events.map((e) => e.sender)).toEqual([BOT]);
  });

  it('a large events map counts: users under the limit but the event too big falls back (control: a small events map adds)', async () => {
    const users = Object.fromEntries(Array.from({ length: 540 }, (_, i) => [`@p_r_${String(i).padStart(26, 'a')}:${SERVER}`, 50]));
    const events = Object.fromEntries(Array.from({ length: 120 }, (_, i) => [`org.example.custom.event.type.${i}`, 50]));
    const big = setup({ users, events });
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    expect((await sendAsRelayIdentity(post(ALICE, A, 'x', 't1'), config)).via).toBe('bot-room-full');
    expect(big.room.levels.users[RA]).toBeUndefined();

    resetRelayIdentityCachesForTests();
    const small = setup({ users });
    expect((await sendAsRelayIdentity(post(ALICE, A, 'x', 't1'), config)).via).toBe('relay-identity');
  });

  it('an invalid limit is refused before any call', async () => {
    const { hs } = setup();
    await expect(sendAsRelayIdentity(post(ALICE, A, 'x', 't1'), { ...config, relayIdentityUsersLimitBytes: 0 })).rejects.toMatchObject({ kind: 'invalid' });
    expect(hs.requests).toEqual([]);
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
    const original = await sendAsRelayIdentity(post(ALICE, A, 'old', 't1'), config);
    const edited = await sendAsRelayIdentity(edit(ALICE, A, original.eventId, 't2'), config);
    expect(edited).toMatchObject({ sender: RA, via: 'relay-identity' });
    const redacted = await sendAsRelayIdentity(redact(ALICE, original.eventId, 't3'), config);
    expect(redacted).toMatchObject({ sender: RA, via: 'relay-identity' });
    expect(room.events.at(-1)).toMatchObject({ sender: RA, type: 'm.room.redaction', redacts: original.eventId, content: { reason: 'oops' } });
  });

  it("a bot-sent event (older history): edited and redacted by the bot", async () => {
    const { hs, room } = setup();
    const old = hs.botPost(ROOM, { body: 'old', [ACTOR]: { id: A } });
    expect(await sendAsRelayIdentity(edit(ALICE, A, old, 't1'), config)).toMatchObject({ sender: BOT, via: 'bot-original' });
    expect(await sendAsRelayIdentity(redact(ALICE, old, 't2'), config)).toMatchObject({ sender: BOT, via: 'bot-original' });
    expect(room.members.has(RA)).toBe(false); // nothing ensured for the bot path
    expect(room.events.slice(1).map((e) => e.sender)).toEqual([BOT, BOT]);
  });

  it("someone else's relay identity, a person's main id, or a missing event: not-own-event, nothing sent", async () => {
    const { hs, room } = setup();
    const bobs = await sendAsRelayIdentity(post(BOB, B, 'bob', 't0'), config);
    const direct = hs.directPost(ROOM, A, { body: 'direct' });
    for (const target of [bobs.eventId, direct, '$missing']) {
      const before = room.events.length;
      await expect(sendAsRelayIdentity(edit(ALICE, A, target, `e${target}`), config)).rejects.toMatchObject({ kind: 'not-own-event' });
      await expect(sendAsRelayIdentity(redact(ALICE, target, `r${target}`), config)).rejects.toMatchObject({ kind: 'not-own-event' });
      expect(room.events.length).toBe(before);
    }
  });

  it('the bot is recognised by its own id, not by shape: another bot-like sender is not-own-event', async () => {
    const { hs, room } = setup(undefined, { whoami: `@other:${SERVER}` });
    const old = hs.botPost(ROOM, { body: 'old', [ACTOR]: { id: A } });
    await expect(sendAsRelayIdentity(redact(ALICE, old, 't1'), config)).rejects.toMatchObject({ kind: 'not-own-event' });
    expect(room.events).toHaveLength(1);
  });

  it('an edit of a relay-identity event in a room whose levels are now full is room-full, not a bot edit', async () => {
    const { room } = setup();
    const original = await sendAsRelayIdentity(post(ALICE, A, 'old', 't1'), config);
    resetRelayIdentityCachesForTests();
    room.levels.users = Object.fromEntries(Array.from({ length: 600 }, (_, i) => [`@p_r_${String(i).padStart(26, 'a')}:${SERVER}`, 50]));
    await expect(sendAsRelayIdentity(edit(ALICE, A, original.eventId, 't2'), config)).rejects.toMatchObject({ kind: 'room-full' });
    expect(room.events).toHaveLength(1);
  });

  it('a failure reading the original sends nothing; the retry completes', async () => {
    const { hs, room } = setup();
    const original = await sendAsRelayIdentity(post(ALICE, A, 'old', 't1'), config);
    for (const kind of ['500', 'throw'] as Fault[]) {
      hs.fault(1, kind);
      await expect(sendAsRelayIdentity(edit(ALICE, A, original.eventId, 't2'), config)).rejects.toMatchObject({ step: 'original' });
      expect(room.events).toHaveLength(1);
    }
    expect((await sendAsRelayIdentity(edit(ALICE, A, original.eventId, 't2'), config)).sender).toBe(RA);
  });
});

describe('the relay identity may not send: forbidden, never the bot', () => {
  it('a locked room (events at 100)', async () => {
    const { room } = setup({ events_default: 100 });
    await expect(sendAsRelayIdentity(post(ALICE, A, 'x', 't1'), config, { sendLevel: 50 })).rejects.toMatchObject({ kind: 'forbidden' });
    expect(room.events).toEqual([]);
    expect(room.levels.users).toEqual({});
  });

  it('a room locked after the identity was ready: the cached path re-checks and refuses', async () => {
    const { room } = setup();
    await sendAsRelayIdentity(post(ALICE, A, 'x', 't1'), config);
    room.levels.events_default = 100;
    await expect(sendAsRelayIdentity(post(ALICE, A, 'y', 't2'), config, { sendLevel: 50 })).rejects.toMatchObject({ kind: 'forbidden' });
    expect(room.events.map((e) => e.sender)).toEqual([RA]);
  });

  it('a muted relay identity (an explicit entry below the send level) is never raised', async () => {
    const { room } = setup();
    room.levels.users = { [RA]: 0 };
    await expect(sendAsRelayIdentity(post(ALICE, A, 'x', 't1'), config)).rejects.toMatchObject({ kind: 'forbidden' });
    expect(room.levels.users).toEqual({ [RA]: 0 });
    expect(room.events).toEqual([]);
  });

  it('a banned relay identity', async () => {
    const { room } = setup();
    room.members.set(RA, 'ban');
    await expect(sendAsRelayIdentity(post(ALICE, A, 'x', 't1'), config)).rejects.toMatchObject({ kind: 'forbidden', step: 'membership' });
    expect(room.events).toEqual([]);
  });

  it('control: a level entry removed after it was cached is restored and the post goes as the relay identity', async () => {
    const { room } = setup();
    await sendAsRelayIdentity(post(ALICE, A, 'x', 't1'), config);
    room.levels.users = {};
    const again = await sendAsRelayIdentity(post(ALICE, A, 'y', 't2'), config);
    expect(again.via).toBe('relay-identity');
    expect(room.levels.users).toEqual({ [RA]: 50 });
    expect(room.events.map((e) => e.sender)).toEqual([RA, RA]);
  });

  it('a kicked relay identity is invited and joined again', async () => {
    const { room } = setup();
    await sendAsRelayIdentity(post(ALICE, A, 'x', 't1'), config);
    room.members.set(RA, 'leave');
    expect((await sendAsRelayIdentity(post(ALICE, A, 'y', 't2'), config)).sender).toBe(RA);
    expect(room.members.get(RA)).toBe('join');
  });
});

describe('server-side hiding (the point of it all)', () => {
  it('a person who ignores the author main id and relay identity receives nothing of theirs; a control person does', async () => {
    const { hs } = setup();
    await sendAsRelayIdentity(post(ALICE, A, 'hello', 't1'), config);
    const viewer = '@p_viewer:chat.example.org';
    const control = '@p_control:chat.example.org';
    hs.ignore(viewer, A, RA);
    expect(hs.visibleTo(viewer, ROOM)).toEqual([]);
    expect(hs.visibleTo(control, ROOM)).toHaveLength(1);
  });

  it('control: ignoring the main id alone hides nothing, as with a bot send', async () => {
    const { hs } = setup();
    await sendAsRelayIdentity(post(ALICE, A, 'hello', 't1'), config);
    const viewer = '@p_viewer:chat.example.org';
    hs.ignore(viewer, A);
    expect(hs.visibleTo(viewer, ROOM)).toHaveLength(1);
  });
});

describe('red-team findings', () => {
  const pl = (method: string, path: string) => method === 'PUT' && path.includes('m.room.power_levels');

  it('F1: a mute written by someone else between the read and the write is put back, and the muted person is refused', async () => {
    const { hs, room } = setup();
    // Bob's relay identity posted earlier, at 50.
    await sendAsRelayIdentity(post(BOB, B, 'b', 'tb'), config);
    let once = true;
    hs.intercept(({ method, path }) => {
      if (once && pl(method, path)) {
        once = false;
        room.levels = { ...room.levels, users: { ...room.levels.users, [RB]: 0 } }; // a moderator mutes Bob, from elsewhere
      }
    });
    await sendAsRelayIdentity(post(ALICE, A, 'a', 'ta'), config);
    expect(room.levels.users).toEqual({ [RB]: 0, [RA]: 50 });
    resetRelayIdentityCachesForTests();
    await expect(sendAsRelayIdentity(post(BOB, B, 'b2', 'tb2'), config)).rejects.toMatchObject({ kind: 'forbidden' });
  });

  it('F1: a concurrent write that adds someone is kept alongside the new entry', async () => {
    const { hs, room } = setup();
    let once = true;
    hs.intercept(({ method, path }) => {
      if (once && pl(method, path)) {
        once = false;
        room.levels = { ...room.levels, users: { ...room.levels.users, '@mod:chat.example.org': 90 }, events_default: 50 };
      }
    });
    await sendAsRelayIdentity(post(ALICE, A, 'a', 'ta'), config);
    expect(room.levels.users).toEqual({ '@mod:chat.example.org': 90, [RA]: 50 });
  });

  it('F1: a concurrent write that mutes the poster themself is put back and the post refused', async () => {
    const { hs, room } = setup();
    let once = true;
    hs.intercept(({ method, path }) => {
      if (once && pl(method, path)) {
        once = false;
        room.levels = { ...room.levels, users: { [RA]: 0 } };
      }
    });
    await expect(sendAsRelayIdentity(post(ALICE, A, 'a', 'ta'), config)).rejects.toMatchObject({ kind: 'forbidden' });
    expect(room.levels.users).toEqual({ [RA]: 0 });
    expect(room.events).toEqual([]);
  });

  it('F1 control: without a concurrent write the levels are written once', async () => {
    const { hs } = setup();
    await sendAsRelayIdentity(post(ALICE, A, 'a', 'ta'), config);
    expect(hs.requests.filter((r) => pl(r.method, r.path))).toHaveLength(1);
  });

  it('F1: levels that keep changing are refused after three writes, nothing sent', async () => {
    const { hs, room } = setup();
    let n = 0;
    hs.intercept(({ method, path }) => {
      if (pl(method, path)) room.levels = { ...room.levels, users: { ...room.levels.users, [`@m${n++}:chat.example.org`]: 1 } };
    });
    await expect(sendAsRelayIdentity(post(ALICE, A, 'a', 'ta'), config)).rejects.toMatchObject({ kind: 'refused', step: 'levels-write' });
    expect(room.events).toEqual([]);
  });

  it("F3: two people's bot-sent posts with the same txnId stay two events (control: the relay-identity path)", async () => {
    const users = Object.fromEntries(Array.from({ length: 560 }, (_, i) => [`@p_r_${String(i).padStart(26, 'a')}:${SERVER}`, 50]));
    const { room } = setup({ users });
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const [a, b] = [await sendAsRelayIdentity(post(ALICE, A, 'a', 'same'), config), await sendAsRelayIdentity(post(BOB, B, 'b', 'same'), config)];
    expect(a.via).toBe('bot-room-full');
    expect(a.eventId).not.toBe(b.eventId);
    expect(room.events.map((e) => e.content.body)).toEqual(['a', 'b']);

    resetRelayIdentityCachesForTests();
    const open = setup();
    await sendAsRelayIdentity(post(ALICE, A, 'a', 'same'), config);
    await sendAsRelayIdentity(post(BOB, B, 'b', 'same'), config);
    expect(open.room.events).toHaveLength(2);
  });

  it('F3: a bot-sent retry with the same txnId is still one event, even after a restart', async () => {
    const users = Object.fromEntries(Array.from({ length: 560 }, (_, i) => [`@p_r_${String(i).padStart(26, 'a')}:${SERVER}`, 50]));
    const { hs, room } = setup({ users });
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    hs.fault(5, 'applied-throw'); // register, membership, levels-read, whoami, then the bot's send lands and its answer is lost
    await expect(sendAsRelayIdentity(post(ALICE, A, 'a', 't1'), config)).rejects.toMatchObject({ kind: 'unreachable', step: 'send' });
    resetRelayIdentityCachesForTests();
    expect((await sendAsRelayIdentity(post(ALICE, A, 'a', 't1'), config)).via).toBe('bot-room-full');
    expect(room.events).toEqual([expect.objectContaining({ sender: BOT })]);
  });

  it('F5: a stamp naming the poster’s own relay identity is invalid (control: their main id)', async () => {
    const { room } = setup();
    await expect(sendAsRelayIdentity(post(ALICE, RA, 'x', 't1'), config)).rejects.toMatchObject({ kind: 'invalid' });
    await sendAsRelayIdentity(post(ALICE, A, 'x', 't2'), config);
    expect(room.events).toHaveLength(1);
  });

  it('F6: when the send level rises, an earlier poster is raised too; a mute at users_default still refuses', async () => {
    const { room } = setup();
    await sendAsRelayIdentity(post(ALICE, A, 'a', 't1'), config);
    room.levels.events_default = 60;
    resetRelayIdentityCachesForTests();
    expect((await sendAsRelayIdentity(post(ALICE, A, 'a2', 't2'), config)).via).toBe('relay-identity');
    expect(room.levels.users[RA]).toBe(60);
    room.levels.users[RA] = 0;
    resetRelayIdentityCachesForTests();
    await expect(sendAsRelayIdentity(post(ALICE, A, 'a3', 't3'), config)).rejects.toMatchObject({ kind: 'forbidden' });
    expect(room.levels.users[RA]).toBe(0);
  });

  for (const restart of [false, true]) {
    it(`F8: a retried redaction whose answer was lost lands once${restart ? ' (after a restart)' : ''}`, async () => {
      const { hs, room } = setup();
      const original = await sendAsRelayIdentity(post(ALICE, A, 'old', 't1'), config);
      hs.fault(2, 'applied-throw'); // original read, then the redaction lands and its answer is lost
      const redaction = { ...post(ALICE, '', '', 't2'), eventType: 'm.room.redaction', content: { redacts: original.eventId } };
      await expect(sendAsRelayIdentity(redaction, config)).rejects.toMatchObject({ kind: 'unreachable' });
      if (restart) resetRelayIdentityCachesForTests();
      const retry = await sendAsRelayIdentity(redaction, config);
      expect(room.events.filter((e) => e.type === 'm.room.redaction')).toEqual([expect.objectContaining({ event_id: retry.eventId, sender: RA })]);
    });
  }

  it('F8 control: a redaction never sent is sent on the retry', async () => {
    const { hs, room } = setup();
    const original = await sendAsRelayIdentity(post(ALICE, A, 'old', 't1'), config);
    hs.fault(2, '500');
    const redaction = { ...post(ALICE, '', '', 't2'), eventType: 'm.room.redaction', content: { redacts: original.eventId } };
    await expect(sendAsRelayIdentity(redaction, config)).rejects.toMatchObject({ step: 'send' });
    await sendAsRelayIdentity(redaction, config);
    expect(room.events.filter((e) => e.type === 'm.room.redaction')).toHaveLength(1);
  });

  it('F9: a relay identity left with a login is signed out before it is used', async () => {
    const { hs, room } = setup();
    hs.registered.add(RA);
    hs.devices.set(RA, ['LEFTOVER']);
    await sendAsRelayIdentity(post(ALICE, A, 'x', 't1'), config).catch(() => undefined);
    expect(hs.devices.get(RA)).toBeUndefined();
    expect(room.events.map((e) => e.sender)).toEqual([RA]);
    const logoutAt = hs.requests.findIndex((r) => r.path === '/logout/all' && r.user === RA);
    expect(logoutAt).toBeGreaterThan(-1);
    expect(hs.requests.findIndex((r) => r.path.includes('/send/'))).toBeGreaterThan(logoutAt);
  });

  it('F9: when that sign-out fails, nothing is sent (control: no devices, no sign-out call)', async () => {
    const { hs, room } = setup();
    hs.registered.add(RA);
    hs.devices.set(RA, ['LEFTOVER']);
    hs.intercept(({ path }) => (path === '/logout/all' ? hs.json(500, {}) : undefined));
    await expect(sendAsRelayIdentity(post(ALICE, A, 'x', 't1'), config)).rejects.toMatchObject({ kind: 'refused', step: 'register' });
    expect(room.events).toEqual([]);

    resetRelayIdentityCachesForTests();
    const clean = setup();
    clean.hs.registered.add(RA);
    await sendAsRelayIdentity(post(ALICE, A, 'x', 't1'), config);
    expect(clean.hs.requests.some((r) => r.path === '/logout/all')).toBe(false);
  });

  it('F9: the un-ended login from a homeserver that ignored inhibit_login is caught on the retry', async () => {
    const { hs, room } = setup();
    hs.intercept(({ path, body }) => {
      if (path === '/register' && !hs.registered.has(`@${body.username}:${SERVER}`)) {
        hs.registered.add(`@${body.username}:${SERVER}`);
        hs.devices.set(`@${body.username}:${SERVER}`, ['ISSUED']);
        return hs.json(200, { user_id: `@${body.username}:${SERVER}`, access_token: 'issued' });
      }
    });
    hs.intercept(({ path }) => (path === '/logout' ? hs.json(500, {}) : undefined));
    await expect(sendAsRelayIdentity(post(ALICE, A, 'x', 't1'), config)).rejects.toMatchObject({ step: 'register' });
    await sendAsRelayIdentity(post(ALICE, A, 'x', 't1'), config);
    expect(hs.devices.get(RA)).toBeUndefined();
    expect(room.events.map((e) => e.sender)).toEqual([RA]);
  });
});
