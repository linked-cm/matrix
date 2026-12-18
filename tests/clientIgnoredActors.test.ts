import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as sdk from 'matrix-js-sdk';
import { createMatrixMessaging, type MatrixMessagingOptions } from '../src/client.js';

// The homeserver filters ignored users by transport sender. In a relay-locked
// room the relay sends every visible event, so the transport filters by the
// relay-stamped author when `hideIgnoredActors` is set.

const HS = 'http://hs.test';
const RELAY = '@relay:chat.example.org';
const ALICE = '@p_alice:chat.example.org';
const MALLORY = '@p_mallory:chat.example.org';
const ROOM = '!moderated:chat.example.org';
const NS = {
  serverName: 'chat.example.org',
  actorContentField: 'org.example.actor',
  botUserIds: [RELAY],
};

let ignored: string[] = [];
let liveClient: any;
beforeEach(() => {
  ignored = [];
  vi.stubGlobal('fetch', vi.fn(async () => new Response('{}', { status: 200 })));
  vi.spyOn(sdk.MatrixClient.prototype, 'startClient').mockResolvedValue(undefined as never);
  vi.spyOn(sdk.MatrixClient.prototype, 'initRustCrypto').mockResolvedValue(undefined as never);
  vi.spyOn(sdk.MatrixClient.prototype, 'getIgnoredUsers').mockImplementation(() => ignored);
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

let ts = 1;
const raw = (id: string, sender: string, content: Record<string, unknown>, type = 'm.room.message') => ({
  event_id: id,
  room_id: ROOM,
  sender,
  type,
  origin_server_ts: ts++,
  content,
});
const relayed = (id: string, actor: string, content: Record<string, unknown>, type?: string) =>
  raw(id, RELAY, { ...content, 'org.example.actor': { id: actor } }, type);

const timeline = () => [
  relayed('$a', ALICE, { msgtype: 'm.text', body: 'hello' }),
  relayed('$m', MALLORY, { msgtype: 'm.text', body: 'hi alice' }),
  relayed('$r', MALLORY, { 'm.relates_to': { rel_type: 'm.annotation', event_id: '$a', key: '👍' } }, 'm.reaction'),
  relayed('$reply', ALICE, {
    msgtype: 'm.text',
    body: 'ok',
    'm.relates_to': { 'm.in_reply_to': { event_id: '$m' } },
  }),
];

async function open(viewer: string, options: MatrixMessagingOptions) {
  const client = sdk.createClient({ baseUrl: HS, userId: viewer, accessToken: 't', deviceId: 'D' });
  const room = new sdk.Room(ROOM, client, viewer);
  room.currentState.setStateEvents([
    new sdk.MatrixEvent({
      type: 'm.room.power_levels',
      state_key: '',
      sender: RELAY,
      room_id: ROOM,
      event_id: '$pl',
      content: { users: { [RELAY]: 100 }, events_default: 50, users_default: 0 },
    }),
    new sdk.MatrixEvent({ type: 'org.example.room', state_key: '', sender: RELAY, room_id: ROOM, event_id: '$marker', content: { tier: 'personal' } }),
  ]);
  const mapper = client.getEventMapper();
  await room.addLiveEvents(timeline().map((e) => mapper(e as never)), { addToState: false } as never);
  vi.spyOn(sdk.MatrixClient.prototype, 'getRooms').mockImplementation(function (this: unknown) {
    liveClient = this;
    return [room];
  });
  const transport = await createMatrixMessaging(
    { webId: 'https://id.example/me', mxid: viewer, accessToken: 't', deviceId: 'D', homeserverUrl: HS },
    NS,
    options
  );
  transport.mutate(() => {});
  const view = () =>
    transport.messages(ROOM).map((m) => ({ id: m.id, author: m.author.id, reactions: m.reactions, replyTo: m.replyTo?.id }));
  return { transport, view };
}

describe('hideIgnoredActors', () => {
  it("hides an ignored person's relayed messages, reactions, and reply context", async () => {
    ignored = [MALLORY];
    const { transport, view } = await open(ALICE, { hideIgnoredActors: true });
    expect(view()).toEqual([
      { id: '$a', author: ALICE, reactions: undefined, replyTo: undefined },
      { id: '$reply', author: ALICE, reactions: undefined, replyTo: undefined },
    ]);
    transport.stop();
  });

  it('re-filters when the ignore list changes, in both directions', async () => {
    const { transport, view } = await open(ALICE, { hideIgnoredActors: true });
    expect(view().map((m) => m.id)).toEqual(['$a', '$m', '$reply']);

    ignored = [MALLORY];
    liveClient.emit('accountData', new sdk.MatrixEvent({ type: 'm.ignored_user_list', content: {} }));
    expect(view().map((m) => m.id)).toEqual(['$a', '$reply']);

    ignored = [];
    liveClient.emit('accountData', new sdk.MatrixEvent({ type: 'm.ignored_user_list', content: {} }));
    expect(view().map((m) => m.id)).toEqual(['$a', '$m', '$reply']);
    transport.stop();
  });

  it("never hides the viewer's own events, even if they are in their own list", async () => {
    ignored = [ALICE];
    const { transport, view } = await open(ALICE, { hideIgnoredActors: true });
    expect(view().map((m) => m.id)).toEqual(['$a', '$m', '$reply']);
    transport.stop();
  });

  it('control: without the option the projection is unchanged', async () => {
    ignored = [MALLORY];
    const { transport, view } = await open(ALICE, {});
    expect(view()).toEqual([
      { id: '$a', author: ALICE, reactions: [['👍', 1]], replyTo: undefined },
      { id: '$m', author: MALLORY, reactions: undefined, replyTo: undefined },
      { id: '$reply', author: ALICE, reactions: undefined, replyTo: '$m' },
    ]);
    expect(sdk.MatrixClient.prototype.getIgnoredUsers).not.toHaveBeenCalled();
    transport.stop();
  });
});
