import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as sdk from 'matrix-js-sdk';
import { createMatrixMessaging, type MatrixMessagingOptions } from '../src/client.js';

// `hideLeftRooms` leaves rooms out of spaces and threads once the room's state
// holds the viewer's own `m.room.member` event with membership `leave` or
// `ban`. A room with no such event still shows, even though the SDK's
// `getMyMembership()` answers `leave` for an unknown membership. Left out,
// every room the SDK holds shows, as in 3.4.0. The rooms are real
// matrix-js-sdk `Room`s.

const HS = 'http://hs.test';
const RELAY = '@relay:chat.example.org';
const ME = '@p_me:chat.example.org';
const NS = {
  serverName: 'chat.example.org',
  roomMarkerType: 'org.example.room',
  actorContentField: 'org.example.actor',
  botUserIds: [RELAY],
};
const MEMBERSHIPS = ['join', 'invite', 'leave', 'ban', 'knock'] as const;
// Rooms with no own membership event: one the SDK knows nothing about (its
// getMyMembership() falls back to 'leave'), and one marked 'leave' by the SDK
// with no event behind it.
const UNKNOWN = ['unknown', 'unbacked-leave'] as const;
const roomId = (m: string) => `!${m}:chat.example.org`;
const member = (room: string, membership: string, id: string) =>
  new sdk.MatrixEvent({
    type: 'm.room.member',
    state_key: ME,
    sender: membership === 'ban' || membership === 'invite' ? RELAY : ME,
    room_id: room,
    event_id: id,
    content: { membership },
  });

let rooms: sdk.Room[] = [];
beforeEach(() => {
  vi.stubGlobal('fetch', vi.fn(async () => new Response('{}', { status: 200 })));
  vi.spyOn(sdk.MatrixClient.prototype, 'startClient').mockResolvedValue(undefined as never);
  vi.spyOn(sdk.MatrixClient.prototype, 'initRustCrypto').mockResolvedValue(undefined as never);
  vi.spyOn(sdk.MatrixClient.prototype, 'getRooms').mockImplementation(() => rooms);
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function dm(client: sdk.MatrixClient, kind: string) {
  const room = new sdk.Room(roomId(kind), client, ME);
  room.currentState.setStateEvents([
    new sdk.MatrixEvent({
      type: 'org.example.room',
      state_key: '',
      sender: RELAY,
      room_id: room.roomId,
      event_id: `$marker-${kind}`,
      content: { tier: 'personal' },
    }),
  ]);
  if ((MEMBERSHIPS as readonly string[]).includes(kind)) {
    room.currentState.setStateEvents([member(room.roomId, kind, `$member-${kind}`)]);
    room.updateMyMembership(kind);
  } else if (kind === 'unbacked-leave') {
    room.updateMyMembership('leave');
  }
  return room;
}

async function open(options?: MatrixMessagingOptions) {
  const client = sdk.createClient({ baseUrl: HS, userId: ME, accessToken: 't', deviceId: 'D' });
  rooms = [...MEMBERSHIPS, ...UNKNOWN].map((m) => dm(client, m));
  const transport = await createMatrixMessaging(
    { webId: 'https://id.example/me', mxid: ME, accessToken: 't', deviceId: 'D', homeserverUrl: HS },
    NS,
    options
  );
  transport.mutate(() => {});
  const shown = () => ({
    spaces: transport.spaces().map((s) => s.id),
    threads: rooms.flatMap((r) => transport.threads(r.roomId).map((t) => t.id)),
  });
  return { transport, shown };
}

const ALL = [...MEMBERSHIPS, ...UNKNOWN].map(roomId);
const KEPT = ['join', 'invite', 'knock', ...UNKNOWN].map(roomId);

describe('hideLeftRooms', () => {
  it('leaves out rooms whose own membership event is leave or ban', async () => {
    const { transport, shown } = await open({ hideLeftRooms: true });
    expect(shown()).toEqual({ spaces: KEPT, threads: KEPT });
    transport.stop();
  });

  it("control: a room with no own membership event shows, though the SDK's fallback says leave", async () => {
    const { transport, shown } = await open({ hideLeftRooms: true });
    const unknown = rooms.find((r) => r.roomId === roomId('unknown'))!;
    const unbacked = rooms.find((r) => r.roomId === roomId('unbacked-leave'))!;
    expect(unknown.getMyMembership()).toBe('leave');
    expect(unbacked.getMyMembership()).toBe('leave');
    expect(shown().threads).toEqual(expect.arrayContaining(UNKNOWN.map(roomId)));
    transport.stop();
  });

  it('hides a room once its leave event arrives, and shows it again on a new invite', async () => {
    const { transport, shown } = await open({ hideLeftRooms: true });
    const joined = rooms[0];
    transport.mutate(() => joined.currentState.setStateEvents([member(joined.roomId, 'leave', '$left')]));
    expect(shown()).toEqual({ spaces: KEPT.slice(1), threads: KEPT.slice(1) });
    transport.mutate(() => joined.currentState.setStateEvents([member(joined.roomId, 'invite', '$again')]));
    expect(shown()).toEqual({ spaces: KEPT, threads: KEPT });
    transport.stop();
  });

  it('control: left out, or any value but true, every room shows as before', async () => {
    for (const value of [undefined, false, null, 'true', 'false', 1, 0] as unknown[]) {
      const { transport, shown } = await open(value === undefined ? undefined : { hideLeftRooms: value as never });
      expect(shown(), String(value)).toEqual({ spaces: ALL, threads: ALL });
      transport.stop();
    }
  });
});
