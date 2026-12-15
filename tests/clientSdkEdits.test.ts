import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as sdk from 'matrix-js-sdk';
import { createMatrixMessaging } from '../src/client.js';

// Review of PR 17, F1-F3: run the projection through the REAL matrix-js-sdk.
// In a relay-locked room the relay is the transport sender of every event, so
// the SDK itself applies any m.replace (live aggregation and server-bundled
// edits) before the package sees the content.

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

beforeEach(() => {
  vi.stubGlobal('fetch', vi.fn(async () => new Response('{}', { status: 200 })));
  vi.spyOn(sdk.MatrixClient.prototype, 'startClient').mockResolvedValue(undefined as never);
  vi.spyOn(sdk.MatrixClient.prototype, 'initRustCrypto').mockResolvedValue(undefined as never);
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

let ts = 1;
const raw = (id: string, sender: string, content: Record<string, unknown>, extra: Record<string, unknown> = {}) => ({
  event_id: id,
  room_id: ROOM,
  sender,
  type: 'm.room.message',
  origin_server_ts: ts++,
  content,
  ...extra,
});

const relayed = (id: string, actor: string, content: Record<string, unknown>, extra = {}) =>
  raw(id, RELAY, { ...content, 'org.example.actor': { id: actor } }, extra);

const editContent = (target: string, body: string, newContent: Record<string, unknown> = {}) => ({
  msgtype: 'm.text',
  body: `* ${body}`,
  'm.new_content': { msgtype: 'm.text', body, ...newContent },
  'm.relates_to': { rel_type: 'm.replace', event_id: target },
});

/** Project `events` through a real SDK Room and the package's transport. */
async function project(viewer: string, events: Record<string, unknown>[], bundled = false) {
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
  let mapped: sdk.MatrixEvent[];
  if (bundled) {
    // Server-bundled edit on the target (without the edit event itself in the live timeline).
    const [target, edit] = events;
    mapped = [mapper({ ...target, unsigned: { 'm.relations': { 'm.replace': edit } } } as never)];
  } else {
    mapped = events.map((e) => mapper(e as never));
  }
  await room.addLiveEvents(mapped, { addToState: false } as never);
  vi.spyOn(sdk.MatrixClient.prototype, 'getRooms').mockReturnValue([room]);
  const transport = await createMatrixMessaging(
    { webId: 'https://id.example/me', mxid: viewer, accessToken: 't', deviceId: 'D', homeserverUrl: HS },
    NS
  );
  transport.mutate(() => {});
  const out = transport.messages(ROOM).map((m) => ({ id: m.id, author: m.author.id, text: m.text, edited: m.edited }));
  transport.stop();
  return out;
}

describe('relay-room edits through the real SDK', () => {
  it("F1: Mallory's relayed edit of Alice's message is ignored (live)", async () => {
    const out = await project(ALICE, [
      relayed('$a', ALICE, { msgtype: 'm.text', body: 'meet at 10' }),
      relayed('$m', MALLORY, editContent('$a', 'meeting cancelled')),
    ]);
    expect(out).toEqual([{ id: '$a', author: ALICE, text: 'meet at 10', edited: undefined }]);
  });

  it("F1: Mallory's relayed edit of Alice's message is ignored (server-bundled)", async () => {
    const out = await project(
      ALICE,
      [
        relayed('$a', ALICE, { msgtype: 'm.text', body: 'meet at 10' }),
        relayed('$m', MALLORY, editContent('$a', 'meeting cancelled')),
      ],
      true
    );
    expect(out).toEqual([{ id: '$a', author: ALICE, text: 'meet at 10', edited: undefined }]);
  });

  it('F2: an actor stamp inside m.new_content never changes the author', async () => {
    const out = await project(ALICE, [
      relayed('$own', MALLORY, { msgtype: 'm.text', body: 'hello' }),
      relayed('$e', MALLORY, editContent('$own', 'I resign. — Alice', { 'org.example.actor': { id: ALICE, name: 'Alice' } })),
    ]);
    expect(out).toEqual([{ id: '$own', author: MALLORY, text: 'I resign. — Alice', edited: true }]);
  });

  it("F3 control: Alice's own relayed edit applies and is marked edited", async () => {
    for (const bundled of [false, true]) {
      const out = await project(
        MALLORY,
        [
          relayed('$a', ALICE, { msgtype: 'm.text', body: 'meet at 10' }),
          relayed('$e', ALICE, editContent('$a', 'meet at 11')),
        ],
        bundled
      );
      expect(out).toEqual([{ id: '$a', author: ALICE, text: 'meet at 11', edited: true }]);
    }
  });

  it('control: in a direct (non-relay) room the sender\'s own edit applies and a foreign one does not', async () => {
    const out = await project(ALICE, [
      raw('$a', ALICE, { msgtype: 'm.text', body: 'meet at 10' }),
      raw('$m', MALLORY, editContent('$a', 'meeting cancelled')),
      raw('$b', ALICE, { msgtype: 'm.text', body: 'bring snak' }),
      raw('$e', ALICE, editContent('$b', 'bring snacks')),
    ]);
    expect(out).toEqual([
      { id: '$a', author: ALICE, text: 'meet at 10', edited: undefined },
      { id: '$b', author: ALICE, text: 'bring snacks', edited: true },
    ]);
  });

  it('allows direct encrypted sends and redactions only when allowDirectEncryptedRooms is enabled', async () => {
    const client = sdk.createClient({ baseUrl: HS, userId: ALICE, accessToken: 't', deviceId: 'D' });
    const encRoom = new sdk.Room('!enc:chat.example.org', client, ALICE);
    encRoom.currentState.setStateEvents([
      new sdk.MatrixEvent({
        type: 'm.room.encryption',
        state_key: '',
        sender: RELAY,
        room_id: '!enc:chat.example.org',
        event_id: '$enc',
        content: { algorithm: 'm.megolm.v1.aes-sha2' },
      }),
      new sdk.MatrixEvent({
        type: 'm.room.power_levels',
        state_key: '',
        sender: RELAY,
        room_id: '!enc:chat.example.org',
        event_id: '$pl_enc',
        content: { users: { [RELAY]: 100, [ALICE]: 0 }, events_default: 0, users_default: 0, invite: 100 },
      }),
    ]);

    const clearRoom = new sdk.Room(ROOM, client, ALICE);
    clearRoom.currentState.setStateEvents([
      new sdk.MatrixEvent({
        type: 'm.room.power_levels',
        state_key: '',
        sender: RELAY,
        room_id: ROOM,
        event_id: '$pl_clr',
        content: { users: { [RELAY]: 100, [ALICE]: 0 }, events_default: 50, users_default: 0 },
      }),
    ]);

    vi.spyOn(sdk.MatrixClient.prototype, 'getRooms').mockReturnValue([encRoom, clearRoom]);
    const sendEventSpy = vi
      .spyOn(sdk.MatrixClient.prototype, 'sendEvent')
      .mockResolvedValue({ event_id: '$direct' } as never);
    const redactEventSpy = vi
      .spyOn(sdk.MatrixClient.prototype, 'redactEvent')
      .mockResolvedValue({ event_id: '$redacted' } as never);
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      if (String(input).endsWith('/api/matrix/send')) {
        return new Response(JSON.stringify({ event_id: '$relayed' }), { status: 200 });
      }
      return new Response('{}', { status: 200 });
    });
    vi.stubGlobal('fetch', fetchMock);

    // 1. Omitted/false allowDirectEncryptedRooms fails closed on encrypted rooms.
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const strictTransport = await createMatrixMessaging(
      {
        webId: 'https://id.example/alice',
        mxid: ALICE,
        accessToken: 't',
        deviceId: 'D',
        homeserverUrl: HS,
        enforcement: { mode: 'relay', policyId: 'p1', sendRoute: '/api/matrix/send' },
      },
      NS,
      { requireEnforcement: true },
    );
    strictTransport.mutate(() => {});
    strictTransport.send('!enc:chat.example.org', 'blocked');
    await Promise.resolve();
    expect(sendEventSpy).not.toHaveBeenCalled();
    expect(warnSpy).toHaveBeenCalled();
    strictTransport.stop();

    // 2. Enabled allowDirectEncryptedRooms sends & redacts encrypted rooms directly while keeping clear rooms on relay.
    const hybridTransport = await createMatrixMessaging(
      {
        webId: 'https://id.example/alice',
        mxid: ALICE,
        accessToken: 't',
        deviceId: 'D',
        homeserverUrl: HS,
        enforcement: {
          mode: 'relay',
          policyId: 'p1',
          sendRoute: '/api/matrix/send',
          allowDirectEncryptedRooms: true,
        },
      },
      NS,
      { requireEnforcement: true },
    );
    hybridTransport.mutate(() => {});
    hybridTransport.send('!enc:chat.example.org', 'hello e2ee');
    hybridTransport.remove?.('!enc:chat.example.org', '$msg-1');
    hybridTransport.send(ROOM, 'hello clear');
    await Promise.resolve();
    await Promise.resolve();

    expect(sendEventSpy).toHaveBeenCalledWith('!enc:chat.example.org', 'm.room.message', {
      msgtype: 'm.text',
      body: 'hello e2ee',
    });
    expect(redactEventSpy).toHaveBeenCalledWith('!enc:chat.example.org', '$msg-1');
    expect(fetchMock.mock.calls.some(([url]) => String(url).endsWith('/api/matrix/send'))).toBe(true);
    expect(sendEventSpy).toHaveBeenCalledTimes(1);
    hybridTransport.stop();
  });
});
