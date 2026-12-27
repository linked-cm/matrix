import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as sdk from 'matrix-js-sdk';
import { createMatrixMessaging, type MatrixMessagingOptions } from '../src/client.js';

// `hideLeftRooms` leaves rooms out of spaces and threads once the viewer's own
// membership is `leave` or `ban`. Left out, every room the SDK holds shows, as
// in 3.4.0. The rooms are real matrix-js-sdk `Room`s.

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
const roomId = (m: string) => `!${m}:chat.example.org`;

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

function dm(client: sdk.MatrixClient, membership: string) {
  const room = new sdk.Room(roomId(membership), client, ME);
  room.currentState.setStateEvents([
    new sdk.MatrixEvent({
      type: 'org.example.room',
      state_key: '',
      sender: RELAY,
      room_id: room.roomId,
      event_id: `$marker-${membership}`,
      content: { tier: 'personal' },
    }),
  ]);
  room.updateMyMembership(membership);
  return room;
}

async function open(options?: MatrixMessagingOptions) {
  const client = sdk.createClient({ baseUrl: HS, userId: ME, accessToken: 't', deviceId: 'D' });
  rooms = MEMBERSHIPS.map((m) => dm(client, m));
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

const ALL = MEMBERSHIPS.map(roomId);
const KEPT = ['join', 'invite', 'knock'].map(roomId);

describe('hideLeftRooms', () => {
  it('leaves out rooms the viewer has left or been banned from', async () => {
    const { transport, shown } = await open({ hideLeftRooms: true });
    expect(shown()).toEqual({ spaces: KEPT, threads: KEPT });
    transport.stop();
  });

  it('hides a room once the viewer leaves it, at the next projection', async () => {
    const { transport, shown } = await open({ hideLeftRooms: true });
    transport.mutate(() => rooms[0].updateMyMembership('leave'));
    expect(shown()).toEqual({ spaces: KEPT.slice(1), threads: KEPT.slice(1) });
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
