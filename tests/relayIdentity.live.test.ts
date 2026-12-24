import { readFileSync } from 'node:fs';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  matrixMxidFor,
  relayMxidFor,
  removeRelayIdentityFromRoom,
  sendAsRelayIdentity,
  type MatrixBridgeConfig,
} from '../src/backend/index.js';
import { resetRelayIdentityCachesForTests } from '../src/backend/relay.js';

/**
 * Live check against a local Continuwuity (opt-in, never in CI):
 *
 *   MATRIX_LIVE_RELAY=1 MATRIX_LIVE_REGISTRATION=<appservice registration yaml> \
 *     npx vitest run tests/relayIdentity.live.test.ts
 *
 * The appservice token is read here from the registration file and never
 * printed. Test accounts use the `p_zz_` prefix (the poster's relay identity is
 * derived, `p_r_…`); the poster's relay identity acts by masquerade only and
 * never holds a device, while the two viewers sign in for `/sync` and sign out
 * in `afterAll`.
 */
const LIVE = process.env.MATRIX_LIVE_RELAY === '1';
const HS = process.env.MATRIX_LIVE_HS_URL ?? 'http://127.0.0.1:4148';
const REGISTRATION = process.env.MATRIX_LIVE_REGISTRATION;
const SKIP_REASON = !LIVE
  ? ' (skipped: set MATRIX_LIVE_RELAY=1 to run)'
  : !REGISTRATION
    ? ' (skipped: set MATRIX_LIVE_REGISTRATION to the appservice registration yaml)'
    : '';
if (LIVE && !REGISTRATION) console.warn(`[relay live test]${SKIP_REASON}`);

const POSTER = 'https://relay-live.serve.test/p_zz/poster#me';
const IGNORER = 'p_zz_relay_ignorer';
const CONTROL = 'p_zz_relay_control';
const ACTOR = 'cm.linked.actor';

let token = '';
let server = '';
let bot = '';
let roomId = '';
let config: MatrixBridgeConfig;
let A = '';
let RA = '';
const id = (localpart: string) => `@${localpart}:${server}`;
const allow = { mayJoin: async () => true };

// Sync needs a device on Continuwuity, so the two viewers sign in for the check and sign out after it.
const viewerTokens = new Map<string, string>();

async function call(method: string, path: string, body?: unknown, asUser?: string): Promise<{ status: number; json: any }> {
  const own = asUser ? viewerTokens.get(asUser) : undefined;
  const query = asUser && !own ? `${path.includes('?') ? '&' : '?'}user_id=${encodeURIComponent(asUser)}` : '';
  const res = await fetch(`${HS}/_matrix/client/v3${path}${query}`, {
    method,
    headers: { Authorization: `Bearer ${own ?? token}`, 'Content-Type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  return { status: res.status, json: await res.json().catch(() => undefined) };
}

const roomPath = () => `/rooms/${encodeURIComponent(roomId)}`;

async function sync(user: string, since?: string) {
  const filter = encodeURIComponent(JSON.stringify({ room: { rooms: [roomId], timeline: { limit: 50 } } }));
  const res = await call('GET', `/sync?timeout=0&filter=${filter}${since ? `&since=${encodeURIComponent(since)}` : ''}`, undefined, user);
  expect(res.status).toBe(200);
  const joined = res.json.rooms?.join?.[roomId];
  return {
    next: res.json.next_batch as string,
    events: (joined?.timeline?.events ?? []) as { event_id: string; sender: string; type: string }[],
    notifications: joined?.unread_notifications?.notification_count as number | undefined,
  };
}

async function messages(user: string) {
  const res = await call('GET', `${roomPath()}/messages?dir=b&limit=100`, undefined, user);
  expect(res.status).toBe(200);
  return res.json.chunk as { event_id: string; sender: string; type: string }[];
}

let prevAsToken: string | undefined;
let prevHsUrl: string | undefined;
describe.skipIf(SKIP_REASON !== '')(`relay identities on the local homeserver${SKIP_REASON}`, () => {
  beforeAll(async () => {
    const yaml = readFileSync(REGISTRATION!, 'utf8');
    token = yaml.match(/^as_token:\s*"([^"]+)"/m)?.[1] ?? '';
    expect(token).not.toBe('');
    prevAsToken = process.env.MATRIX_AS_TOKEN;
    prevHsUrl = process.env.MATRIX_HS_URL;
    process.env.MATRIX_AS_TOKEN = token;
    process.env.MATRIX_HS_URL = HS;
    resetRelayIdentityCachesForTests();
    const whoami = await call('GET', '/account/whoami');
    bot = whoami.json.user_id;
    server = bot.slice(bot.indexOf(':') + 1);
    config = { serverName: server, relayIdentities: true, recordRelayIdentity: async () => undefined };
    [A, RA] = await Promise.all([matrixMxidFor(POSTER, config), relayMxidFor(POSTER, config)]);

    for (const localpart of [IGNORER, CONTROL]) {
      const reg = await call('POST', '/register', { type: 'm.login.application_service', username: localpart, inhibit_login: true });
      expect([200, 400]).toContain(reg.status); // 400 M_USER_IN_USE: reused from an earlier run
      const login = await call('POST', '/login', { type: 'm.login.application_service', identifier: { type: 'm.id.user', user: localpart } });
      expect(login.status).toBe(200);
      viewerTokens.set(id(localpart), login.json.access_token);
    }
    // A moderated room as the package's hosts make them (room v12: the bot is not listed).
    const created = await call('POST', '/createRoom', {
      preset: 'private_chat',
      name: 'p_zz relay identities live check',
      power_level_content_override: {
        users: {},
        users_default: 0,
        events_default: 50,
        state_default: 100,
        invite: 100,
        kick: 100,
        ban: 100,
        redact: 100,
      },
    });
    expect(created.status).toBe(200);
    roomId = created.json.room_id;
    for (const localpart of [IGNORER, CONTROL]) {
      expect((await call('POST', `${roomPath()}/invite`, { user_id: id(localpart) })).status).toBe(200);
      expect((await call('POST', `${roomPath()}/join`, {}, id(localpart))).status).toBe(200);
    }
    // The ignorer names the poster's main id and relay identity, as reconcileMatrixIgnores does with relayIdentities.
    const put = await call('PUT', `/user/${encodeURIComponent(id(IGNORER))}/account_data/m.ignored_user_list`, { ignored_users: { [A]: {}, [RA]: {} } }, id(IGNORER));
    expect(put.status).toBe(200);
  });

  afterAll(async () => {
    if (roomId) {
      for (const user of [id(IGNORER), id(CONTROL), RA]) await call('POST', `${roomPath()}/leave`, {}, user);
      await call('PUT', `/user/${encodeURIComponent(id(IGNORER))}/account_data/m.ignored_user_list`, { ignored_users: {} }, id(IGNORER));
      await call('POST', `${roomPath()}/leave`, {});
    }
    // Sign the viewers out everywhere and check nothing is left.
    for (const user of [...viewerTokens.keys()]) {
      await call('POST', '/logout/all', {}, user);
      viewerTokens.delete(user);
      expect((await call('GET', '/devices', undefined, user)).json?.devices ?? []).toEqual([]);
    }
    if (prevAsToken === undefined) delete process.env.MATRIX_AS_TOKEN;
    else process.env.MATRIX_AS_TOKEN = prevAsToken;
    if (prevHsUrl === undefined) delete process.env.MATRIX_HS_URL;
    else process.env.MATRIX_HS_URL = prevHsUrl;
  });

  it('first post goes as the relay identity; the ignorer receives nothing and their count stays; the control person sees it', async () => {
    const [before, beforeControl] = await Promise.all([sync(id(IGNORER)), sync(id(CONTROL))]);
    const result = await sendAsRelayIdentity(
      {
        webId: POSTER,
        roomId,
        eventType: 'm.room.message',
        content: { msgtype: 'm.text', body: 'relay live: hello', [ACTOR]: { id: A, name: 'ZZ poster' } },
        txnId: `zz-live-${Date.now()}`,
        displayName: 'ZZ poster',
      },
      config, allow
    );
    expect(result).toMatchObject({ sender: RA, via: 'relay-identity' });

    // The host can map the relay identity back to its WebID.
    expect((await call('GET', `/user/${encodeURIComponent(RA)}/account_data/cm.linked.webid`, undefined, RA)).json).toEqual({ webId: POSTER });

    // The levels were extended, not rebuilt: the bot is still unlisted, the relay identity is at 50.
    const levels = await call('GET', `${roomPath()}/state/m.room.power_levels/`);
    expect(levels.json.users).toEqual({ [RA]: 50 });
    expect(levels.json.events_default).toBe(50);

    const [after, afterControl] = await Promise.all([sync(id(IGNORER), before.next), sync(id(CONTROL), beforeControl.next)]);
    expect(after.events.some((e) => e.event_id === result.eventId)).toBe(false);
    expect(after.events.some((e) => e.sender === RA && e.type === 'm.room.message')).toBe(false);
    expect((await messages(id(IGNORER))).some((e) => e.event_id === result.eventId)).toBe(false);
    const ignorerCount = (await sync(id(IGNORER))).notifications ?? 0;
    expect(ignorerCount).toBe(before.notifications ?? 0);

    expect(afterControl.events.find((e) => e.event_id === result.eventId)).toMatchObject({ sender: RA });
    expect((await messages(id(CONTROL))).some((e) => e.event_id === result.eventId)).toBe(true);
    expect((await sync(id(CONTROL))).notifications ?? 0).toBeGreaterThan(beforeControl.notifications ?? 0);

    // A retry after a restart (no process caches) is the same event: the homeserver deduplicates the txnId per sender.
    resetRelayIdentityCachesForTests();
    const txnId = `zz-live-retry-${Date.now()}`;
    const send = () =>
      sendAsRelayIdentity(
        { webId: POSTER, roomId, eventType: 'm.room.message', content: { msgtype: 'm.text', body: 'relay live: once', [ACTOR]: { id: A } }, txnId },
        config, allow
      );
    const first = await send();
    resetRelayIdentityCachesForTests();
    expect((await send()).eventId).toBe(first.eventId);

    // An edit and a redaction go as the relay identity, and stay hidden from the ignorer.
    const mark = await sync(id(IGNORER));
    const edited = await sendAsRelayIdentity(
      {
        webId: POSTER,
        roomId,
        eventType: 'm.room.message',
        content: {
          msgtype: 'm.text',
          body: '* relay live: hello again',
          'm.new_content': { msgtype: 'm.text', body: 'relay live: hello again' },
          'm.relates_to': { rel_type: 'm.replace', event_id: result.eventId },
          [ACTOR]: { id: A },
        },
        txnId: `zz-live-edit-${Date.now()}`,
      },
      config, allow
    );
    expect(edited).toMatchObject({ sender: RA, via: 'relay-identity' });
    const redacted = await sendAsRelayIdentity(
      { webId: POSTER, roomId, eventType: 'm.room.redaction', content: { redacts: first.eventId }, txnId: `zz-live-redact-${Date.now()}` },
      config, allow
    );
    expect(redacted).toMatchObject({ sender: RA, via: 'relay-identity' });
    const later = await sync(id(IGNORER), mark.next);
    // Continuwuity 26.7.1 still delivers an ignored sender's redaction events (content-free, and
    // naming only events the ignorer never received); everything else from the relay identity is dropped.
    expect(later.events.filter((e) => e.sender === RA).map((e) => e.type)).toEqual(['m.room.redaction']);
    expect(later.events.some((e) => e.event_id === edited.eventId)).toBe(false);
    expect((await sync(id(IGNORER))).notifications ?? 0).toBe(before.notifications ?? 0);

    // The relay identity never got a device.
    const devices = await call('GET', '/devices', undefined, RA);
    expect(devices.json.devices ?? []).toEqual([]);
  });

  it('removal kicks the relay identity and drops its entry; a refusing mayJoin then keeps it out', async () => {
    expect(await removeRelayIdentityFromRoom(POSTER, roomId, config, { reason: 'p_zz live check' })).toEqual({
      relayMxid: RA,
      kicked: true,
      levelRemoved: true,
    });
    expect((await call('GET', `${roomPath()}/state/m.room.member/${encodeURIComponent(RA)}`)).json?.membership).toBe('leave');
    expect((await call('GET', `${roomPath()}/state/m.room.power_levels/`)).json.users).toEqual({});
    expect(await removeRelayIdentityFromRoom(POSTER, roomId, config)).toEqual({ relayMxid: RA, kicked: false, levelRemoved: false });
    await expect(
      sendAsRelayIdentity(
        { webId: POSTER, roomId, eventType: 'm.room.message', content: { msgtype: 'm.text', body: 'refused', [ACTOR]: { id: A } }, txnId: `zz-live-refused-${Date.now()}` },
        config,
        { mayJoin: async () => false },
      ),
    ).rejects.toMatchObject({ kind: 'forbidden', step: 'invite' });
    expect((await call('GET', `${roomPath()}/state/m.room.member/${encodeURIComponent(RA)}`)).json?.membership).toBe('leave');
  });

  it('control: a person at level 0 cannot post in the room directly', async () => {
    const direct = await call('PUT', `${roomPath()}/send/m.room.message/zz-direct-${Date.now()}`, { msgtype: 'm.text', body: 'direct' }, id(CONTROL));
    expect(direct.status).toBe(403);
  });
});
