import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as sdk from 'matrix-js-sdk';
import { matrixEventActorOf } from '../src/backend/index.js';
import { createMatrixMessaging, type MatrixMessagingOptions } from '../src/client.js';

// An event a relay identity sent carries the relay's author stamp, exactly as
// a bot event does. With `relayIdentityServer` the stamp is trusted from a
// relay identity on that server, and from nothing else new.

const SERVER = 'chat.example.org';
const HS = 'http://hs.test';
const BOT = '@relay:chat.example.org';
const RA = '@p_r_abcdefghijklmnopqrstuvwxyz:chat.example.org';
const RA_ELSEWHERE = '@p_r_abcdefghijklmnopqrstuvwxyz:evil.example.org';
const ALICE = '@p_aliceaaaaaaaaaaaaaaaaaaaaaa:chat.example.org';
const MALLORY = '@p_malloryaaaaaaaaaaaaaaaaaaa:chat.example.org';
const ROOM = '!moderated:chat.example.org';
const FIELD = 'org.example.actor';
const stamped = (actor: string, body = 'x') => ({ msgtype: 'm.text', body, [FIELD]: { id: actor, name: 'Stamped' } });

describe('backend matrixEventActorOf', () => {
  const opts = { relayUserIds: [BOT], actorContentField: FIELD, relayIdentityServer: SERVER };
  it('trusts the stamp from a relay identity on the server, and from the bot (control)', () => {
    expect(matrixEventActorOf({ sender: RA, content: stamped(ALICE) }, opts)).toBe(ALICE);
    expect(matrixEventActorOf({ sender: BOT, content: stamped(ALICE) }, opts)).toBe(ALICE);
  });
  it('a forged stamp from a person, or from a look-alike on another server, is its own author', () => {
    expect(matrixEventActorOf({ sender: MALLORY, content: stamped(ALICE) }, opts)).toBe(MALLORY);
    expect(matrixEventActorOf({ sender: RA_ELSEWHERE, content: stamped(ALICE) }, opts)).toBe(RA_ELSEWHERE);
    expect(matrixEventActorOf({ sender: `${RA}x`, content: stamped(ALICE) }, opts)).toBe(`${RA}x`);
  });
  it('without relayIdentityServer a relay identity is its own author, as before', () => {
    expect(matrixEventActorOf({ sender: RA, content: stamped(ALICE) }, { relayUserIds: [BOT], actorContentField: FIELD })).toBe(RA);
  });
  it('a relay identity event without a stamp or with an empty stamp id is the relay identity', () => {
    expect(matrixEventActorOf({ sender: RA, content: { body: 'x' } }, opts)).toBe(RA);
    expect(matrixEventActorOf({ sender: RA, content: { body: 'x', [FIELD]: { id: '' } } }, opts)).toBe(RA);
  });
});

let ignored: string[] = [];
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

async function open(viewer: string, events: ReturnType<typeof raw>[], options: MatrixMessagingOptions) {
  const client = sdk.createClient({ baseUrl: HS, userId: viewer, accessToken: 't', deviceId: 'D' });
  const room = new sdk.Room(ROOM, client, viewer);
  room.currentState.setStateEvents([
    new sdk.MatrixEvent({
      type: 'm.room.power_levels',
      state_key: '',
      sender: BOT,
      room_id: ROOM,
      event_id: '$pl',
      content: { users: { [RA]: 50 }, events_default: 50, users_default: 0 },
    }),
  ]);
  const mapper = client.getEventMapper();
  await room.addLiveEvents(events.map((e) => mapper(e as never)), { addToState: false } as never);
  vi.spyOn(sdk.MatrixClient.prototype, 'getRooms').mockImplementation(() => [room]);
  const transport = await createMatrixMessaging(
    { webId: 'https://id.example/me', mxid: viewer, accessToken: 't', deviceId: 'D', homeserverUrl: HS },
    { serverName: SERVER, actorContentField: FIELD, botUserIds: [BOT] },
    options
  );
  transport.mutate(() => {});
  const view = () => transport.messages(ROOM).map((m) => ({ id: m.id, author: m.author.id, text: m.text, edited: m.edited }));
  return { transport, view };
}

const edit = (id: string, sender: string, actor: string, target: string, body: string) =>
  raw(id, sender, {
    msgtype: 'm.text',
    body: `* ${body}`,
    'm.new_content': { msgtype: 'm.text', body },
    'm.relates_to': { rel_type: 'm.replace', event_id: target },
    [FIELD]: { id: actor },
  });

describe('client with relayIdentityServer', () => {
  it('a relay identity event is the stamped author: authorship, edits and ignore filtering', async () => {
    const events = [
      raw('$a', RA, stamped(ALICE, 'hello')),
      edit('$e', RA, ALICE, '$a', 'hello again'),
      raw('$f', MALLORY, stamped(ALICE, 'forged by a person')),
      raw('$g', RA_ELSEWHERE, stamped(ALICE, 'forged elsewhere')),
    ];
    const { transport, view } = await open(ALICE, events, { relayIdentityServer: SERVER });
    expect(view()).toEqual([
      { id: '$a', author: ALICE, text: 'hello again', edited: true },
      { id: '$f', author: MALLORY, text: 'forged by a person', edited: undefined },
      { id: '$g', author: RA_ELSEWHERE, text: 'forged elsewhere', edited: undefined },
    ]);
    transport.stop();

    ignored = [ALICE];
    const hidden = await open(MALLORY, events, { relayIdentityServer: SERVER, hideIgnoredActors: true });
    expect(hidden.view().map((m) => m.id)).toEqual(['$f', '$g']);
    hidden.transport.stop();
  });

  it("a person's direct edit of a relay identity's event does not apply", async () => {
    const events = [raw('$a', RA, stamped(ALICE, 'hello')), edit('$m', MALLORY, MALLORY, '$a', 'hijacked')];
    const { transport, view } = await open(ALICE, events, { relayIdentityServer: SERVER });
    expect(view()[0]).toMatchObject({ id: '$a', author: ALICE, text: 'hello' });
    transport.stop();
  });

  it('an empty author stamp id falls back to the transport sender (control: valid stamp resolves)', async () => {
    const { transport, view } = await open(
      ALICE,
      [
        raw('$empty', RA, { msgtype: 'm.text', body: 'empty', [FIELD]: { id: '' } }),
        raw('$ok', RA, stamped(ALICE, 'ok')),
      ],
      { relayIdentityServer: SERVER },
    );
    expect(view()).toEqual([
      { id: '$empty', author: RA, text: 'empty', edited: undefined },
      { id: '$ok', author: ALICE, text: 'ok', edited: undefined },
    ]);
    transport.stop();
  });

  it('control: without the option a relay identity is its own author, as before', async () => {
    const { transport, view } = await open(ALICE, [raw('$a', RA, stamped(ALICE, 'hello'))], {});
    expect(view()).toEqual([{ id: '$a', author: RA, text: 'hello', edited: undefined }]);
    transport.stop();
  });

  it('hideIgnoredActors hides RA-only ignores and WebID-stamped bot events (control: non-ignored user stays visible)', async () => {
    const { mxidForWebId } = await import('../src/mxid.js');
    const BOB_WEBID = 'https://id.example/bob';
    const BOB_MXID = await mxidForWebId(BOB_WEBID, SERVER);
    const CAROL_WEBID = 'https://id.example/carol';
    const events = [
      raw('$a', BOT, stamped(ALICE, 'alice ok')),
      raw('$b_ra', RA, stamped(BOB_MXID, 'bob via ra')),
      raw('$b_webid', BOT, stamped(BOB_WEBID, 'bob via bot webid')),
      raw('$c_webid', BOT, stamped(CAROL_WEBID, 'carol via bot webid')),
    ];
    ignored = [RA, BOB_MXID];
    const hidden = await open(MALLORY, events, { relayIdentityServer: SERVER, hideIgnoredActors: true });
    await new Promise((r) => setTimeout(r, 20));
    expect(hidden.view().map((m) => m.id)).toEqual(['$a', '$c_webid']);
    hidden.transport.stop();
  });

  it('createMatrixMessaging honors session.enforcement.actorContentField when namespace.actorContentField is omitted', async () => {
    const client = sdk.createClient({ baseUrl: HS, userId: ALICE, accessToken: 't', deviceId: 'D' });
    const room = new sdk.Room(ROOM, client, ALICE);
    room.currentState.setStateEvents([
      new sdk.MatrixEvent({ type: 'm.room.power_levels', state_key: '', sender: BOT, room_id: ROOM, event_id: '$pl', content: { users: { [BOT]: 100 }, events_default: 50, users_default: 0 } }),
      new sdk.MatrixEvent({ type: 'org.example.room', state_key: '', sender: BOT, room_id: ROOM, event_id: '$m', content: { tier: 'personal' } }),
    ]);
    const mapper = client.getEventMapper();
    await room.addLiveEvents([mapper(raw('$x', RA, { msgtype: 'm.text', body: 'hi', 'org.custom.actor': { id: ALICE } }) as never)], { addToState: false } as never);
    vi.spyOn(sdk.MatrixClient.prototype, 'getRooms').mockReturnValue([room]);
    const transport = await createMatrixMessaging(
      {
        webId: 'https://id.example/me',
        mxid: ALICE,
        accessToken: 't',
        deviceId: 'D',
        homeserverUrl: HS,
        enforcement: { mode: 'relay', policyId: 'pol', sendRoute: '/api/send', actorContentField: 'org.custom.actor' },
      },
      { serverName: SERVER, botUserIds: [BOT] },
      { relayIdentityServer: SERVER },
    );
    transport.mutate(() => {});
    expect(transport.messages(ROOM)[0]?.author.id).toBe(ALICE);
    transport.stop();
  });

  it('hideIgnoredActors normalizes uppercase scheme, padding, and trailing slash on WebID stamps, and ignores blank namespace actorContentField', async () => {
    const { mxidForWebId } = await import('../src/mxid.js');
    const ME = 'https://id.example/me';
    const BOB_WEBID = 'https://id.example/bob';
    const BOB_MXID = await mxidForWebId(BOB_WEBID, SERVER);
    ignored = [BOB_MXID];
    const events = [
      raw('$me_slash', BOT, stamped(`${ME}/`, 'mine')),
      raw('$bob_upper', BOT, stamped('HTTPS://id.example/bob', 'upper')),
      raw('$bob_space', BOT, stamped(' https://id.example/bob/ ', 'space')),
    ];
    const client = sdk.createClient({ baseUrl: HS, userId: MALLORY, accessToken: 't', deviceId: 'D' });
    const room = new sdk.Room(ROOM, client, MALLORY);
    room.currentState.setStateEvents([
      new sdk.MatrixEvent({ type: 'm.room.power_levels', state_key: '', sender: BOT, room_id: ROOM, event_id: '$pl', content: { users: { [BOT]: 100 }, events_default: 50, users_default: 0 } }),
      new sdk.MatrixEvent({ type: 'org.example.room', state_key: '', sender: BOT, room_id: ROOM, event_id: '$m', content: { tier: 'personal' } }),
    ]);
    const mapper = client.getEventMapper();
    await room.addLiveEvents(events.map((e) => mapper(e as never)), { addToState: false } as never);
    vi.spyOn(sdk.MatrixClient.prototype, 'getRooms').mockReturnValue([room]);
    vi.spyOn(sdk.MatrixClient.prototype, 'getIgnoredUsers').mockReturnValue(ignored);
    const t = await createMatrixMessaging(
      {
        webId: ME,
        mxid: MALLORY,
        accessToken: 't',
        deviceId: 'D',
        homeserverUrl: HS,
        enforcement: { mode: 'relay', policyId: 'pol', sendRoute: '/api/send', actorContentField: FIELD },
      },
      { serverName: SERVER, botUserIds: [BOT], actorContentField: '   ' },
      { relayIdentityServer: SERVER, hideIgnoredActors: true },
    );
    t.mutate(() => {});
    // Own trailing-slash event shows immediately on tick 1; Bob's uppercase and padded WebIDs stay hidden.
    expect(t.messages(ROOM).map((m) => m.id)).toEqual(['$me_slash']);
    await new Promise((r) => setTimeout(r, 20));
    expect(t.messages(ROOM).map((m) => m.id)).toEqual(['$me_slash']);
    t.stop();
  });

  it('malformed WebID stamps stay visible immediately without re-entrant recursion (control: valid ignored WebID stays hidden)', async () => {
    const { mxidForWebId } = await import('../src/mxid.js');
    const BOB_WEBID = 'https://id.example/bob';
    const BOB_MXID = await mxidForWebId(BOB_WEBID, SERVER);
    ignored = [BOB_MXID];
    const events = [
      raw('$bad', BOT, stamped('https://bad host', 'malformed')),
      raw('$bob', BOT, stamped(BOB_WEBID, 'bob')),
      ...Array.from({ length: 1500 }, (_, i) => raw(`$bad_${i}`, BOT, stamped(`https://bad host ${i}`, `m${i}`))),
    ];
    const client = sdk.createClient({ baseUrl: HS, userId: MALLORY, accessToken: 't', deviceId: 'D' });
    const room = new sdk.Room(ROOM, client, MALLORY);
    room.currentState.setStateEvents([
      new sdk.MatrixEvent({ type: 'm.room.power_levels', state_key: '', sender: BOT, room_id: ROOM, event_id: '$pl', content: { users: { [BOT]: 100 }, events_default: 50, users_default: 0 } }),
      new sdk.MatrixEvent({ type: 'org.example.room', state_key: '', sender: BOT, room_id: ROOM, event_id: '$m', content: { tier: 'personal' } }),
    ]);
    const mapper = client.getEventMapper();
    await room.addLiveEvents(events.map((e) => mapper(e as never)), { addToState: false } as never);
    vi.spyOn(sdk.MatrixClient.prototype, 'getRooms').mockReturnValue([room]);
    vi.spyOn(sdk.MatrixClient.prototype, 'getIgnoredUsers').mockReturnValue(ignored);
    const t = await createMatrixMessaging(
      { webId: 'https://id.example/me', mxid: MALLORY, accessToken: 't', deviceId: 'D', homeserverUrl: HS },
      { serverName: SERVER, botUserIds: [BOT], actorContentField: FIELD },
      { relayIdentityServer: SERVER, hideIgnoredActors: true },
    );
    expect(() => t.mutate(() => {})).not.toThrow();
    const ids = t.messages(ROOM).map((m) => m.id);
    expect(ids).toContain('$bad');
    expect(ids).toContain('$bad_1499');
    expect(ids).not.toContain('$bob');
    await new Promise((r) => setTimeout(r, 20));
    expect(t.messages(ROOM).map((m) => m.id)).not.toContain('$bob');
    t.stop();
  });
});
