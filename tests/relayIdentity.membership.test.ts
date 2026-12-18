import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  matrixMxidFor,
  relayMxidFor,
  removeRelayIdentityFromRoom,
  sendAsRelayIdentity,
  type MatrixBridgeConfig,
  type MatrixRelayIdentityJoinContext,
  type MatrixRelayIdentitySend,
} from '../src/backend/index.js';
import { resetRelayIdentityCachesForTests } from '../src/backend/relay.js';
import { AS_TOKEN, BOT, relayHomeserver, SERVER } from './relayFakeHomeserver.js';

const ALICE = 'https://alice.example.org/profile/card#me';
const BOB = 'https://bob.example.org/profile/card#me';
const ROOM = '!moderated:chat.example.org';
const ACTOR = 'cm.linked.actor';
const config: MatrixBridgeConfig = {
  serverName: SERVER,
  registrationPath: 'tests/nonexistent-registration-relay-membership.yaml',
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

const post = (body: string, txnId: string, webId = ALICE, actor?: string): MatrixRelayIdentitySend => ({
  webId,
  roomId: ROOM,
  eventType: 'm.room.message',
  content: { msgtype: 'm.text', body, [ACTOR]: { id: actor ?? A } },
  txnId,
});

function setup() {
  const hs = relayHomeserver();
  vi.stubGlobal('fetch', hs.fetchMock);
  const room = hs.room(ROOM);
  return { hs, room };
}

const isInvite = (r: { method: string; path: string }) => r.method === 'POST' && r.path.endsWith('/invite');
const isJoin = (r: { method: string; path: string }) => r.method === 'POST' && r.path.endsWith('/join');
const isLevelsPut = (r: { method: string; path: string }) => r.method === 'PUT' && r.path.includes('m.room.power_levels');

describe('mayJoin: the host is asked before every invite and join', () => {
  it('control: allowed, the post goes out; asked once, after the membership read and before any change', async () => {
    const { hs, room } = setup();
    const asked: { context: MatrixRelayIdentityJoinContext; at: number }[] = [];
    const mayJoin = async (context: MatrixRelayIdentityJoinContext) => {
      asked.push({ context, at: hs.requests.length });
      return true;
    };
    expect((await sendAsRelayIdentity(post('x', 't1'), config, { mayJoin })).via).toBe('relay-identity');
    expect(asked.map((a) => a.context)).toEqual([{ webId: ALICE, roomId: ROOM, relayMxid: RA }]);
    const before = hs.requests.slice(0, asked[0]!.at);
    expect(before.at(-1)!.path).toContain('/state/m.room.member/');
    expect(before.some(isLevelsPut) || before.some(isInvite) || before.some(isJoin)).toBe(false);
    expect(room.events.map((e) => e.sender)).toEqual([RA]);
  });

  for (const [name, answer] of [
    ['false', async () => false],
    ['a throw', async () => { throw new Error('policy store down'); }],
    ['a non-boolean', async () => 'yes' as unknown as boolean],
  ] as const) {
    it(`${name}: forbidden at invite; nothing invited, no level entry, nothing sent`, async () => {
      const { hs, room } = setup();
      await expect(sendAsRelayIdentity(post('x', 't1'), config, { mayJoin: answer })).rejects.toMatchObject({ kind: 'forbidden', step: 'invite' });
      expect(hs.requests.some(isInvite)).toBe(false);
      expect(hs.requests.some(isJoin)).toBe(false);
      expect(hs.requests.some(isLevelsPut)).toBe(false);
      expect(room.members.has(RA)).toBe(false);
      expect(room.events).toEqual([]);
    });
  }

  it('not asked when no invite or join happens (already joined)', async () => {
    const { room } = setup();
    room.members.set(RA, 'join');
    room.levels.users = { [RA]: 50 };
    const mayJoin = vi.fn(async () => false);
    expect((await sendAsRelayIdentity(post('x', 't1'), config, { mayJoin })).via).toBe('relay-identity');
    expect(mayJoin).not.toHaveBeenCalled();
  });

  it('an invite left from earlier still needs the host to allow the join', async () => {
    const { hs, room } = setup();
    room.members.set(RA, 'invite');
    await expect(sendAsRelayIdentity(post('x', 't1'), config, { mayJoin: async () => false })).rejects.toMatchObject({ kind: 'forbidden' });
    expect(hs.requests.some(isJoin)).toBe(false);
    expect(room.members.get(RA)).toBe('invite');
  });

  it('a mayJoin that is not a function is invalid, before any call', async () => {
    const { hs } = setup();
    await expect(sendAsRelayIdentity(post('x', 't1'), config, { mayJoin: true as never })).rejects.toMatchObject({ kind: 'invalid' });
    expect(hs.requests).toEqual([]);
  });
});

describe('F1 race: a person removed while their relay identity is cached ready', () => {
  it('a 403 with the relay identity still joined (its level was dropped) still asks before resending', async () => {
    const { room } = setup();
    let member = true;
    const mayJoin = vi.fn(async () => member);
    await sendAsRelayIdentity(post('before', 't1'), config, { mayJoin });
    room.levels.users = {};
    member = false;
    mayJoin.mockClear();
    await expect(sendAsRelayIdentity(post('after', 't2'), config, { mayJoin })).rejects.toMatchObject({ kind: 'forbidden', step: 'invite' });
    expect(mayJoin).toHaveBeenCalledTimes(1);
    expect(room.levels.users).toEqual({});
    expect(room.events.map((e) => e.content.body)).toEqual(['before']);
  });

  it('the 403 re-asks the host; refused, nothing is re-joined or resent', async () => {
    const { hs, room } = setup();
    let member = true;
    const mayJoin = vi.fn(async () => member);
    await sendAsRelayIdentity(post('before', 't1'), config, { mayJoin });
    // The host removes the person: their relay identity is kicked, and they no longer pass mayJoin.
    member = false;
    room.members.set(RA, 'leave');
    mayJoin.mockClear();
    const invitesBefore = hs.requests.filter(isInvite).length;
    await expect(sendAsRelayIdentity(post('after', 't2'), config, { mayJoin })).rejects.toMatchObject({ kind: 'forbidden', step: 'invite' });
    expect(mayJoin).toHaveBeenCalledTimes(1);
    expect(hs.requests.filter(isInvite).length).toBe(invitesBefore);
    expect(room.members.get(RA)).toBe('leave');
    expect(room.events.map((e) => e.content.body)).toEqual(['before']);
  });

  it('removed during the in-flight send itself: no resend', async () => {
    const { hs, room } = setup();
    let member = true;
    await sendAsRelayIdentity(post('before', 't1'), config, { mayJoin: async () => member });
    let once = true;
    hs.intercept(({ method, path, user }) => {
      if (once && method === 'PUT' && path.includes('/send/') && user === RA) {
        once = false;
        member = false;
        room.members.set(RA, 'leave'); // kicked by the host just as the post arrives
        return hs.json(403, { errcode: 'M_FORBIDDEN' });
      }
    });
    await expect(sendAsRelayIdentity(post('after', 't2'), config, { mayJoin: async () => member })).rejects.toMatchObject({ kind: 'forbidden' });
    expect(room.members.get(RA)).toBe('leave');
    expect(room.events.map((e) => e.content.body)).toEqual(['before']);
  });

  it('control: the host still allows it (a level lost, not a removal): re-joined and sent once', async () => {
    const { room } = setup();
    const mayJoin = vi.fn(async () => true);
    await sendAsRelayIdentity(post('before', 't1'), config, { mayJoin });
    room.members.set(RA, 'leave');
    mayJoin.mockClear();
    expect((await sendAsRelayIdentity(post('after', 't2'), config, { mayJoin })).sender).toBe(RA);
    expect(mayJoin).toHaveBeenCalledTimes(1); // once per join attempt, the 403 retry included
    expect(room.events.map((e) => e.content.body)).toEqual(['before', 'after']);
  });

  it('control: a host that allows it gets a kicked relay identity re-joined', async () => {
    const { room } = setup();
    await sendAsRelayIdentity(post('before', 't1'), config, allow);
    room.members.set(RA, 'leave');
    expect((await sendAsRelayIdentity(post('after', 't2'), config, allow)).sender).toBe(RA);
    expect(room.members.get(RA)).toBe('join');
  });
});

describe('removeRelayIdentityFromRoom', () => {
  it('kicks a joined relay identity and drops only its entry, keeping every other field and entry', async () => {
    const { room } = setup();
    await sendAsRelayIdentity(post('a', 't1'), config, allow);
    await sendAsRelayIdentity(post('b', 't2', BOB, B), config, allow);
    const before = structuredClone(room.levels);
    expect(await removeRelayIdentityFromRoom(ALICE, ROOM, config, { reason: 'left' })).toEqual({ relayMxid: RA, kicked: true, levelRemoved: true });
    expect(room.members.get(RA)).toBe('leave');
    expect(room.levels).toEqual({ ...before, users: { [RB]: 50 } });
    expect(room.levels.users[BOT]).toBeUndefined();
  });

  it('is idempotent: again, and for someone never in the room, it is success and writes nothing', async () => {
    const { hs } = setup();
    await sendAsRelayIdentity(post('a', 't1'), config, allow);
    await removeRelayIdentityFromRoom(ALICE, ROOM, config);
    const writes = hs.requests.length;
    expect(await removeRelayIdentityFromRoom(ALICE, ROOM, config)).toEqual({ relayMxid: RA, kicked: false, levelRemoved: false });
    expect(await removeRelayIdentityFromRoom(BOB, ROOM, config)).toEqual({ relayMxid: RB, kicked: false, levelRemoved: false });
    expect(hs.requests.slice(writes).every((r) => r.method === 'GET')).toBe(true);
  });

  it('a muted relay identity keeps its mute through removal, so a later join cannot lift it (control: an unmuted one is dropped)', async () => {
    const { room } = setup();
    await sendAsRelayIdentity(post('a', 't1'), config, allow);
    await sendAsRelayIdentity(post('b', 't2', BOB, B), config, allow);
    room.levels.users[RA] = 0; // a moderator mutes Alice
    expect(await removeRelayIdentityFromRoom(ALICE, ROOM, config)).toEqual({ relayMxid: RA, kicked: true, levelRemoved: false });
    expect(room.levels.users[RA]).toBe(0);
    await expect(sendAsRelayIdentity(post('c', 't3'), config, allow)).rejects.toMatchObject({ kind: 'forbidden' });
    expect(room.levels.users[RA]).toBe(0);
    expect(await removeRelayIdentityFromRoom(BOB, ROOM, config)).toEqual({ relayMxid: RB, kicked: true, levelRemoved: true });
    expect(room.levels.users[RB]).toBeUndefined();
  });

  it('an invited relay identity is kicked; a banned one stays banned', async () => {
    const { room } = setup();
    room.members.set(RA, 'invite');
    expect((await removeRelayIdentityFromRoom(ALICE, ROOM, config)).kicked).toBe(true);
    expect(room.members.get(RA)).toBe('leave');
    room.members.set(RB, 'ban');
    room.levels.users = { [RB]: 50 };
    expect(await removeRelayIdentityFromRoom(BOB, ROOM, config)).toEqual({ relayMxid: RB, kicked: false, levelRemoved: true });
    expect(room.members.get(RB)).toBe('ban');
  });

  it('a kick that fails while still joined is refused; the retry completes', async () => {
    const { hs, room } = setup();
    await sendAsRelayIdentity(post('a', 't1'), config, allow);
    let once = true;
    hs.intercept(({ path }) => {
      if (once && path.endsWith('/kick')) {
        once = false;
        return hs.json(500, {});
      }
    });
    await expect(removeRelayIdentityFromRoom(ALICE, ROOM, config)).rejects.toMatchObject({ kind: 'refused', step: 'kick' });
    expect(room.members.get(RA)).toBe('join');
    expect(await removeRelayIdentityFromRoom(ALICE, ROOM, config)).toEqual({ relayMxid: RA, kicked: true, levelRemoved: true });
  });

  it('a kick refused because it left meanwhile is success', async () => {
    const { hs, room } = setup();
    await sendAsRelayIdentity(post('a', 't1'), config, allow);
    hs.intercept(({ path }) => {
      if (path.endsWith('/kick')) {
        room.members.set(RA, 'leave');
        return hs.json(403, { errcode: 'M_FORBIDDEN' });
      }
    });
    expect(await removeRelayIdentityFromRoom(ALICE, ROOM, config)).toEqual({ relayMxid: RA, kicked: false, levelRemoved: true });
  });

  it('a levels write landing in between is put back, without the entry (control: one write otherwise)', async () => {
    const { hs, room } = setup();
    await sendAsRelayIdentity(post('a', 't1'), config, allow);
    await sendAsRelayIdentity(post('b', 't2', BOB, B), config, allow);
    const putsBefore = hs.requests.filter(isLevelsPut).length;
    let once = true;
    hs.intercept(({ method, path }) => {
      if (once && isLevelsPut({ method, path })) {
        once = false;
        room.levels = { ...room.levels, users: { ...room.levels.users, [RB]: 0 } }; // a moderator mutes Bob meanwhile
      }
    });
    await removeRelayIdentityFromRoom(ALICE, ROOM, config);
    expect(room.levels.users).toEqual({ [RB]: 0 });
    expect(hs.requests.filter(isLevelsPut).length - putsBefore).toBe(2);

    resetRelayIdentityCachesForTests();
    const clean = setup();
    await sendAsRelayIdentity(post('a', 't1'), config, allow);
    const cleanBefore = clean.hs.requests.filter(isLevelsPut).length;
    await removeRelayIdentityFromRoom(ALICE, ROOM, config);
    expect(clean.hs.requests.filter(isLevelsPut).length - cleanBefore).toBe(1);
  });

  it('after removal the cached ready state is gone: a post asks mayJoin, and refused, stays out', async () => {
    const { hs, room } = setup();
    await sendAsRelayIdentity(post('a', 't1'), config, allow);
    await removeRelayIdentityFromRoom(ALICE, ROOM, config);
    const invites = hs.requests.filter(isInvite).length;
    await expect(sendAsRelayIdentity(post('b', 't2'), config, { mayJoin: async () => false })).rejects.toMatchObject({ kind: 'forbidden' });
    expect(hs.requests.filter(isInvite).length).toBe(invites);
    expect(room.members.get(RA)).toBe('leave');
    expect(room.levels.users[RA]).toBeUndefined();
    expect(room.events.map((e) => e.content.body)).toEqual(['a']);
  });

  it('racing a first post: once both settle the relay identity is out of the room and the levels', async () => {
    for (let round = 0; round < 20; round++) {
      resetRelayIdentityCachesForTests();
      const { room } = setup();
      let member = true;
      const sending = sendAsRelayIdentity(post('a', `t${round}`), config, { mayJoin: async () => member });
      member = false;
      const removing = removeRelayIdentityFromRoom(ALICE, ROOM, config);
      await Promise.allSettled([sending, removing]);
      await expect(removing).resolves.toBeTruthy();
      expect(room.members.get(RA) ?? 'none').not.toBe('join');
      expect(room.levels.users[RA]).toBeUndefined();
    }
  });

  it('invalid input is refused before any call', async () => {
    const { hs } = setup();
    await expect(removeRelayIdentityFromRoom('mailto:a', ROOM, config)).rejects.toMatchObject({ kind: 'invalid' });
    await expect(removeRelayIdentityFromRoom(ALICE, '#alias:x', config)).rejects.toMatchObject({ kind: 'invalid' });
    await expect(removeRelayIdentityFromRoom(ALICE, ROOM, config, { reason: 1 as never })).rejects.toMatchObject({ kind: 'invalid' });
    expect(hs.requests).toEqual([]);
  });
});
