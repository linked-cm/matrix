import { createModeratedRoomPowerLevels } from '../src/backend/enforcement.js';
import { baseHomeserver, json, SERVER, type FakeRequest } from './fakeHomeserver.js';

/**
 * The shared fake homeserver (`fakeHomeserver.ts`) with rooms, modelled on
 * Continuwuity 26.7.1 as probed: registration honouring `inhibit_login`,
 * masquerade (`?user_id=`, allowed even for an unregistered namespaced user,
 * as Continuwuity does), membership, power levels enforced on sends, room
 * v12's refusal of a levels event listing the creator, the 65535-byte event
 * limit counting `prev_content`, `prev_content` and `redacted_because` on
 * fetched events, per-sender transaction ids on sends (redactions are not
 * deduplicated), and the `m.ignored_user_list` filter on what a person sees.
 */
export { AS_TOKEN, SERVER, type Fault } from './fakeHomeserver.js';
export const BOT = `@relay:${SERVER}`;

export interface FakeEvent {
  event_id: string;
  room_id?: string;
  sender: string;
  type: string;
  state_key?: string;
  content: Record<string, unknown>;
  redacts?: string;
}

interface FakeRoom {
  levels: Record<string, any>;
  members: Map<string, string>;
  events: FakeEvent[];
  txns: Map<string, string>;
}

export function relayHomeserver(options: { delay?: boolean; whoami?: string } = {}) {
  const rooms = new Map<string, FakeRoom>();
  const displayNames = new Map<string, string>();
  const ignored = new Map<string, Set<string>>();
  const stateEvents = new Map<string, Record<string, unknown>>();
  let counter = 0;
  const bytes = (value: unknown) => new TextEncoder().encode(JSON.stringify(value)).byteLength;

  // Room v12: the creator (the bot) has unlimited power and is never in `users`.
  const levelOf = (room: FakeRoom, user: string) =>
    user === BOT
      ? Infinity
      : Object.prototype.hasOwnProperty.call(room.levels.users ?? {}, user)
      ? room.levels.users[user]
      : (room.levels.users_default ?? 0);
  const required = (room: FakeRoom, type: string) => room.levels.events?.[type] ?? room.levels.events_default ?? 0;

  function route({ method, path, user, body }: FakeRequest): Response | undefined {
    const actor = user ?? BOT;
    let m: RegExpMatchArray | null;
    if (method === 'GET' && path === '/account/whoami') return json(200, { user_id: options.whoami ?? BOT });
    if ((m = path.match(/^\/profile\/([^/]+)\/displayname$/)) && method === 'PUT') {
      if (actor !== m[1]) return json(403, { errcode: 'M_FORBIDDEN' });
      displayNames.set(m[1]!, body.displayname);
      return json(200, {});
    }
    if ((m = path.match(/^\/rooms\/([^/]+)\/(.*)$/))) {
      const room = rooms.get(m[1]!);
      if (!room) return json(404, { errcode: 'M_NOT_FOUND' });
      const rest = m[2]!;
      let r: RegExpMatchArray | null;
      if (rest === 'state/m.room.power_levels/') {
        if (method === 'GET') return json(200, structuredClone(room.levels));
        if (actor !== BOT) return json(403, { errcode: 'M_FORBIDDEN' });
        // Room v12: the creator may not be listed in `users`.
        if (Object.prototype.hasOwnProperty.call(body.users ?? {}, BOT)) {
          return json(403, { errcode: 'M_FORBIDDEN', error: 'creator in users' });
        }
        if (bytes(body) + bytes(room.levels) + 500 > 65535) return json(413, { errcode: 'M_TOO_LARGE' });
        const event_id = `$pl${++counter}`;
        stateEvents.set(event_id, { event_id, sender: actor, type: 'm.room.power_levels', state_key: '', content: structuredClone(body), unsigned: { prev_content: structuredClone(room.levels) } });
        room.levels = structuredClone(body);
        return json(200, { event_id });
      }
      if ((r = rest.match(/^state\/m\.room\.member\/(.+)$/)) && method === 'GET') {
        const membership = room.members.get(r[1]!);
        return membership ? json(200, { membership }) : json(404, { errcode: 'M_NOT_FOUND' });
      }
      if (rest === 'invite' && method === 'POST') {
        if (room.members.get(actor) !== 'join') return json(403, { errcode: 'M_FORBIDDEN' });
        if (room.members.get(body.user_id) === 'ban') return json(403, { errcode: 'M_FORBIDDEN' });
        room.members.set(body.user_id, 'invite');
        return json(200, {});
      }
      if (rest === 'kick' && method === 'POST') {
        const now = room.members.get(body.user_id);
        if (actor !== BOT || (now !== 'join' && now !== 'invite' && now !== 'knock')) return json(403, { errcode: 'M_FORBIDDEN' });
        room.members.set(body.user_id, 'leave');
        return json(200, {});
      }
      if (rest === 'join' && method === 'POST') {
        const now = room.members.get(actor);
        if (now !== 'invite' && now !== 'join') return json(403, { errcode: 'M_FORBIDDEN' });
        room.members.set(actor, 'join');
        return json(200, { room_id: m[1] });
      }
      if ((r = rest.match(/^event\/(.+)$/)) && method === 'GET') {
        const event = room.events.find((e) => e.event_id === r![1]) ?? stateEvents.get(r[1]!);
        return event ? json(200, structuredClone(event)) : json(404, { errcode: 'M_NOT_FOUND' });
      }
      if ((r = rest.match(/^send\/([^/]+)\/([^/]+)$/)) && method === 'PUT') {
        const [, type, txn] = r as unknown as [string, string, string];
        if (room.members.get(actor) !== 'join') return json(403, { errcode: 'M_FORBIDDEN' });
        const key = `${actor}\n${txn}`;
        const seen = room.txns.get(key);
        if (seen) return json(200, { event_id: seen });
        if (levelOf(room, actor) < required(room, type)) return json(403, { errcode: 'M_FORBIDDEN' });
        const event_id = `$e${++counter}`;
        room.events.push({ event_id, room_id: m[1], sender: actor, type, content: structuredClone(body) });
        room.txns.set(key, event_id);
        return json(200, { event_id });
      }
      if ((r = rest.match(/^redact\/([^/]+)\/([^/]+)$/)) && method === 'PUT') {
        const target = room.events.find((e) => e.event_id === r![1]);
        if (room.members.get(actor) !== 'join') return json(403, { errcode: 'M_FORBIDDEN' });
        if (levelOf(room, actor) < required(room, 'm.room.redaction')) return json(403, { errcode: 'M_FORBIDDEN' });
        if (target && target.sender !== actor && levelOf(room, actor) < (room.levels.redact ?? 50)) {
          return json(403, { errcode: 'M_FORBIDDEN' });
        }
        const event_id = `$r${++counter}`;
        const content = typeof body?.reason === 'string' ? { reason: body.reason } : {};
        room.events.push({ event_id, room_id: m[1], sender: actor, type: 'm.room.redaction', content, redacts: r[1] });
        if (target) {
          target.content = {};
          (target as any).unsigned = { redacted_because: { event_id, sender: actor, type: 'm.room.redaction' } };
        }
        return json(200, { event_id });
      }
    }
    return undefined;
  }

  const base = baseHomeserver({
    delay: options.delay,
    strictRegister: true,
    route,
    unknown: () => json(404, { errcode: 'M_UNRECOGNIZED' }),
  });
  return {
    ...base,
    registered: base.accounts,
    rooms,
    displayNames,
    /** Account data `type` of `mxid`. */
    accountData: (mxid: string, type: string) => base.get(mxid, type),
    /** A moderated room the bot created (room v12: the bot is not in `users`). */
    room(roomId: string, levels: Record<string, any> = {}) {
      const room: FakeRoom = {
        levels: {
          ...createModeratedRoomPowerLevels({ relayUserId: BOT }),
          users: {}, // room v12: the creator is not listed
          // What Continuwuity adds to a created room's levels.
          events: { 'm.room.power_levels': 100, 'm.room.tombstone': 150 },
          notifications: { room: 100 },
          ...levels,
        },
        members: new Map([[BOT, 'join']]),
        events: [],
        txns: new Map(),
      };
      rooms.set(roomId, room);
      return room;
    },
    /** The bot posting directly (older, bot-sent history). */
    botPost(roomId: string, content: Record<string, unknown>) {
      const room = rooms.get(roomId)!;
      const event_id = `$b${++counter}`;
      room.events.push({ event_id, sender: BOT, type: 'm.room.message', content });
      return event_id;
    },
    /** Someone joined and sending directly at a level they were given. */
    directPost(roomId: string, sender: string, content: Record<string, unknown>) {
      const room = rooms.get(roomId)!;
      const event_id = `$d${++counter}`;
      room.events.push({ event_id, sender, type: 'm.room.message', content });
      return event_id;
    },
    ignore(viewer: string, ...others: string[]) {
      ignored.set(viewer, new Set([...(ignored.get(viewer) ?? []), ...others]));
    },
    /** What `viewer` receives from the room: the homeserver drops ignored senders' events. */
    visibleTo(viewer: string, roomId: string): FakeEvent[] {
      const list = ignored.get(viewer) ?? new Set<string>();
      return (rooms.get(roomId)?.events ?? []).filter((e) => !list.has(e.sender));
    },
  };
}
