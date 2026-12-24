/** Relay identities, SERVER-ONLY. See docs/relay-identities.md. */
import { createHash } from 'node:crypto';
import { isDeepStrictEqual as same } from 'node:util';
import { canonicalWebId, isValidServerName, localpartOfMxid } from '../mxid.js';
import { utf8ByteLength } from '../enforcement.js';
import {
  accountDataPath,
  homeserverTimeout,
  DEFAULT_WEBID_ACCOUNT_DATA,
  homeserverCaller,
  type HsResult,
  type HsTarget,
  isRecord,
  MatrixBridgeError,
  RELAY_RECORDER_REQUIRED,
  requireAsToken,
  serialized,
  utf8JsonBytes,
  withTimeout,
} from './bridge.js';
import {
  changedEventOf,
  DEFAULT_MATRIX_ACTOR_FIELD,
  DEFAULT_MAX_CONTENT_BYTES,
  eventShapeProblem,
  hasKeyAtAnyDepth,
  roomIdProblem,
  stampIdOf,
} from './enforcement.js';
import type { MatrixBridgeConfig } from './identity.js';
import { matrixMxidFor, relayMxidFor } from './mxid.js';

/** Why a relay-identity send or removal did not happen. */
export type MatrixRelayIdentityErrorKind =
  | 'invalid'
  | 'not-configured'
  | 'unreachable'
  | 'refused'
  | 'forbidden'
  | 'room-full'
  | 'not-own-event';

/** The homeserver step a `MatrixRelayIdentityError` came from. */
export type MatrixRelayIdentityStep =
  | 'whoami'
  | 'original'
  | 'register'
  | 'membership'
  | 'levels-read'
  | 'levels-write'
  | 'invite'
  | 'join'
  | 'send'
  | 'kick';

/** Never swallowed: the host decides whether to retry (with the same `txnId`). */
export class MatrixRelayIdentityError extends MatrixBridgeError<MatrixRelayIdentityErrorKind> {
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
  /** A timeline event type; `m.room.redaction` redacts `content.redacts`. */
  eventType: string;
  /** Carries the relay's author stamp (this person) on every event but a redaction. */
  content: Record<string, unknown>;
  /** The host's transaction id; a retry reuses it. */
  txnId: string;
  displayName?: string;
}

/** What `mayJoin` is asked about. */
export interface MatrixRelayIdentityJoinContext {
  webId: string;
  roomId: string;
  relayMxid: string;
}

export interface MatrixRelayIdentityOptions {
  /** Host membership check, asked before any invite or join and again after a refused send. Only `true` allows. */
  mayJoin: (context: MatrixRelayIdentityJoinContext) => boolean | Promise<boolean>;
  /** The relay identity's power level. Defaults to the room's `events_default`. */
  sendLevel?: number;
  /** The relay's author stamp field. Defaults to `cm.linked.actor`. */
  actorContentField?: string;
}

/** What was sent, and as whom. */
export interface MatrixRelayIdentitySendResult {
  eventId: string;
  sender: string;
  /**
   * `bot-room-full`: the room's power levels had no room for the relay
   * identity, so the bot sent it, stamped. `bot-original`: an edit or
   * redaction of an older bot-sent event.
   */
  via: 'relay-identity' | 'bot-room-full' | 'bot-original';
}

/** What `removeRelayIdentityFromRoom` did. */
export interface MatrixRelayIdentityRemoval {
  relayMxid: string;
  kicked: boolean;
  levelRemoved: boolean;
}

/** Past this many bytes of `users`, a new poster falls back to the bot. */
const USERS_LIMIT_BYTES = 30_000;
/** Continuwuity refuses events over this many bytes, `unsigned.prev_content` included. */
const MAX_EVENT_BYTES = 65_535;
/** Room for the event envelope around the new and previous contents. */
const EVENT_ENVELOPE_BYTES = 4_096;
/** Rewrites onto a levels write that landed in between before giving up. */
const MAX_LEVEL_WRITES = 3;
/** As `createMatrixEnforcedSendHandler`'s default `maxContentBytes`. */
const MAX_CONTENT_BYTES = DEFAULT_MAX_CONTENT_BYTES;
const MAX_REMEMBERED = 10_000;
const POWER_LEVELS = 'm.room.power_levels';
const REDACTION = 'm.room.redaction';

const isLevel = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value);
const bytes = utf8JsonBytes;
const enc = encodeURIComponent;

/** Order-independent JSON digest for binding a `txnId` to its full event (iterative: no stack depth limit). */
function canonicalJson(value: unknown): unknown {
  const root: { value: unknown } = { value: undefined };
  type Frame = { value: unknown; assign: (out: unknown) => void };
  const stack: Frame[] = [{ value, assign: (out) => { root.value = out; } }];
  while (stack.length > 0) {
    const frame = stack.pop()!;
    const current = frame.value;
    if (Array.isArray(current)) {
      const out = new Array(current.length);
      frame.assign(out);
      for (let i = current.length - 1; i >= 0; i--) {
        const index = i;
        stack.push({ value: current[index], assign: (item) => { out[index] = item; } });
      }
    } else if (isRecord(current)) {
      const out: Record<string, unknown> = {};
      frame.assign(out);
      const keys = Object.keys(current).sort();
      for (let i = keys.length - 1; i >= 0; i--) {
        const key = keys[i];
        const entry = current[key];
        if (entry !== undefined) {
          stack.push({
            value: entry,
            assign: (item) => {
              Object.defineProperty(out, key, {
                value: item,
                enumerable: true,
                writable: true,
                configurable: true,
              });
            },
          });
        }
      }
    } else {
      frame.assign(current);
    }
  }
  return root.value;
}

const eventDigestOf = (eventType: string, content: Record<string, unknown>): string =>
  createHash('sha256')
    .update(JSON.stringify({ eventType, content: canonicalJson(content) }))
    .digest('base64url');

/** Insert into a bounded map, dropping the oldest entries past `MAX_REMEMBERED`. */
function remember<K, V>(map: Map<K, V>, key: K, value: V): void {
  map.delete(key);
  map.set(key, value);
  while (map.size > MAX_REMEMBERED) {
    const oldest = map.keys().next();
    if (oldest.done) break;
    map.delete(oldest.value);
  }
}

const invalid = (message: string, cause?: unknown) =>
  new MatrixRelayIdentityError('invalid', `Matrix relay identity: ${message}`, { cause });
const forbidden = (message: string, step: MatrixRelayIdentityStep, cause?: unknown) =>
  new MatrixRelayIdentityError('forbidden', `Matrix relay identity: ${message}`, { step, cause });

const homeserver = homeserverCaller<MatrixRelayIdentityErrorKind, MatrixRelayIdentityStep, MatrixRelayIdentityError>(
  'Matrix relay identity failed',
  (kind, message, details) => new MatrixRelayIdentityError(kind, message, details),
);
const call = homeserver.call;
const refused = (step: MatrixRelayIdentityStep, result: Pick<HsResult, 'status' | 'json'>, kind?: MatrixRelayIdentityErrorKind) =>
  homeserver.refused(step, result, kind);

const targetFor = (config: MatrixBridgeConfig): HsTarget & { timeoutMs: number } => ({
  token: requireAsToken(config, (message) => new MatrixRelayIdentityError('not-configured', message)),
  timeoutMs: homeserverTimeout(config.homeserverTimeoutMs),
});

// ── process-local state ─────────────────────────────────────────────────────
const bots = new Map<string, string>(); // as_token → bot MXID
const registered = new Map<string, true>(); // `${server}\n${ra}`: registered and recorded
const registerQueues = new Map<string, Promise<unknown>>(); // one registration per server and identity
const needsLogout = new Set<string>(); // `${server}\n${ra}`: /register leaked a token whose /logout/all has not yet succeeded
const displayNames = new Map<string, string>();
const ready = new Map<string, true>(); // `${room}\n${ra}\n${eventType}\n${sendLevel ?? ''}`: joined with a sufficient level
const exclusiveRuns = new Map<string, Promise<unknown>>(); // one ensure or removal per room and identity
const levelQueues = new Map<string, Promise<unknown>>(); // one levels write per room
type Path = MatrixRelayIdentitySendResult['via'];
type EventIdentity = { eventType: string; target: string | undefined; digest: string };
// Per txn: the event it was used for, and the sender chosen before the send.
const paths = new Map<string, EventIdentity & { path: Path }>();
const restoreWriteFailures = new WeakSet<MatrixRelayIdentityError>();
// A call in flight per txn is shared, so two at once can never pick different senders.
const inFlight = new Map<
  string,
  EventIdentity & {
    sendLevel: number | undefined;
    attempt: Promise<MatrixRelayIdentitySendResult>;
  }
>();

const readyKey = (roomId: string, ra: string, eventType: string, sendLevel: number | undefined) =>
  `${roomId}\n${ra}\n${eventType}\n${sendLevel ?? ''}`;
function forgetReady(roomId: string, ra: string): void {
  const prefix = `${roomId}\n${ra}\n`;
  for (const key of [...ready.keys()]) if (key.startsWith(prefix)) ready.delete(key);
}
const sameEvent = (a: EventIdentity, b: EventIdentity) =>
  a.eventType === b.eventType && a.target === b.target && a.digest === b.digest;

async function botMxid(hsTarget: HsTarget): Promise<string> {
  const known = bots.get(hsTarget.token);
  if (known) return known;
  const result = await call('whoami', 'GET', '/account/whoami', hsTarget);
  const userId = result.json?.user_id;
  if (!result.ok || typeof userId !== 'string' || !userId.startsWith('@')) throw refused('whoami', result);
  remember(bots, hsTarget.token, userId);
  return userId;
}

/** One ensure or removal per room and identity at a time, in call order. */
const exclusive = <T>(key: string, task: () => Promise<T>): Promise<T> => serialized(exclusiveRuns, key, task);

// ── power levels ────────────────────────────────────────────────────────────

interface Levels {
  content: Record<string, unknown>;
  users: Record<string, unknown>;
  usersDefault: number;
  eventsDefault: number;
  stateDefault: number;
  events: Record<string, unknown>;
}

function parseLevels(json: unknown, result: Pick<HsResult, 'status' | 'json'>): Levels {
  const users = isRecord(json) ? (json.users ?? {}) : undefined;
  const events = isRecord(json) ? (json.events ?? {}) : undefined;
  if (!isRecord(json) || !isRecord(users) || !isRecord(events)) throw refused('levels-read', result);
  const level = (value: unknown, fallback: number) => {
    if (value === undefined) return fallback;
    if (isLevel(value)) return value;
    throw refused('levels-read', result);
  };
  return {
    content: json,
    users,
    events,
    usersDefault: level(json.users_default, 0),
    eventsDefault: level(json.events_default, 0),
    stateDefault: level(json.state_default, 50), // the spec's default when a levels event exists
  };
}

/**
 * What to do with the levels: `done` without a write, or `write` then return
 * `result` (or throw `error`) once the write is known not to have replaced
 * anyone else's. A plan called with `replacing` runs on a state our last
 * write replaced, so it must write, to put that state back.
 */
type LevelPlan<T> =
  | { done: T }
  | { write: Record<string, unknown>; result: T }
  | { write: Record<string, unknown>; error: unknown };

/** `target` with the change from `from` to `to` applied, key by key, nested records included. */
function applyChange(target: Record<string, unknown>, from: Record<string, unknown>, to: Record<string, unknown>): Record<string, unknown> {
  const out = { ...target };
  for (const key of new Set([...Object.keys(from), ...Object.keys(to)])) {
    if (same(from[key], to[key])) continue;
    if (isRecord(from[key]) && isRecord(to[key]) && isRecord(out[key])) {
      Object.defineProperty(out, key, { value: applyChange(out[key], from[key], to[key]), enumerable: true, writable: true, configurable: true });
    } else if (Object.hasOwn(to, key)) {
      Object.defineProperty(out, key, { value: to[key], enumerable: true, writable: true, configurable: true });
    } else {
      delete out[key];
    }
  }
  return out;
}

/**
 * Read-modify-write of a room's power levels, never rebuilt (room v12 refuses
 * a levels event that lists the creator), one write per room at a time in
 * this process. Others write levels too (moderators, other processes), and a
 * Matrix state write cannot be conditional, so each write is read back
 * (`unsigned.prev_content`). A write ours replaced is merged into the others'
 * state, key by key, and the plan runs again on that state. Giving up writes
 * that state back without our change.
 */
function rewriteLevels<T>(
  hsTarget: HsTarget,
  roomId: string,
  plan: (levels: Levels, replacing: boolean) => LevelPlan<T>,
): Promise<T> {
  return serialized(levelQueues, roomId, async () => {
    const path = `/rooms/${enc(roomId)}/state/${POWER_LEVELS}/`;
    const read = await call('levels-read', 'GET', path, hsTarget);
    if (!read.ok) throw refused('levels-read', read);
    let theirs = parseLevels(read.json, read); // everyone else's levels, as far as we know
    let current: Record<string, unknown> = theirs.content; // what we believe the room holds now
    let givingUp: MatrixRelayIdentityError | undefined;
    for (let attempt = 1; ; attempt++) {
      const step: LevelPlan<T> = givingUp ? { write: theirs.content, error: givingUp } : plan(theirs, attempt > 1);
      if ('done' in step) return step.done;
      const restoring = attempt > 1 || Boolean(givingUp) || 'error' in step;
      const write = await call('levels-write', 'PUT', path, hsTarget, undefined, step.write);
      const eventId = write.json?.event_id;
      if (!write.ok || typeof eventId !== 'string') {
        const error = refused('levels-write', write);
        if (restoring) restoreWriteFailures.add(error);
        throw error;
      }
      const written = await call('levels-write', 'GET', `/rooms/${enc(roomId)}/event/${enc(eventId)}`, hsTarget);
      if (!written.ok) {
        const error = refused('levels-write', written);
        if (restoring) restoreWriteFailures.add(error);
        throw error;
      }
      const replaced = written.json?.unsigned?.prev_content;
      if (!isRecord(replaced)) {
        console.warn('[matrix:relay] the homeserver did not say which power levels a write replaced; not verified');
      } else if (!same(replaced, current)) {
        // Someone wrote `replaced` over `current`, and ours replaced it: keep their change.
        const merged = applyChange(theirs.content, current, replaced);
        try {
          theirs = parseLevels(merged, written);
        } catch (cause) {
          // Only restore `merged` if our write is still live so a concurrent write is never clobbered.
          const latest = await call('levels-read', 'GET', path, hsTarget).catch(() => undefined);
          if (latest?.ok && same(latest.json, step.write)) {
            const restored = await call('levels-write', 'PUT', path, hsTarget, undefined, merged).catch(() => undefined);
            if (!restored?.ok) {
              console.error('[matrix:relay] power levels became unreadable; concurrent state could not be restored:', JSON.stringify(merged));
            }
          } else {
            console.error('[matrix:relay] power levels became unreadable; concurrent state could not be restored:', JSON.stringify(merged));
          }
          throw new MatrixRelayIdentityError('refused', 'Matrix relay identity: merged power levels are unreadable', {
            step: 'levels-write',
            cause,
          });
        }
        if (givingUp) {
          console.error('[matrix:relay] power levels kept changing; these could not be written back:', JSON.stringify(theirs.content));
          throw givingUp;
        }
        if (attempt >= MAX_LEVEL_WRITES) {
          givingUp = new MatrixRelayIdentityError('refused', 'Matrix relay identity: the room power levels kept changing', {
            step: 'levels-write',
          });
        }
        current = step.write;
        continue;
      }
      if ('error' in step) throw step.error;
      return step.result;
    }
  });
}

type Need = { kind: 'ready' } | { kind: 'full' } | { kind: 'write'; content: Record<string, unknown> };

/**
 * What the relay identity needs from `levels` to send `eventType`. An entry at
 * or below `users_default` is a mute, never raised; one above it but below a
 * risen send level is an earlier grant, raised.
 */
function levelNeed(levels: Levels, ra: string, eventType: string, sendLevel: number | undefined): Need {
  const level = sendLevel ?? levels.eventsDefault;
  const listed = Object.hasOwn(levels.users, ra);
  const entry = levels.users[ra];
  if (listed && !isLevel(entry)) throw forbidden('its power level is not a number', 'levels-read');
  const current = listed && isLevel(entry) ? entry : levels.usersDefault;
  const typeLevel = levels.events[eventType];
  const required = isLevel(typeLevel) ? typeLevel : levels.eventsDefault;
  if (current >= required) return { kind: 'ready' };
  if (listed && current <= levels.usersDefault) throw forbidden('it is muted in this room', 'levels-read');
  if (Math.max(current, level) < required) throw forbidden(`the room is locked for ${eventType}`, 'levels-read');
  // Never a level that could change state, power levels, or other people's membership and events.
  // `invite` defaults to 0 in Matrix, so only include it when explicitly raised above `users_default`;
  // likewise only include `notifications.room` when explicitly present so legacy rooms keep working.
  const levelOr = (value: unknown, fallback: number) => (isLevel(value) ? value : fallback); // the spec's defaults
  const SENSITIVE_STATE_EVENTS = [
    POWER_LEVELS,
    'm.room.join_rules',
    'm.room.member',
    'm.room.encryption',
    'm.room.tombstone',
    'm.room.history_visibility',
    'm.room.server_acl',
    'm.room.guest_access',
    'm.room.name',
    'm.room.topic',
    'm.room.avatar',
    'm.room.canonical_alias',
    'm.room.pinned_events',
    'm.room.third_party_invite',
    'm.space.child',
    'm.policy.rule.user',
    'm.policy.rule.room',
    'm.policy.rule.server',
  ];
  const ceilings = [
    levels.stateDefault,
    levelOr(levels.content.redact, 50),
    levelOr(levels.content.kick, 50),
    levelOr(levels.content.ban, 50),
  ];
  for (const stateType of SENSITIVE_STATE_EVENTS) {
    if (isLevel(levels.events[stateType])) ceilings.push(levels.events[stateType]);
  }
  if (isLevel(levels.content.invite) && levels.content.invite > Math.max(0, levels.usersDefault)) {
    ceilings.push(levels.content.invite);
  }
  if (isRecord(levels.content.notifications) && isLevel(levels.content.notifications.room)) {
    ceilings.push(levels.content.notifications.room);
  }
  const ceiling = Math.min(...ceilings);
  if (level >= ceiling) throw forbidden(`send level ${level} is at or above a moderation level (${ceiling})`, 'levels-read');
  const users = { ...levels.users, [ra]: level };
  const content = { ...levels.content, users };
  if (
    (!listed && bytes(users) > USERS_LIMIT_BYTES) ||
    bytes(content) + bytes(levels.content) + EVENT_ENVELOPE_BYTES > MAX_EVENT_BYTES
  ) {
    return { kind: 'full' };
  }
  return { kind: 'write', content };
}

/** Give the relay identity its level; `full` when the levels have no room for it. */
const ensureLevel = async (ctx: RelayContext, eventType: string): Promise<'ready' | 'full'> => {
  try {
    return await rewriteLevels(ctx.hsTarget, ctx.roomId, (levels, replacing): LevelPlan<'ready' | 'full'> => {
      try {
        const need = levelNeed(levels, ctx.ra, eventType, ctx.options.sendLevel);
        if (need.kind === 'write') return { write: need.content, result: 'ready' };
        return replacing ? { write: levels.content, result: need.kind } : { done: need.kind };
      } catch (error) {
        if (!replacing) throw error;
        return { write: levels.content, error };
      }
    });
  } catch (error) {
    if (
      error instanceof MatrixRelayIdentityError &&
      error.step === 'levels-write' &&
      !restoreWriteFailures.has(error) &&
      (error.status === 413 || error.errcode === 'M_TOO_LARGE')
    ) {
      return 'full';
    }
    throw error;
  }
};

/** Drop the relay identity's entry; `true` when there was one that was removed. */
const dropLevel = (hsTarget: HsTarget, roomId: string, ra: string): Promise<boolean> =>
  rewriteLevels(hsTarget, roomId, (levels, replacing): LevelPlan<boolean> => {
    // A mute (at or below users_default) stays, so a later join cannot lift it.
    const existed = Object.hasOwn(levels.users, ra);
    const entry = levels.users[ra];
    const muted = existed && isLevel(entry) && entry <= levels.usersDefault;
    if (!replacing && (!existed || muted)) return { done: false };
    const users = { ...levels.users };
    if (!muted) delete users[ra];
    return { write: { ...levels.content, users }, result: existed && !muted };
  });

// ── the relay identity ──────────────────────────────────────────────────────

interface RelayContext {
  localpart: string;
  hsTarget: HsTarget & { timeoutMs: number };
  config: MatrixBridgeConfig;
  recordRelayIdentity: NonNullable<MatrixBridgeConfig['recordRelayIdentity']>;
  options: MatrixRelayIdentityOptions;
  webId: string;
  roomId: string;
  ra: string;
  mainMxid?: string;
}

/**
 * Register without a login, make sure it holds none (a homeserver may ignore
 * `inhibit_login`, and an appservice login can be minted for any namespaced
 * user), and let the host map it back to the person: the WebID account data,
 * as on main accounts, and `config.recordRelayIdentity`. Any failure: nothing sent.
 * Serialized per `(serverName, ra)` so concurrent cold starts never race past `/logout/all`.
 */
function ensureRegistered(ctx: RelayContext): Promise<void> {
  const { hsTarget, ra, config } = ctx;
  const done = `${config.serverName}\n${ra}`;
  if (registered.has(done)) return Promise.resolve();
  return serialized(registerQueues, done, async () => {
    if (registered.has(done)) return;
    const result = await call('register', 'POST', '/register', hsTarget, undefined, {
      type: 'm.login.application_service',
      username: ctx.localpart,
      inhibit_login: true,
    });
    const gotToken = isRecord(result.json) && result.json.access_token !== undefined;
    if (gotToken) needsLogout.add(done);
    if (!result.ok && result.json?.errcode !== 'M_USER_IN_USE') throw refused('register', result);
    if (result.ok && !isRecord(result.json)) throw refused('register', result);
    if (result.ok && result.json.user_id !== undefined && result.json.user_id !== ra) {
      throw new MatrixRelayIdentityError('refused', 'Matrix relay identity: the homeserver registered a different id', { step: 'register' });
    }
    if (gotToken || needsLogout.has(done)) {
      // Unconditional: if /register leaked a token despite inhibit_login, keep retrying
      // /logout/all across subsequent M_USER_INUSE calls even when /devices fails or omits it.
      const logout = await call('register', 'POST', '/logout/all', hsTarget, ra, {});
      if (!logout.ok) throw refused('register', logout);
      needsLogout.delete(done);
      console.warn('[matrix:relay] a relay identity had a login; it was signed out');
    } else if (!result.ok) {
      const devices = await call('register', 'GET', '/devices', hsTarget, ra);
      if (!devices.ok || !isRecord(devices.json) || !Array.isArray(devices.json.devices)) throw refused('register', devices);
      if (devices.json.devices.length) {
        needsLogout.add(done);
        const logout = await call('register', 'POST', '/logout/all', hsTarget, ra, {});
        if (!logout.ok) throw refused('register', logout);
        needsLogout.delete(done);
        console.warn('[matrix:relay] a relay identity had a login; it was signed out');
      }
    }
    // Fatal for relay identities (unlike main accounts in identity.ts): an RA the host
    // cannot map back would lose membership and age-lane enforcement in its rooms.
    const type = config.webIdAccountDataType ?? DEFAULT_WEBID_ACCOUNT_DATA;
    const webIdData = await call('register', 'PUT', accountDataPath(ra, type), hsTarget, ra, { webId: ctx.webId });
    if (!webIdData.ok) throw refused('register', webIdData);
    try {
      await withTimeout(ctx.recordRelayIdentity(ctx.webId, ra), hsTarget.timeoutMs, 'recordRelayIdentity timed out');
    } catch (cause) {
      throw new MatrixRelayIdentityError('refused', 'Matrix relay identity: the host could not record it', { step: 'register', cause });
    }
    remember(registered, done, true);
  });
}

/** Cosmetic: a failure is logged and tried again next time. */
async function ensureDisplayName(ctx: RelayContext, displayName: string | undefined): Promise<void> {
  const name = displayName?.trim();
  if (!name || displayNames.get(ctx.ra) === name) return;
  const result = await call('register', 'PUT', `/profile/${enc(ctx.ra)}/displayname`, ctx.hsTarget, ctx.ra, { displayname: name }).catch(
    () => ({ ok: false, status: 0, json: undefined }),
  );
  if (result.ok) remember(displayNames, ctx.ra, name);
  else console.warn('[matrix:relay] could not set a relay identity display name:', result.status);
}

async function membershipOf(hsTarget: HsTarget, roomId: string, ra: string): Promise<string | undefined> {
  const member = await call('membership', 'GET', `/rooms/${enc(roomId)}/state/m.room.member/${enc(ra)}`, hsTarget);
  if (member.ok) {
    if (!isRecord(member.json) || typeof member.json.membership !== 'string') throw refused('membership', member);
    return member.json.membership;
  }
  if (member.status === 404 && member.json?.errcode === 'M_NOT_FOUND') return undefined;
  throw refused('membership', member);
}

async function askMayJoin(ctx: RelayContext): Promise<void> {
  let allowed: unknown;
  try {
    // A hung host check must not hold this room and identity's queue.
    allowed = await withTimeout(
      ctx.options.mayJoin({ webId: ctx.webId, roomId: ctx.roomId, relayMxid: ctx.ra }),
      ctx.hsTarget.timeoutMs,
      'mayJoin timed out',
    );
  } catch (cause) {
    throw forbidden('the host membership check failed', 'invite', cause);
  }
  if (allowed !== true) throw forbidden('the host does not allow it in this room', 'invite');
}

/**
 * Registered, joined and levelled, or `full`. `mayJoin` is asked once per
 * join attempt, before anything changes: whenever the relay identity is not
 * joined, and always when `recheck` (after a refused send).
 */
async function ensureRelayIdentity(
  ctx: RelayContext,
  eventType: string,
  displayName?: string,
  recheck = false,
): Promise<'ready' | 'full'> {
  const lockKey = `${ctx.roomId}\n${ctx.ra}`;
  const key = readyKey(ctx.roomId, ctx.ra, eventType, ctx.options.sendLevel);
  await ensureRegistered(ctx);
  if (!recheck && ready.has(key)) {
    await ensureDisplayName(ctx, displayName);
    return 'ready';
  }
  return exclusive(lockKey, async () => {
    if (!recheck && ready.has(key)) {
      await ensureDisplayName(ctx, displayName);
      return 'ready';
    }
    const membership = await membershipOf(ctx.hsTarget, ctx.roomId, ctx.ra);
    if (membership === 'ban') throw forbidden('banned from this room', 'membership');
    if (membership !== 'join' || recheck) await askMayJoin(ctx);
    await ensureDisplayName(ctx, displayName);
    const outcome = await ensureLevel(ctx, eventType);
    if (outcome === 'full') return outcome;
    if (membership !== 'join') {
      if (membership !== 'invite') {
        const invite = await call('invite', 'POST', `/rooms/${enc(ctx.roomId)}/invite`, ctx.hsTarget, undefined, { user_id: ctx.ra });
        if (!invite.ok) throw refused('invite', invite);
      }
      const join = await call('join', 'POST', `/rooms/${enc(ctx.roomId)}/join`, ctx.hsTarget, ctx.ra, {});
      if (!join.ok) throw refused('join', join);
    }
    remember(ready, key, true);
    return outcome;
  });
}

/** A bot-sent original is the caller's only when its author stamp names them. */
async function stampedByCaller(ctx: RelayContext, content: unknown): Promise<boolean> {
  const id = stampIdOf(content, ctx.options.actorContentField);
  if (!id) return false;
  if (sameWebId(id, ctx.webId)) return true;
  ctx.mainMxid ??= await matrixMxidFor(ctx.webId, ctx.config);
  return id === ctx.mainMxid;
}

const botTxnId = (localpart: string, txnId: string): string => {
  const raw = `relay.${localpart}.r.${txnId}`;
  if (raw.length <= 255 && enc(raw).length <= 255) return raw;
  const hash = createHash('sha256').update(txnId).digest('hex');
  return `relay.${localpart}.h.${hash}`;
};

async function deliver(
  ctx: RelayContext,
  roomId: string,
  eventType: string,
  content: Record<string, unknown>,
  txnId: string,
  redacts: string | undefined,
  asRelay: boolean,
): Promise<string> {
  const room = enc(roomId);
  // The bot's txnIds are scoped to the author: the homeserver deduplicates per sender.
  const txn = enc(asRelay ? txnId : botTxnId(ctx.localpart, txnId));
  const asUser = asRelay ? ctx.ra : undefined;
  const result =
    redacts !== undefined
      ? await call('send', 'PUT', `/rooms/${room}/redact/${enc(redacts)}/${txn}`, ctx.hsTarget, asUser,
          typeof content.reason === 'string' ? { reason: content.reason } : {})
      : await call('send', 'PUT', `/rooms/${room}/send/${enc(eventType)}/${txn}`, ctx.hsTarget, asUser, content);
  const eventId = result.json?.event_id;
  if (!result.ok || typeof eventId !== 'string' || !eventId) {
    throw refused('send', result, result.status === 403 ? 'forbidden' : 'refused');
  }
  return eventId;
}

function checkWebIdRoom(webId: unknown, roomId: unknown, config: MatrixBridgeConfig): string {
  let canonicalId: string;
  try {
    if (typeof webId !== 'string') throw new TypeError('not a string');
    canonicalId = canonicalWebId(webId);
  } catch (cause) {
    throw invalid('webId is not a WebID', cause);
  }
  const roomProblem = roomIdProblem(roomId);
  if (roomProblem) throw invalid(roomProblem);
  if (!isValidServerName(config?.serverName)) throw invalid('config.serverName is required');
  return canonicalId;
}

const sameWebId = (stamp: string, webId: string) => {
  try {
    return canonicalWebId(stamp) === webId;
  } catch {
    return false;
  }
};

function validate(input: MatrixRelayIdentitySend, options: MatrixRelayIdentityOptions, config: MatrixBridgeConfig) {
  if (!isRecord(input)) throw invalid('input is required');
  const webId = checkWebIdRoom(input.webId, input.roomId, config);
  const { eventType, content, txnId, displayName } = input;
  if (!isRecord(content)) throw invalid('content must be an object');
  let rawContent: string | undefined;
  let snapshot: unknown;
  try {
    // Snapshot once via JSON round-trip so post-await mutation and `toJSON()`
    // can never diverge between validation, digesting, and wire transmission.
    rawContent = JSON.stringify(content);
    if (rawContent === undefined) throw new TypeError('content is not JSON');
    if (utf8ByteLength(rawContent) > MAX_CONTENT_BYTES) {
      throw invalid(`content is over ${MAX_CONTENT_BYTES} bytes`);
    }
    snapshot = JSON.parse(rawContent);
  } catch (error) {
    if (error instanceof MatrixRelayIdentityError) throw error;
    throw invalid('content is not JSON');
  }
  if (!isRecord(snapshot)) throw invalid('content must be an object');
  const problem = eventShapeProblem({ roomId: input.roomId, eventType, content: snapshot, transactionId: txnId }, MAX_CONTENT_BYTES);
  if (problem) throw invalid(problem);
  if (!txnId?.trim()) throw invalid('txnId is required');
  if (displayName !== undefined && typeof displayName !== 'string') throw invalid('displayName must be a string');
  if (!isRecord(options) || typeof options.mayJoin !== 'function') throw invalid('options.mayJoin is required');
  if (typeof config.recordRelayIdentity !== 'function') {
    throw new MatrixRelayIdentityError('not-configured', `Matrix relay identity: ${RELAY_RECORDER_REQUIRED}`);
  }
  if (options.sendLevel !== undefined && (!isLevel(options.sendLevel) || options.sendLevel < 0)) {
    throw invalid('sendLevel must be a non-negative integer');
  }
  if (options.actorContentField !== undefined && (typeof options.actorContentField !== 'string' || !options.actorContentField.trim())) {
    throw invalid('actorContentField must be a string');
  }
  const changed = changedEventOf({ eventType, content: snapshot });
  if (changed === null) throw invalid('an edit or redaction needs its target event id');
  const field = options.actorContentField ?? DEFAULT_MATRIX_ACTOR_FIELD;
  const stampId = stampIdOf(snapshot, field);
  if (eventType !== REDACTION && !stampId) throw invalid(`content needs the author stamp (${field})`);
  if (snapshot[field] !== undefined && !stampId) throw invalid(`the author stamp (${field}) needs an id`);
  const { [field]: stamp, ...rest } = snapshot;
  if (hasKeyAtAnyDepth(rest, field) || (isRecord(stamp) && hasKeyAtAnyDepth(stamp, field))) {
    throw invalid(`an author stamp (${field}) may only be at the top of the content`);
  }
  return {
    webId,
    recordRelayIdentity: config.recordRelayIdentity,
    target: changed,
    stampId,
    content: snapshot,
    digest: eventDigestOf(eventType, snapshot),
  };
}

/**
 * Privileged server primitive: send one timeline event as the relay identity
 * of `webId`, a WebID the host has authenticated. Never sends as the wrong
 * identity; the one fallback (the bot, when levels are full) is chosen before
 * the send and reported in `via`.
 *
 * `txnId` is required and bound to the JSON snapshot of the event;
 * `m.room.redaction` strips every field except `reason`; author stamps must
 * live at the top level only; `recordRelayIdentity` must be idempotent.
 * See docs/relay-identities.md.
 */
export async function sendAsRelayIdentity(
  input: MatrixRelayIdentitySend,
  config: MatrixBridgeConfig,
  options: MatrixRelayIdentityOptions,
): Promise<MatrixRelayIdentitySendResult> {
  const checked = validate(input, options, config);
  const hsTarget = targetFor(config);
  const ra = await relayMxidFor(checked.webId, config);
  const ctx: RelayContext = {
    hsTarget,
    config,
    recordRelayIdentity: checked.recordRelayIdentity,
    options,
    webId: checked.webId,
    roomId: input.roomId,
    ra,
    localpart: localpartOfMxid(ra)!,
  };
  const snapshotInput: MatrixRelayIdentitySend = {
    webId: checked.webId,
    roomId: input.roomId,
    eventType: input.eventType,
    content: checked.content,
    txnId: input.txnId,
    displayName: input.displayName,
  };
  // The stamp names the author, and the relay identity is always the caller's: they must agree.
  if (checked.stampId && !(await stampedByCaller(ctx, checked.content))) {
    throw invalid("the author stamp names someone other than this person's WebID or main id");
  }
  const event: EventIdentity = { eventType: input.eventType, target: checked.target, digest: checked.digest };
  const key = `${config.serverName}\n${input.roomId}\n${ra}\n${input.txnId}`;
  const runAttempt = async (): Promise<MatrixRelayIdentitySendResult> => {
    const attempt = send(ctx, snapshotInput, event, key);
    inFlight.set(key, { ...event, sendLevel: options.sendLevel, attempt });
    try {
      return await attempt;
    } finally {
      if (inFlight.get(key)?.attempt === attempt) inFlight.delete(key);
    }
  };
  const initial = inFlight.get(key);
  if (initial) {
    if (!sameEvent(initial, event)) throw invalid('this txnId was used for another event');
    await askMayJoin(ctx);
    const seen = new Set<Promise<MatrixRelayIdentitySendResult>>();
    for (let running = inFlight.get(key); running && !seen.has(running.attempt); running = inFlight.get(key)) {
      if (!sameEvent(running, event)) throw invalid('this txnId was used for another event');
      seen.add(running.attempt);
      if (running.sendLevel !== options.sendLevel) {
        await running.attempt.catch(() => undefined);
        continue;
      }
      try {
        return await running.attempt;
      } catch (error) {
        if (!(error instanceof MatrixRelayIdentityError && error.kind === 'forbidden')) throw error;
      }
    }
  }
  return runAttempt();
}

async function send(
  ctx: RelayContext,
  input: MatrixRelayIdentitySend,
  event: EventIdentity,
  key: string,
): Promise<MatrixRelayIdentitySendResult> {
  const { target } = event;
  const memo = paths.get(key);
  if (memo && !sameEvent(memo, event)) {
    throw invalid('this txnId was used for another event');
  }
  const chosen = memo?.path;
  let path: Path | undefined = target === undefined ? chosen : undefined;
  if (target !== undefined) {
    // Ownership is read from the original every time; a remembered path only names the sender.
    const original = await call('original', 'GET', `/rooms/${enc(input.roomId)}/event/${enc(target)}`, ctx.hsTarget);
    if (original.status === 404 && original.json?.errcode === 'M_NOT_FOUND') {
      throw new MatrixRelayIdentityError('not-own-event', 'Matrix relay identity: the original event was not found', {
        status: 404,
        step: 'original',
      });
    }
    if (!original.ok || !isRecord(original.json)) throw refused('original', original);
    if (
      original.json.state_key !== undefined ||
      (typeof original.json.room_id === 'string' && original.json.room_id !== input.roomId)
    ) {
      throw new MatrixRelayIdentityError('not-own-event', "Matrix relay identity: the original is not this person's", {
        step: 'original',
      });
    }
    const sender = original.json.sender;
    const landed = original.json.unsigned && isRecord(original.json.unsigned) ? original.json.unsigned.redacted_because : undefined;
    if (input.eventType === REDACTION && isRecord(landed) && typeof landed.event_id === 'string' && landed.event_id) {
      // Already redacted: by this relay identity (always the caller's), or by the bot for this very
      // call in this process. A bot redaction from elsewhere proves nothing, as the content is gone.
      if (landed.sender === ctx.ra) return { eventId: landed.event_id, sender: ctx.ra, via: 'relay-identity' };
      if (chosen === 'bot-original' && typeof sender === 'string' && landed.sender === sender) return { eventId: landed.event_id, sender, via: 'bot-original' };
    }
    if (sender === ctx.ra) path = 'relay-identity';
    else if (typeof sender === 'string' && sender === (await botMxid(ctx.hsTarget)) && (await stampedByCaller(ctx, original.json.content))) {
      path = 'bot-original';
    } else {
      throw new MatrixRelayIdentityError('not-own-event', "Matrix relay identity: the original is not this person's", {
        step: 'original',
      });
    }
  }
  if (path === 'bot-original' || path === 'bot-room-full') {
    // Enforce ban, mute, lockRoom, and host membership before acting via the bot for older/fallback history.
    const membership = await membershipOf(ctx.hsTarget, ctx.roomId, ctx.ra);
    if (membership === 'ban') throw forbidden('banned from this room', 'membership');
    await askMayJoin(ctx);
    const levelsRead = await call('levels-read', 'GET', `/rooms/${enc(input.roomId)}/state/${POWER_LEVELS}/`, ctx.hsTarget);
    if (!levelsRead.ok) throw refused('levels-read', levelsRead);
    const levels = parseLevels(levelsRead.json, levelsRead);
    levelNeed(levels, ctx.ra, input.eventType, ctx.options.sendLevel);
  }
  // Ensure registration before the room-full check so even a bot-room-full poster is registered and recorded for ignore lists.
  if (path !== 'bot-room-full' && path !== 'bot-original') {
    if ((await ensureRelayIdentity(ctx, input.eventType, input.displayName)) === 'full') {
      // A relay-identity send already attempted, or an edit or redaction of one, never switches to the bot.
      if (target !== undefined || chosen === 'relay-identity') {
        throw new MatrixRelayIdentityError('room-full', 'Matrix relay identity: the room has no power-level room for it', {
          step: 'levels-read',
        });
      }
      path = 'bot-room-full';
      console.warn('[matrix:relay] room power levels are full; the bot sends this post');
    } else {
      path = 'relay-identity';
    }
  }
  const asRelay = path === 'relay-identity';
  const sender = asRelay ? ctx.ra : await botMxid(ctx.hsTarget);
  // Fixed before the send, so a retry of this txnId never switches sender.
  remember(paths, key, { path, ...event });
  const redacts = input.eventType === REDACTION ? target : undefined;
  try {
    return {
      eventId: await deliver(ctx, input.roomId, input.eventType, input.content, input.txnId, redacts, asRelay),
      sender,
      via: path,
    };
  } catch (error) {
    if (!asRelay || !(error instanceof MatrixRelayIdentityError) || error.kind !== 'forbidden') throw error;
    // Its level or membership went since it was cached; the person may have been removed.
    // Ask the host again before anything is re-joined or resent.
    forgetReady(ctx.roomId, ctx.ra);
    if ((await ensureRelayIdentity(ctx, input.eventType, undefined, true)) === 'full') throw error;
    return {
      eventId: await deliver(ctx, input.roomId, input.eventType, input.content, input.txnId, redacts, true),
      sender,
      via: path,
    };
  }
}

/**
 * Privileged server primitive, for when a person leaves a room or is removed:
 * kick their relay identity (a ban stays) and drop its power-levels entry.
 * Idempotent. Waits for a send that is joining it to this room.
 */
export async function removeRelayIdentityFromRoom(
  webId: string,
  roomId: string,
  config: MatrixBridgeConfig,
  options: { reason?: string } = {},
): Promise<MatrixRelayIdentityRemoval> {
  const canonicalId = checkWebIdRoom(webId, roomId, config);
  if (!isRecord(options) || (options.reason !== undefined && typeof options.reason !== 'string')) {
    throw invalid('reason must be a string');
  }
  const hsTarget = targetFor(config);
  const ra = await relayMxidFor(canonicalId, config);
  const key = `${roomId}\n${ra}`;
  return exclusive(key, async () => {
    forgetReady(roomId, ra);
    let kicked = false;
    const present = (membership: string | undefined) => membership === 'join' || membership === 'invite' || membership === 'knock';
    if (present(await membershipOf(hsTarget, roomId, ra))) {
      const kick = await call('kick', 'POST', `/rooms/${enc(roomId)}/kick`, hsTarget, undefined, {
        user_id: ra,
        ...(options.reason ? { reason: options.reason } : {}),
      });
      if (kick.ok) kicked = true;
      else if (present(await membershipOf(hsTarget, roomId, ra))) throw refused('kick', kick); // gone meanwhile is success
    }
    const levelRemoved = await dropLevel(hsTarget, roomId, ra);
    return { relayMxid: ra, kicked, levelRemoved };
  });
}

/** @internal Tests only: forget this process's caches. */
export function resetRelayIdentityCachesForTests(): void {
  for (const map of [bots, registered, registerQueues, displayNames, ready, exclusiveRuns, levelQueues, paths, inFlight]) map.clear();
  needsLogout.clear();
}
