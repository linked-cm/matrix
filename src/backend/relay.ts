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
import { canonicalWebId, isRelayIdentityMxid, isSubjectMxid } from '../mxid.js';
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
 *   given a level below the send level, or the room is locked for this event
 *   type. Never retried as the bot.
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
  /** The host's transaction id: a retry with the same id never sends twice. */
  txnId: string;
  /** The relay identity's display name, set when given and changed. Cosmetic. */
  displayName?: string;
}

/** Room facts the host knows. */
export interface MatrixRelayIdentityOptions {
  /**
   * The power level the relay identity gets in this room. Defaults to the
   * room's `events_default`. Must be below the room's `state_default`, so a
   * relay identity can never change room state.
   */
  sendLevel?: number;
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
const ensuring = new Map<string, Promise<void>>();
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

/**
 * Give the relay identity a level that lets it send `eventType`, by
 * read-modify-write of the room's current levels (never rebuilt: room v12
 * refuses a levels event that lists the creator). One write per room at a
 * time in this process. `full` when the `users` map would pass the limit.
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
    const levels = parseLevels(read.json, read);
    const sendLevel = options.sendLevel ?? levels.eventsDefault;
    const listed = own(levels.users, ra);
    if (listed && !isLevel(levels.users[ra])) throw refused('levels-read', read);
    const current = listed ? (levels.users[ra] as number) : levels.usersDefault;
    // An entry below the send level was set on purpose (a mute): never raised.
    if (listed && current < sendLevel) {
      throw new MatrixRelayIdentityError('forbidden', 'Matrix relay identity: its level in this room is below the send level', {
        step: 'levels-read',
      });
    }
    const typeLevel = levels.events[eventType];
    const required = isLevel(typeLevel) ? typeLevel : levels.eventsDefault;
    if (Math.max(current, sendLevel) < required) {
      throw new MatrixRelayIdentityError('forbidden', `Matrix relay identity: the room is locked for ${eventType}`, {
        step: 'levels-read',
      });
    }
    if (current >= required) return 'ready';
    if (sendLevel >= levels.stateDefault) {
      throw new MatrixRelayIdentityError(
        'forbidden',
        `Matrix relay identity: send level ${sendLevel} would let it change room state (state_default ${levels.stateDefault})`,
        { step: 'levels-read' },
      );
    }
    const users = { ...levels.users, [ra]: sendLevel };
    if (bytes(users) > limit) return 'full';
    const write = await call('levels-write', 'PUT', path, asToken, undefined, { ...levels.content, users });
    if (!write.ok) throw refused('levels-write', write);
    return 'ready';
  });
}

async function ensureRegistered(asToken: string, ra: string, localpart: string): Promise<void> {
  if (registered.has(ra)) return;
  const result = await call('register', 'POST', '/register', asToken, undefined, {
    type: 'm.login.application_service',
    username: localpart,
    inhibit_login: true,
  });
  if (!result.ok && result.json?.errcode !== 'M_USER_IN_USE') throw refused('register', result);
  if (result.ok && typeof result.json?.access_token === 'string') {
    // A homeserver that ignored inhibit_login: end that login at once.
    const logout = await hs('/logout', {}, result.json.access_token).catch(() => ({ ok: false, status: 0, json: undefined }));
    if (!logout.ok) {
      throw new MatrixRelayIdentityError('refused', 'Matrix relay identity: the homeserver issued a login and it could not be ended', {
        step: 'register',
      });
    }
  }
  if (result.ok && result.json?.user_id !== undefined && result.json.user_id !== ra) {
    throw new MatrixRelayIdentityError('refused', 'Matrix relay identity: the homeserver registered a different id', {
      step: 'register',
    });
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

async function ensureJoined(asToken: string, roomId: string, ra: string): Promise<void> {
  const member = await call('membership', 'GET', `/rooms/${enc(roomId)}/state/m.room.member/${enc(ra)}`, asToken);
  let membership: unknown;
  if (member.ok) membership = isRecord(member.json) ? member.json.membership : undefined;
  else if (member.status === 404 && member.json?.errcode === 'M_NOT_FOUND') membership = undefined;
  else throw refused('membership', member);
  if (membership === 'join') return;
  if (membership === 'ban') {
    throw new MatrixRelayIdentityError('forbidden', 'Matrix relay identity: banned from this room', { step: 'membership' });
  }
  if (membership !== 'invite') {
    const invite = await call('invite', 'POST', `/rooms/${enc(roomId)}/invite`, asToken, undefined, { user_id: ra });
    if (!invite.ok) throw refused('invite', invite);
  }
  const join = await call('join', 'POST', `/rooms/${enc(roomId)}/join`, asToken, ra, {});
  if (!join.ok) throw refused('join', join);
}

/** Register, level, membership: `full` when the room's levels have no room. */
async function ensureRelayIdentity(
  asToken: string,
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
  // One ensure per room and identity at a time; a concurrent call waits for it and checks again.
  for (;;) {
    const running = ensuring.get(key);
    if (!running) break;
    await running.catch(() => undefined);
  }
  if (ready.has(key)) return 'ready';
  let outcome: 'ready' | 'full' = 'ready';
  const run = (async () => {
    outcome = await ensureLevel(asToken, roomId, ra, eventType, options, limit);
    if (outcome === 'full') return;
    await ensureJoined(asToken, roomId, ra);
    remember(ready, key, true);
  })();
  ensuring.set(key, run);
  try {
    await run;
  } finally {
    if (ensuring.get(key) === run) ensuring.delete(key);
  }
  return outcome;
}

async function deliver(
  asToken: string,
  input: MatrixRelayIdentitySend,
  target: string | undefined,
  asUser: string | undefined,
): Promise<string> {
  const room = enc(input.roomId);
  const txn = enc(input.txnId);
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
 * Idempotent per `txnId` within this process: a retry after any failure uses
 * the path chosen first and the same transaction id, and a finished call
 * returns its result again. Throws `MatrixRelayIdentityError`; nothing is
 * sent unless every step before the send succeeded.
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
    if (checked.stamp && isSubjectMxid(checked.stamp, config.serverName) && checked.stamp !== (await matrixMxidFor(checked.webId, config))) {
      throw invalid("the author stamp names someone else's Matrix id");
    }
    const key = `${config.serverName}\n${input.roomId}\n${ra}\n${input.txnId}`;
    const done = results.get(key);
    if (done) return done;
    const running = inFlight.get(key);
    if (running) return running;
    const attempt = (async (): Promise<MatrixRelayIdentitySendResult> => {
      const chosen = paths.get(key);
      let path = chosen;
      if (!path && checked.target !== undefined) {
        const original = await call('original', 'GET', `/rooms/${enc(input.roomId)}/event/${enc(checked.target)}`, asToken);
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
        if (sender === ra) path = 'relay-identity';
        else if (typeof sender === 'string' && sender === (await botMxid(asToken))) path = 'bot-original';
        else {
          throw new MatrixRelayIdentityError('not-own-event', 'Matrix relay identity: the original was sent by someone else', {
            step: 'original',
          });
        }
      }
      if (path !== 'bot-room-full' && path !== 'bot-original') {
        const state = await ensureRelayIdentity(
          asToken, input.roomId, ra, localpart, input.eventType, options, checked.limit, input.displayName,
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
      try {
        eventId = await deliver(asToken, input, checked.target, path === 'relay-identity' ? ra : undefined);
      } catch (error) {
        if (path !== 'relay-identity' || !(error instanceof MatrixRelayIdentityError) || error.kind !== 'forbidden') throw error;
        // The identity lost its level or membership since it was cached: ensure again, then resend as it.
        ready.delete(`${input.roomId}\n${ra}`);
        const state = await ensureRelayIdentity(
          asToken, input.roomId, ra, localpart, input.eventType, options, checked.limit, undefined,
        );
        if (state === 'full') throw error;
        eventId = await deliver(asToken, input, checked.target, ra);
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
