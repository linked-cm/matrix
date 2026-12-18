/**
 * Relay identities — SERVER-ONLY. In a moderated room only the relay may post;
 * the browser posts to the host's enforced route, which stamps the author and
 * has the relay send. Sent by the bot, those events cannot be named by a
 * person's `m.ignored_user_list`. `sendAsRelayIdentity` sends them instead as
 * the author's relay identity (`@p_r_<26 base32>:<server>`, `relayMxidFor`),
 * a second Matrix account the appservice registers without a login and acts
 * as by masquerade, so ignore lists that name it (`relayIdentities` on the
 * bridge config) make the homeserver drop those events.
 *
 * Never a silent send as the wrong identity: every step that fails throws a
 * `MatrixRelayIdentityError` before anything is sent, and the only fallback,
 * a post sent by the bot when the room's power levels are full, is chosen
 * before the send and reported (`via: 'bot-room-full'`).
 */
import { canonicalWebId, isRelayIdentityMxid } from '../mxid.js';
import { DEFAULT_REGISTRATION_PATH, hs, MatrixBridgeError, matrixAsToken } from './bridge.js';
import { DEFAULT_MATRIX_ACTOR_FIELD } from './enforcement.js';
import type { MatrixBridgeConfig } from './identity.js';
import { matrixMxidFor, relayLocalpartFor } from './mxid.js';

/**
 * Why a relay-identity send did not happen.
 * - `invalid`: bad input (nothing was called).
 * - `not-configured`: no appservice token.
 * - `unreachable`: the homeserver did not answer.
 * - `refused`: the homeserver answered with an error.
 * - `forbidden`: the relay identity may not send here: banned from the room,
 *   muted (an entry at or below `users_default`), the room is locked for this
 *   event type, or the send level is at or above `state_default`. Never
 *   retried as the bot.
 * - `room-full`: an edit or redaction of a relay-identity event needs that
 *   identity's power level, and the room's levels are full.
 * - `not-own-event`: the edited or redacted event was sent neither by this
 *   person's relay identity nor by the relay bot, or does not exist.
 */
export type MatrixRelayIdentityErrorKind =
  | 'invalid'
  | 'not-configured'
  | 'unreachable'
  | 'refused'
  | 'forbidden'
  | 'room-full'
  | 'not-own-event';

/** The network step a `MatrixRelayIdentityError` came from. */
export type MatrixRelayIdentityStep =
  | 'kick'
  | 'whoami'
  | 'original'
  | 'register'
  | 'levels-read'
  | 'levels-write'
  | 'membership'
  | 'invite'
  | 'join'
  | 'send';

/** A relay-identity send that did not happen. Never swallowed: the host decides whether to retry (same `txnId`). */
export class MatrixRelayIdentityError extends MatrixBridgeError<MatrixRelayIdentityErrorKind> {
  /** The step that failed, when it was a homeserver call. */
  readonly step?: MatrixRelayIdentityStep;

  constructor(
    kind: MatrixRelayIdentityErrorKind,
    message: string,
    details: { status?: number; errcode?: string; cause?: unknown; step?: MatrixRelayIdentityStep } = {},
  ) {
    super(kind, message, details);
    this.name = 'MatrixRelayIdentityError';
    this.step = details.step;
  }
}

/** One event to send as a person's relay identity. */
export interface MatrixRelayIdentitySend {
  /** The author: a WebID the host has authenticated. */
  webId: string;
  roomId: string;
  /** A timeline event type. `m.room.redaction` redacts `content.redacts`. */
  eventType: string;
  /**
   * The event content, carrying the relay's author stamp
   * (`actorContentField`) on every event but a redaction. An `m.replace` edit
   * is sent as its original's sender.
   */
  content: Record<string, unknown>;
  /**
   * The host's transaction id. A retry with the same id reuses the sender
   * chosen first (within this process's last 10,000 sends) and the same
   * transaction id, so the homeserver keeps one event.
   */
  txnId: string;
  /** The relay identity's display name, set when given and changed. Cosmetic. */
  displayName?: string;
}

/** What `mayJoin` is asked about. */
export interface MatrixRelayIdentityJoinContext {
  webId: string;
  roomId: string;
  relayMxid: string;
}

/** Room facts the host knows. */
export interface MatrixRelayIdentityOptions {
  /**
   * The power level the relay identity gets in this room. Defaults to the
   * room's `events_default`. A level at or above the room's `state_default`
   * is refused. (The package never sends state as a relay identity; per-type
   * state levels in `events` are not checked.)
   */
  sendLevel?: number;
  /**
   * Host membership check, asked before the relay identity is invited or
   * joined to the room: on a first post, again immediately before the invite,
   * and after a send refused (403) on a relay identity that was ready, before
   * anything is resent. Anything but `true`, or a throw, is `forbidden` (step
   * `invite`): nothing is invited, joined or sent. Hosts with membership or
   * safeguarding rules must pass it; without it the package invites the
   * relay identity whenever it needs to.
   */
  mayJoin?: (context: MatrixRelayIdentityJoinContext) => boolean | Promise<boolean>;
  /** The relay's author stamp field. Defaults to `cm.linked.actor`. */
  actorContentField?: string;
}

/** What was sent, and as whom. */
export interface MatrixRelayIdentitySendResult {
  eventId: string;
  /** The Matrix sender: the relay identity, or the relay bot. */
  sender: string;
  /**
   * `relay-identity`: sent as the author's relay identity.
   * `bot-room-full`: a new event the room's power levels had no room for; the
   * bot sent it, stamped, so only clients hide it from people who ignore the
   * author.
   * `bot-original`: an edit or redaction of an event the bot sent (older
   * history), sent by the bot as before.
   */
  via: 'relay-identity' | 'bot-room-full' | 'bot-original';
}

const DEFAULT_USERS_LIMIT_BYTES = 30_000;
const MAX_REMEMBERED = 10_000;
const POWER_LEVELS = 'm.room.power_levels';
const REDACTION = 'm.room.redaction';

const isRecord = (value: unknown): value is Record<string, unknown> =>
  Boolean(value) && typeof value === 'object' && !Array.isArray(value);
const own = (record: Record<string, unknown>, key: string) =>
  Object.prototype.hasOwnProperty.call(record, key);
const isLevel = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value);
const bytes = (value: unknown) => new TextEncoder().encode(JSON.stringify(value)).byteLength;
const enc = encodeURIComponent;

/** Insert into a bounded map, dropping the oldest entries past `MAX_REMEMBERED`. */
function remember<K, V>(map: Map<K, V>, key: K, value: V): void {
  map.delete(key);
  map.set(key, value);
  while (map.size > MAX_REMEMBERED) map.delete(map.keys().next().value as K);
}

function invalid(message: string, cause?: unknown): MatrixRelayIdentityError {
  return new MatrixRelayIdentityError('invalid', `Matrix relay identity: ${message}`, { cause });
}

/** One homeserver call; a network failure is `unreachable`. */
async function call(
  step: MatrixRelayIdentityStep,
  method: 'GET' | 'PUT' | 'POST',
  path: string,
  token: string,
  asUser?: string,
  body?: unknown,
) {
  try {
    return await hs(path, body, token, asUser ? `?user_id=${enc(asUser)}` : '', method);
  } catch (cause) {
    throw new MatrixRelayIdentityError('unreachable', `Matrix relay identity failed (${step}): homeserver unreachable`, {
      cause,
      step,
    });
  }
}

function refused(
  step: MatrixRelayIdentityStep,
  result: { status: number; json: any },
  kind: MatrixRelayIdentityErrorKind = 'refused',
): MatrixRelayIdentityError {
  const errcode = typeof result.json?.errcode === 'string' ? result.json.errcode : undefined;
  return new MatrixRelayIdentityError(
    kind,
    `Matrix relay identity failed (${step}): ${errcode ?? result.status} ${typeof result.json?.error === 'string' ? result.json.error : ''}`.trim(),
    { status: result.status, errcode, step },
  );
}

// ── process-local state ─────────────────────────────────────────────────────
// Bot MXID per appservice token.
const bots = new Map<string, string>();
// Relay identities known registered, and the display name last set on each.
const registered = new Map<string, true>();
const displayNames = new Map<string, string>();
// Relay identities known joined with a sufficient level, per room: `${room}\n${ra}`.
const ready = new Map<string, true>();
// One ensure per room and identity at a time; one power-levels write per room at a time.
const ensuring = new Map<string, Promise<unknown>>();
const levelQueues = new Map<string, Promise<unknown>>();
// Per transaction: the path chosen before the send, the finished result, and the call in flight.
type Path = MatrixRelayIdentitySendResult['via'];
const paths = new Map<string, Path>();
const results = new Map<string, MatrixRelayIdentitySendResult>();
const inFlight = new Map<string, Promise<MatrixRelayIdentitySendResult>>();

function inRoomQueue<T>(roomId: string, task: () => Promise<T>): Promise<T> {
  const previous = levelQueues.get(roomId) ?? Promise.resolve();
  const run = previous.then(task, task);
  const tail = run.then(
    () => undefined,
    () => undefined,
  );
  levelQueues.set(roomId, tail);
  void tail.then(() => {
    if (levelQueues.get(roomId) === tail) levelQueues.delete(roomId);
  });
  return run;
}

async function botMxid(asToken: string): Promise<string> {
  const known = bots.get(asToken);
  if (known) return known;
  const result = await call('whoami', 'GET', '/account/whoami', asToken);
  const userId = result.json?.user_id;
  if (!result.ok || typeof userId !== 'string' || !userId.startsWith('@')) throw refused('whoami', result);
  remember(bots, asToken, userId);
  return userId;
}

/** The event an edit or redaction acts on; `undefined` for a new event. */
function changedEventOf(eventType: string, content: Record<string, unknown>): string | undefined {
  if (eventType === REDACTION) {
    if (typeof content.redacts !== 'string' || !content.redacts) throw invalid('a redaction needs content.redacts');
    return content.redacts;
  }
  const relation = content['m.relates_to'];
  if (isRecord(relation) && relation.rel_type === 'm.replace') {
    if (typeof relation.event_id !== 'string' || !relation.event_id) throw invalid('an edit needs m.relates_to.event_id');
    return relation.event_id;
  }
  return undefined;
}

interface Levels {
  content: Record<string, unknown>;
  users: Record<string, unknown>;
  usersDefault: number;
  eventsDefault: number;
  stateDefault: number;
  events: Record<string, unknown>;
}

function parseLevels(json: unknown, result: { status: number; json: any }): Levels {
  if (!isRecord(json)) throw refused('levels-read', result);
  const users = json.users === undefined ? {} : json.users;
  if (!isRecord(users)) throw refused('levels-read', result);
  const events = json.events === undefined ? {} : json.events;
  if (!isRecord(events)) throw refused('levels-read', result);
  const level = (value: unknown, fallback: number) => (value === undefined ? fallback : isLevel(value) ? value : NaN);
  const parsed = {
    content: json,
    users,
    usersDefault: level(json.users_default, 0),
    eventsDefault: level(json.events_default, 0),
    // The spec's default when a power-levels event exists.
    stateDefault: level(json.state_default, 50),
    events,
  };
  if ([parsed.usersDefault, parsed.eventsDefault, parsed.stateDefault].some(Number.isNaN)) {
    throw refused('levels-read', result);
  }
  return parsed;
}

/** JSON with object keys sorted, for comparing two contents. */
function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (isRecord(value)) {
    return `{${Object.keys(value)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${canonical(value[key])}`)
      .join(',')}}`;
  }
  return JSON.stringify(value) ?? 'null';
}

const forbidden = (message: string, step: MatrixRelayIdentityStep = 'levels-read') =>
  new MatrixRelayIdentityError('forbidden', `Matrix relay identity: ${message}`, { step });

/** Continuwuity refuses events over this many bytes, `unsigned.prev_content` included. */
const MAX_EVENT_BYTES = 65_535;
/** Room for the event envelope (ids, hashes, signatures, `unsigned`) around the two contents. */
const EVENT_ENVELOPE_BYTES = 4_096;
/** Rewrites onto a levels write that landed in between before giving up. */
const MAX_LEVEL_WRITES = 3;

type LevelPlan = { kind: 'ready' } | { kind: 'full' } | { kind: 'write'; content: Record<string, unknown> };

/**
 * What the relay identity needs from `levels`. Listed at or below
 * `users_default` is a mute, never raised; listed above it but below the send
 * level is an earlier grant, raised when the send level rose.
 */
function planLevel(
  levels: Levels,
  ra: string,
  eventType: string,
  options: MatrixRelayIdentityOptions,
  limit: number,
  result: { status: number; json: any },
): LevelPlan {
  const sendLevel = options.sendLevel ?? levels.eventsDefault;
  const listed = own(levels.users, ra);
  if (listed && !isLevel(levels.users[ra])) throw refused('levels-read', result);
  const current = listed ? (levels.users[ra] as number) : levels.usersDefault;
  const typeLevel = levels.events[eventType];
  const required = isLevel(typeLevel) ? typeLevel : levels.eventsDefault;
  if (current >= required) return { kind: 'ready' };
  if (listed && current <= levels.usersDefault) throw forbidden('it is muted in this room (its level is at or below users_default)');
  if (Math.max(current, sendLevel) < required) throw forbidden(`the room is locked for ${eventType}`);
  if (sendLevel >= levels.stateDefault) {
    throw forbidden(`send level ${sendLevel} is at or above state_default ${levels.stateDefault}`);
  }
  const users = { ...levels.users, [ra]: sendLevel };
  const content = { ...levels.content, users };
  if (bytes(users) > limit || bytes(content) + bytes(levels.content) + EVENT_ENVELOPE_BYTES > MAX_EVENT_BYTES) {
    return { kind: 'full' };
  }
  return { kind: 'write', content };
}

/**
 * Give the relay identity a level that lets it send `eventType`, by
 * read-modify-write of the room's current levels (never rebuilt: room v12
 * refuses a levels event that lists the creator). One write per room at a
 * time in this process. After each write the package reads back what it
 * replaced (`unsigned.prev_content`): a write that landed in between, from
 * another process or a moderator, is put back with the entry added (or put
 * back alone when it mutes the relay identity).
 */
function ensureLevel(
  asToken: string,
  roomId: string,
  ra: string,
  eventType: string,
  options: MatrixRelayIdentityOptions,
  limit: number,
): Promise<'ready' | 'full'> {
  return inRoomQueue(roomId, async () => {
    const path = `/rooms/${enc(roomId)}/state/${POWER_LEVELS}/`;
    const read = await call('levels-read', 'GET', path, asToken);
    if (!read.ok) throw refused('levels-read', read);
    let base = parseLevels(read.json, read);
    let expected: unknown = read.json;
    for (let attempt = 1; ; attempt++) {
      let plan: LevelPlan;
      let refusal: unknown;
      let outcome: 'ready' | 'full' = 'ready';
      try {
        plan = planLevel(base, ra, eventType, options, limit, read);
      } catch (error) {
        if (attempt === 1) throw error;
        // Our write replaced one that refuses the relay identity (a mute, a lock): put it back as it was.
        refusal = error;
        plan = { kind: 'write', content: base.content };
      }
      if (attempt === 1 && plan.kind !== 'write') return plan.kind;
      if (plan.kind !== 'write') {
        // Our write replaced one that needs no entry, or has no room for one: put it back as it was.
        outcome = plan.kind;
        plan = { kind: 'write', content: base.content };
      }
      const write = await call('levels-write', 'PUT', path, asToken, undefined, plan.content);
      const eventId = write.json?.event_id;
      if (!write.ok || typeof eventId !== 'string') throw refused('levels-write', write);
      const written = await call('levels-write', 'GET', `/rooms/${enc(roomId)}/event/${enc(eventId)}`, asToken);
      if (!written.ok) throw refused('levels-write', written);
      const replaced = written.json?.unsigned?.prev_content;
      if (!isRecord(replaced)) {
        console.warn('[matrix:relay] the homeserver did not say which power levels a write replaced; not verified');
      } else if (canonical(replaced) !== canonical(expected)) {
        if (attempt >= MAX_LEVEL_WRITES) {
          throw new MatrixRelayIdentityError('refused', 'Matrix relay identity: the room power levels kept changing', {
            step: 'levels-write',
          });
        }
        base = parseLevels(replaced, written);
        expected = plan.content;
        continue;
      }
      if (refusal) throw refusal;
      return outcome;
    }
  });
}

/**
 * Register the relay identity with `inhibit_login`. It must never hold a
 * login: one the homeserver issued anyway is ended, and an account already
 * there is checked for devices, which are signed out, before it is used.
 */
async function ensureRegistered(asToken: string, ra: string, localpart: string): Promise<void> {
  if (registered.has(ra)) return;
  const result = await call('register', 'POST', '/register', asToken, undefined, {
    type: 'm.login.application_service',
    username: localpart,
    inhibit_login: true,
  });
  if (!result.ok && result.json?.errcode !== 'M_USER_IN_USE') throw refused('register', result);
  if (result.ok && result.json?.user_id !== undefined && result.json.user_id !== ra) {
    throw new MatrixRelayIdentityError('refused', 'Matrix relay identity: the homeserver registered a different id', {
      step: 'register',
    });
  }
  if (result.ok && typeof result.json?.access_token === 'string') {
    // A homeserver that ignored inhibit_login: end that login at once.
    const logout = await hs('/logout', {}, result.json.access_token).catch(() => ({ ok: false, status: 0, json: undefined }));
    if (!logout.ok) {
      throw new MatrixRelayIdentityError('refused', 'Matrix relay identity: the homeserver issued a login and it could not be ended', {
        step: 'register',
      });
    }
  }
  if (!result.ok) {
    const devices = await call('register', 'GET', '/devices', asToken, ra);
    if (!devices.ok || !isRecord(devices.json) || !Array.isArray(devices.json.devices)) throw refused('register', devices);
    if (devices.json.devices.length) {
      const logout = await call('register', 'POST', '/logout/all', asToken, ra, {});
      if (!logout.ok) throw refused('register', logout);
      console.warn('[matrix:relay] a relay identity had a login; it was signed out');
    }
  }
  remember(registered, ra, true);
}

async function ensureDisplayName(asToken: string, ra: string, displayName: string | undefined): Promise<void> {
  const name = displayName?.trim();
  if (!name || displayNames.get(ra) === name) return;
  // Cosmetic, never identity: a failure is logged and tried again next time.
  const result = await call('register', 'PUT', `/profile/${enc(ra)}/displayname`, asToken, ra, { displayname: name }).catch(
    (error: unknown) => ({ ok: false, status: 0, json: { error: String(error) } }),
  );
  if (result.ok) remember(displayNames, ra, name);
  else console.warn('[matrix:relay] could not set a relay identity display name:', result.status);
}

type Membership = 'join' | 'invite' | 'leave' | 'ban' | 'knock' | undefined;

async function membershipOf(asToken: string, roomId: string, ra: string): Promise<Membership> {
  const member = await call('membership', 'GET', `/rooms/${enc(roomId)}/state/m.room.member/${enc(ra)}`, asToken);
  if (member.ok) {
    const membership = isRecord(member.json) ? member.json.membership : undefined;
    return typeof membership === 'string' ? (membership as Membership) : undefined;
  }
  if (member.status === 404 && member.json?.errcode === 'M_NOT_FOUND') return undefined;
  throw refused('membership', member);
}

/** The host's `mayJoin`; no hook allows, as before it existed. */
async function askMayJoin(options: MatrixRelayIdentityOptions, context: MatrixRelayIdentityJoinContext): Promise<void> {
  if (options.mayJoin === undefined) return;
  let allowed: unknown;
  try {
    allowed = await options.mayJoin({ ...context });
  } catch (cause) {
    throw new MatrixRelayIdentityError('forbidden', 'Matrix relay identity: the host membership check failed', {
      step: 'invite',
      cause,
    });
  }
  if (allowed !== true) throw forbidden('the host does not allow it in this room', 'invite');
}

/** Invite (unless invited) and join; the host is asked immediately before. */
async function inviteAndJoin(
  asToken: string,
  roomId: string,
  ra: string,
  membership: Membership,
  options: MatrixRelayIdentityOptions,
  context: MatrixRelayIdentityJoinContext,
): Promise<void> {
  await askMayJoin(options, context);
  if (membership !== 'invite') {
    const invite = await call('invite', 'POST', `/rooms/${enc(roomId)}/invite`, asToken, undefined, { user_id: ra });
    if (!invite.ok) throw refused('invite', invite);
  }
  const join = await call('join', 'POST', `/rooms/${enc(roomId)}/join`, asToken, ra, {});
  if (!join.ok) throw refused('join', join);
}

/** One ensure or removal per room and identity at a time; a later one waits for the running one. */
async function exclusive<T>(key: string, task: () => Promise<T>): Promise<T> {
  for (;;) {
    const running = ensuring.get(key);
    if (!running) break;
    await running.catch(() => undefined);
  }
  const run = task();
  ensuring.set(key, run);
  try {
    return await run;
  } finally {
    if (ensuring.get(key) === run) ensuring.delete(key);
  }
}

/** Register, membership, level, join: `full` when the room's levels have no room. */
async function ensureRelayIdentity(
  asToken: string,
  webId: string,
  roomId: string,
  ra: string,
  localpart: string,
  eventType: string,
  options: MatrixRelayIdentityOptions,
  limit: number,
  displayName: string | undefined,
): Promise<'ready' | 'full'> {
  const key = `${roomId}\n${ra}`;
  await ensureRegistered(asToken, ra, localpart);
  await ensureDisplayName(asToken, ra, displayName);
  for (;;) {
    const running = ensuring.get(key);
    if (!running) break;
    await running.catch(() => undefined);
  }
  if (ready.has(key)) return 'ready';
  return exclusive(key, async () => {
    if (ready.has(key)) return 'ready';
    const context = { webId, roomId, relayMxid: ra };
    const membership = await membershipOf(asToken, roomId, ra);
    if (membership === 'ban') {
      throw new MatrixRelayIdentityError('forbidden', 'Matrix relay identity: banned from this room', { step: 'membership' });
    }
    // Asked before the levels write too, so a refusal leaves no entry behind.
    if (membership !== 'join') await askMayJoin(options, context);
    const outcome = await ensureLevel(asToken, roomId, ra, eventType, options, limit);
    if (outcome === 'full') return outcome;
    if (membership !== 'join') await inviteAndJoin(asToken, roomId, ra, membership, options, context);
    remember(ready, key, true);
    return outcome;
  });
}

async function deliver(
  asToken: string,
  input: MatrixRelayIdentitySend,
  target: string | undefined,
  asUser: string | undefined,
  scope: string,
): Promise<string> {
  const room = enc(input.roomId);
  // The bot's transaction ids are scoped to the author: the homeserver deduplicates per sender,
  // so two people's bot-sent events with the same txnId must not collapse into one.
  const txn = enc(asUser ? input.txnId : `relay.${scope}.${input.txnId}`);
  const result =
    input.eventType === REDACTION
      ? await call('send', 'PUT', `/rooms/${room}/redact/${enc(target!)}/${txn}`, asToken, asUser,
          typeof input.content.reason === 'string' ? { reason: input.content.reason } : {})
      : await call('send', 'PUT', `/rooms/${room}/send/${enc(input.eventType)}/${txn}`, asToken, asUser, input.content);
  const eventId = result.json?.event_id;
  if (!result.ok || typeof eventId !== 'string' || !eventId) {
    throw refused('send', result, result.status === 403 ? 'forbidden' : 'refused');
  }
  return eventId;
}

function validate(input: MatrixRelayIdentitySend, options: MatrixRelayIdentityOptions, config: MatrixBridgeConfig) {
  if (!isRecord(input)) throw invalid('input is required');
  const { roomId, eventType, content, txnId, displayName } = input;
  let webId: string;
  try {
    if (typeof input.webId !== 'string') throw new TypeError('not a string');
    webId = canonicalWebId(input.webId);
  } catch (cause) {
    throw invalid('webId is not a WebID', cause);
  }
  if (typeof roomId !== 'string' || !roomId.startsWith('!') || roomId.length > 512) throw invalid('roomId is not a room id');
  if (typeof eventType !== 'string' || !eventType.trim() || eventType.length > 255) throw invalid('eventType is required');
  if (!isRecord(content)) throw invalid('content must be an object');
  if (typeof txnId !== 'string' || !txnId || txnId.length > 255) throw invalid('txnId is required');
  if (displayName !== undefined && typeof displayName !== 'string') throw invalid('displayName must be a string');
  if (!isRecord(options)) throw invalid('options must be an object');
  if (options.sendLevel !== undefined && (!isLevel(options.sendLevel) || options.sendLevel < 0)) {
    throw invalid('sendLevel must be a non-negative integer');
  }
  if (options.actorContentField !== undefined && (typeof options.actorContentField !== 'string' || !options.actorContentField)) {
    throw invalid('actorContentField must be a string');
  }
  if (options.mayJoin !== undefined && typeof options.mayJoin !== 'function') throw invalid('mayJoin must be a function');
  const limit = config.relayIdentityUsersLimitBytes ?? DEFAULT_USERS_LIMIT_BYTES;
  if (!isLevel(limit) || limit <= 0) throw invalid('relayIdentityUsersLimitBytes must be a positive integer');
  if (typeof config.serverName !== 'string' || !config.serverName) throw invalid('config.serverName is required');
  const target = changedEventOf(eventType, content);
  const field = options.actorContentField ?? DEFAULT_MATRIX_ACTOR_FIELD;
  const stamp = content[field];
  if (eventType !== REDACTION && !(isRecord(stamp) && typeof stamp.id === 'string' && stamp.id)) {
    throw invalid(`content needs the author stamp (${field})`);
  }
  return { webId, target, limit, stamp: isRecord(stamp) ? (stamp.id as string) : undefined };
}

/**
 * Privileged server primitive. Send one timeline event in `roomId` as the
 * relay identity of `webId` (a WebID the host has authenticated), creating
 * what it needs on first use: the account (registered with `inhibit_login`:
 * no device, no token), its display name, a power-levels entry at the send
 * level (read-modify-write of the room's current levels), the bot's invite
 * and the identity's join.
 *
 * - A new event goes as the relay identity, or, when the room's levels have
 *   no room left (`relayIdentityUsersLimitBytes`), as the bot
 *   (`via: 'bot-room-full'`, with a warning).
 * - An edit (`m.replace`) or redaction goes as its original's sender: this
 *   person's relay identity, or the bot for older bot-sent history
 *   (`via: 'bot-original'`). Any other original is `not-own-event`. Whether
 *   the person may edit or redact it is the host's check
 *   (`createMatrixEnforcedSendHandler`'s `resolveEventActor`).
 * - Every event but a redaction must carry the author stamp; a stamp that is
 *   a main MXID on this server must be this person's.
 *
 * Idempotent per `txnId`: a retry after any failure uses the sender chosen
 * first (remembered for this process's last 10,000 sends) and the same
 * transaction id, so the homeserver keeps one event; the bot's transaction
 * ids are scoped to the author. A redaction reads its target first and
 * returns a redaction of it by the same sender that already landed. Throws
 * `MatrixRelayIdentityError`; nothing is sent unless every step before the
 * send succeeded.
 */
export function sendAsRelayIdentity(
  input: MatrixRelayIdentitySend,
  config: MatrixBridgeConfig,
  options: MatrixRelayIdentityOptions = {},
): Promise<MatrixRelayIdentitySendResult> {
  let checked: ReturnType<typeof validate>;
  try {
    checked = validate(input, options, config);
  } catch (error) {
    return Promise.reject(error);
  }
  const run = async (): Promise<MatrixRelayIdentitySendResult> => {
    const registrationPath = config.registrationPath ?? DEFAULT_REGISTRATION_PATH;
    const asToken = matrixAsToken(registrationPath);
    if (!asToken) {
      throw new MatrixRelayIdentityError(
        'not-configured',
        `Matrix bridge is not configured (no as_token in env or ${registrationPath}) — run the bootstrap script.`,
      );
    }
    const localpart = await relayLocalpartFor(checked.webId, config);
    const ra = `@${localpart}:${config.serverName}`;
    if (!isRelayIdentityMxid(ra, config.serverName)) throw invalid('the relay identity id has an unexpected shape');
    // A stamp in the appservice's person namespace on this server must be this person's main id
    // (never a relay identity, theirs included: clients then could not match it to the person).
    if (
      checked.stamp &&
      checked.stamp.startsWith('@p_') &&
      checked.stamp.endsWith(`:${config.serverName}`) &&
      checked.stamp !== (await matrixMxidFor(checked.webId, config))
    ) {
      throw invalid("the author stamp names a Matrix id that is not this person's main id");
    }
    const key = `${config.serverName}\n${input.roomId}\n${ra}\n${input.txnId}`;
    const done = results.get(key);
    if (done) return done;
    const running = inFlight.get(key);
    if (running) return running;
    const attempt = (async (): Promise<MatrixRelayIdentitySendResult> => {
      const chosen = paths.get(key);
      let path = chosen;
      let original: Awaited<ReturnType<typeof call>> | undefined;
      // A redaction always reads its target, so a retry finds a redaction that already landed.
      if (checked.target !== undefined && (!path || input.eventType === REDACTION)) {
        original = await call('original', 'GET', `/rooms/${enc(input.roomId)}/event/${enc(checked.target)}`, asToken);
        if (!original.ok) {
          if (original.status === 404) {
            throw new MatrixRelayIdentityError('not-own-event', 'Matrix relay identity: the original event was not found', {
              status: 404,
              step: 'original',
            });
          }
          throw refused('original', original);
        }
        const sender = original.json?.sender;
        if (path) {
          // Decided by an earlier attempt.
        } else if (sender === ra) path = 'relay-identity';
        else if (typeof sender === 'string' && sender === (await botMxid(asToken))) path = 'bot-original';
        else {
          throw new MatrixRelayIdentityError('not-own-event', 'Matrix relay identity: the original was sent by someone else', {
            step: 'original',
          });
        }
      }
      if (path !== 'bot-room-full' && path !== 'bot-original') {
        const state = await ensureRelayIdentity(
          asToken, checked.webId, input.roomId, ra, localpart, input.eventType, options, checked.limit, input.displayName,
        );
        if (state === 'full') {
          // A relay-identity send already attempted, or an edit or redaction of
          // one, never switches to the bot.
          if (checked.target !== undefined || chosen === 'relay-identity') {
            throw new MatrixRelayIdentityError('room-full', 'Matrix relay identity: the room has no power-level room for this relay identity', {
              step: 'levels-read',
            });
          }
          path = 'bot-room-full';
          console.warn('[matrix:relay] room power levels are full; the bot sends this post');
        } else {
          path = 'relay-identity';
        }
      }
      const sender = path === 'relay-identity' ? ra : await botMxid(asToken);
      // The path is fixed before the send, so a retry of this txnId never switches sender.
      remember(paths, key, path);
      let eventId: string;
      const landed = original?.json?.unsigned?.redacted_because;
      if (input.eventType === REDACTION && isRecord(landed) && landed.sender === sender && typeof landed.event_id === 'string') {
        // This redaction already landed (an earlier attempt's answer was lost): never redact twice.
        const result: MatrixRelayIdentitySendResult = { eventId: landed.event_id, sender, via: path };
        remember(results, key, result);
        return result;
      }
      try {
        eventId = await deliver(asToken, input, checked.target, path === 'relay-identity' ? ra : undefined, localpart);
      } catch (error) {
        if (path !== 'relay-identity' || !(error instanceof MatrixRelayIdentityError) || error.kind !== 'forbidden') throw error;
        // The identity lost its level or membership since it was cached (the person may have been
        // removed): the host is asked again before anything is re-joined or resent.
        ready.delete(`${input.roomId}\n${ra}`);
        await askMayJoin(options, { webId: checked.webId, roomId: input.roomId, relayMxid: ra });
        const state = await ensureRelayIdentity(
          asToken, checked.webId, input.roomId, ra, localpart, input.eventType, options, checked.limit, undefined,
        );
        if (state === 'full') throw error;
        eventId = await deliver(asToken, input, checked.target, ra, localpart);
      }
      const result: MatrixRelayIdentitySendResult = { eventId, sender, via: path };
      remember(results, key, result);
      return result;
    })();
    remember(inFlight, key, attempt);
    try {
      return await attempt;
    } finally {
      if (inFlight.get(key) === attempt) inFlight.delete(key);
    }
  };
  return run();
}

/** What `removeRelayIdentityFromRoom` did. */
export interface MatrixRelayIdentityRemoval {
  relayMxid: string;
  /** The relay identity was joined or invited, and was kicked. */
  kicked: boolean;
  /** Its power-levels entry was there, and was dropped. */
  levelRemoved: boolean;
}

/** Drop the relay identity's `users` entry, with the add's read-back of what the write replaced. */
function dropLevel(asToken: string, roomId: string, ra: string): Promise<boolean> {
  return inRoomQueue(roomId, async () => {
    const path = `/rooms/${enc(roomId)}/state/${POWER_LEVELS}/`;
    const read = await call('levels-read', 'GET', path, asToken);
    if (!read.ok) throw refused('levels-read', read);
    let base = parseLevels(read.json, read);
    let expected: unknown = read.json;
    let removed = false;
    for (let attempt = 1; ; attempt++) {
      if (attempt === 1 && !own(base.users, ra)) return false;
      const users = { ...base.users };
      if (own(users, ra)) removed = true;
      delete users[ra];
      const content = { ...base.content, users };
      const write = await call('levels-write', 'PUT', path, asToken, undefined, content);
      const eventId = write.json?.event_id;
      if (!write.ok || typeof eventId !== 'string') throw refused('levels-write', write);
      const written = await call('levels-write', 'GET', `/rooms/${enc(roomId)}/event/${enc(eventId)}`, asToken);
      if (!written.ok) throw refused('levels-write', written);
      const replaced = written.json?.unsigned?.prev_content;
      if (!isRecord(replaced)) {
        console.warn('[matrix:relay] the homeserver did not say which power levels a write replaced; not verified');
        return removed;
      }
      if (canonical(replaced) === canonical(expected)) return removed;
      if (attempt >= MAX_LEVEL_WRITES) {
        throw new MatrixRelayIdentityError('refused', 'Matrix relay identity: the room power levels kept changing', {
          step: 'levels-write',
        });
      }
      // A write landed in between and ours replaced it: put it back, without the entry.
      base = parseLevels(replaced, written);
      expected = content;
    }
  });
}

/**
 * Privileged server primitive. Take a person's relay identity out of a room
 * when the person leaves it or is removed: kick it if it is joined or invited
 * (a ban is left as it is), then drop its power-levels entry by
 * read-modify-write (one write per room at a time, with the same read-back
 * as the add). Idempotent: a relay identity that is not in the room and has
 * no entry is success. Waits for a send that is joining it in this room.
 * After it, a post re-joins the relay identity only if `mayJoin` allows.
 * Throws `MatrixRelayIdentityError`.
 */
export async function removeRelayIdentityFromRoom(
  webId: string,
  roomId: string,
  config: MatrixBridgeConfig,
  options: { reason?: string } = {},
): Promise<MatrixRelayIdentityRemoval> {
  let canonicalId: string;
  try {
    if (typeof webId !== 'string') throw new TypeError('not a string');
    canonicalId = canonicalWebId(webId);
  } catch (cause) {
    throw invalid('webId is not a WebID', cause);
  }
  if (typeof roomId !== 'string' || !roomId.startsWith('!') || roomId.length > 512) throw invalid('roomId is not a room id');
  if (typeof config?.serverName !== 'string' || !config.serverName) throw invalid('config.serverName is required');
  if (!isRecord(options) || (options.reason !== undefined && typeof options.reason !== 'string')) {
    throw invalid('reason must be a string');
  }
  const registrationPath = config.registrationPath ?? DEFAULT_REGISTRATION_PATH;
  const asToken = matrixAsToken(registrationPath);
  if (!asToken) {
    throw new MatrixRelayIdentityError(
      'not-configured',
      `Matrix bridge is not configured (no as_token in env or ${registrationPath}) — run the bootstrap script.`,
    );
  }
  const ra = `@${await relayLocalpartFor(canonicalId, config)}:${config.serverName}`;
  if (!isRelayIdentityMxid(ra, config.serverName)) throw invalid('the relay identity id has an unexpected shape');
  const key = `${roomId}\n${ra}`;
  return exclusive(key, async () => {
    ready.delete(key);
    let kicked = false;
    const membership = await membershipOf(asToken, roomId, ra);
    if (membership === 'join' || membership === 'invite' || membership === 'knock') {
      const kick = await call('kick', 'POST', `/rooms/${enc(roomId)}/kick`, asToken, undefined, {
        user_id: ra,
        ...(options.reason ? { reason: options.reason } : {}),
      });
      if (kick.ok) kicked = true;
      else {
        // Gone meanwhile is success; anything else is an error.
        const now = await membershipOf(asToken, roomId, ra);
        if (now === 'join' || now === 'invite' || now === 'knock') throw refused('kick', kick);
      }
    }
    const levelRemoved = await dropLevel(asToken, roomId, ra);
    ready.delete(key);
    return { relayMxid: ra, kicked, levelRemoved };
  });
}

/** @internal Tests only: forget this process's caches. */
export function resetRelayIdentityCachesForTests(): void {
  bots.clear();
  registered.clear();
  displayNames.clear();
  ready.clear();
  ensuring.clear();
  levelQueues.clear();
  paths.clear();
  results.clear();
  inFlight.clear();
}
