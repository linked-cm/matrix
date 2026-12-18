/**
 * Relay identities — SERVER-ONLY. In a moderated room the relay bot sends every
 * visible event, so a person's ignore list cannot name the author. Sending as
 * the author's relay identity, a server-only second account, lets the
 * homeserver hide those events from people who ignore them.
 * See docs/relay-identities.md.
 */
import { canonicalWebId, isRelayIdentityMxid } from '../mxid.js';
import {
  DEFAULT_WEBID_ACCOUNT_DATA,
  hs,
  isRecord,
  MatrixBridgeError,
  requireAsToken,
  serialized,
} from './bridge.js';
import { changedEventOf, DEFAULT_MATRIX_ACTOR_FIELD } from './enforcement.js';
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
  | 'profile'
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
  /**
   * The host's membership check. The package can invite a relay identity on
   * its own, which would bypass the host's membership and safeguarding rules,
   * so it asks first, every time it would invite or join one, and again after
   * a refused send before anything is re-joined or resent. Only `true` allows.
   */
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
const MAX_REMEMBERED = 10_000;
const POWER_LEVELS = 'm.room.power_levels';
const REDACTION = 'm.room.redaction';

const own = (record: Record<string, unknown>, key: string) => Object.prototype.hasOwnProperty.call(record, key);
const isLevel = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value);
const bytes = (value: unknown) => new TextEncoder().encode(JSON.stringify(value)).byteLength;
const enc = encodeURIComponent;

/** Insert into a bounded map, dropping the oldest entries past `MAX_REMEMBERED`. */
function remember<K, V>(map: Map<K, V>, key: K, value: V): void {
  map.delete(key);
  map.set(key, value);
  while (map.size > MAX_REMEMBERED) map.delete(map.keys().next().value as K);
}

const invalid = (message: string, cause?: unknown) =>
  new MatrixRelayIdentityError('invalid', `Matrix relay identity: ${message}`, { cause });
const forbidden = (message: string, step: MatrixRelayIdentityStep, cause?: unknown) =>
  new MatrixRelayIdentityError('forbidden', `Matrix relay identity: ${message}`, { step, cause });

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

// ── process-local state ─────────────────────────────────────────────────────
const bots = new Map<string, string>(); // as_token → bot MXID
const registered = new Map<string, true>(); // relay identities registered and recorded
const displayNames = new Map<string, string>();
const ready = new Map<string, true>(); // `${room}\n${ra}`: joined with a sufficient level
const exclusiveRuns = new Map<string, Promise<unknown>>(); // one ensure or removal per room and identity
const levelQueues = new Map<string, Promise<unknown>>(); // one levels write per room
type Path = MatrixRelayIdentitySendResult['via'];
const paths = new Map<string, Path>(); // per txn: the sender chosen before the send
// Continuwuity deduplicates send txnIds per sender, not redactions: a redaction in flight is shared.
const redactions = new Map<string, Promise<MatrixRelayIdentitySendResult>>();

async function botMxid(asToken: string): Promise<string> {
  const known = bots.get(asToken);
  if (known) return known;
  const result = await call('whoami', 'GET', '/account/whoami', asToken);
  const userId = result.json?.user_id;
  if (!result.ok || typeof userId !== 'string' || !userId.startsWith('@')) throw refused('whoami', result);
  remember(bots, asToken, userId);
  return userId;
}

/** One ensure or removal per room and identity at a time; a later one waits for the running one. */
async function exclusive<T>(key: string, task: () => Promise<T>): Promise<T> {
  for (let running = exclusiveRuns.get(key); running; running = exclusiveRuns.get(key)) {
    await running.catch(() => undefined);
  }
  const run = task();
  exclusiveRuns.set(key, run);
  try {
    return await run;
  } finally {
    if (exclusiveRuns.get(key) === run) exclusiveRuns.delete(key);
  }
}

// ── power levels ────────────────────────────────────────────────────────────

interface Levels {
  content: Record<string, unknown>;
  users: Record<string, unknown>;
  usersDefault: number;
  eventsDefault: number;
  stateDefault: number;
  events: Record<string, unknown>;
}

function parseLevels(json: unknown, result: { status: number; json: any }): Levels {
  const users = isRecord(json) ? (json.users ?? {}) : undefined;
  const events = isRecord(json) ? (json.events ?? {}) : undefined;
  if (!isRecord(json) || !isRecord(users) || !isRecord(events)) throw refused('levels-read', result);
  const level = (value: unknown, fallback: number) => (value === undefined ? fallback : isLevel(value) ? value : NaN);
  const parsed = {
    content: json,
    users,
    events,
    usersDefault: level(json.users_default, 0),
    eventsDefault: level(json.events_default, 0),
    stateDefault: level(json.state_default, 50), // the spec's default when a levels event exists
  };
  if ([parsed.usersDefault, parsed.eventsDefault, parsed.stateDefault].some(Number.isNaN)) throw refused('levels-read', result);
  return parsed;
}

/**
 * What to do with the levels: `done` without a write, or `write` then return
 * `result` (or throw `error`) once the write is known not to have replaced
 * anyone else's. `replacing` means our last write did replace one, and the
 * plan now runs on that one: it must write, to put it back.
 */
type LevelPlan<T> = { done: T } | { write: Record<string, unknown>; result: T; error?: unknown };

/**
 * Read-modify-write of a room's power levels, never rebuilt (room v12 refuses
 * a levels event that lists the creator), one write per room at a time in
 * this process. Each write is read back (`unsigned.prev_content`): a write
 * from elsewhere that landed in between, such as a moderator's mute, is put
 * back by planning again on it.
 */
function rewriteLevels<T>(
  asToken: string,
  roomId: string,
  plan: (levels: Levels, replacing: boolean) => LevelPlan<T>,
): Promise<T> {
  return serialized(levelQueues, roomId, async () => {
    const path = `/rooms/${enc(roomId)}/state/${POWER_LEVELS}/`;
    const read = await call('levels-read', 'GET', path, asToken);
    if (!read.ok) throw refused('levels-read', read);
    let levels = parseLevels(read.json, read);
    let expected: unknown = read.json;
    for (let attempt = 1; ; attempt++) {
      const step = plan(levels, attempt > 1);
      if ('done' in step) return step.done;
      const write = await call('levels-write', 'PUT', path, asToken, undefined, step.write);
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
        levels = parseLevels(replaced, written);
        expected = step.write;
        continue;
      }
      if (step.error) throw step.error;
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
  const listed = own(levels.users, ra);
  if (listed && !isLevel(levels.users[ra])) throw forbidden('its power level is not a number', 'levels-read');
  const current = listed ? (levels.users[ra] as number) : levels.usersDefault;
  const typeLevel = levels.events[eventType];
  const required = isLevel(typeLevel) ? typeLevel : levels.eventsDefault;
  if (current >= required) return { kind: 'ready' };
  if (listed && current <= levels.usersDefault) throw forbidden('it is muted in this room', 'levels-read');
  if (Math.max(current, level) < required) throw forbidden(`the room is locked for ${eventType}`, 'levels-read');
  if (level >= levels.stateDefault) {
    throw forbidden(`send level ${level} is at or above state_default ${levels.stateDefault}`, 'levels-read');
  }
  const users = { ...levels.users, [ra]: level };
  const content = { ...levels.content, users };
  if (bytes(users) > USERS_LIMIT_BYTES || bytes(content) + bytes(levels.content) + EVENT_ENVELOPE_BYTES > MAX_EVENT_BYTES) {
    return { kind: 'full' };
  }
  return { kind: 'write', content };
}

/** Give the relay identity its level; `full` when the levels have no room for it. */
const ensureLevel = (ctx: RelayContext, eventType: string): Promise<'ready' | 'full'> =>
  rewriteLevels(ctx.asToken, ctx.roomId, (levels, replacing): LevelPlan<'ready' | 'full'> => {
    if (!replacing) {
      const need = levelNeed(levels, ctx.ra, eventType, ctx.options.sendLevel);
      return need.kind === 'write' ? { write: need.content, result: 'ready' } : { done: need.kind };
    }
    // Our write replaced another one: put it back, with the entry if it still allows one.
    try {
      const need = levelNeed(levels, ctx.ra, eventType, ctx.options.sendLevel);
      return need.kind === 'write' ? { write: need.content, result: 'ready' } : { write: levels.content, result: need.kind };
    } catch (error) {
      return { write: levels.content, result: 'ready', error };
    }
  });

/** Drop the relay identity's entry; `true` when there was one. */
const dropLevel = (asToken: string, roomId: string, ra: string): Promise<boolean> =>
  rewriteLevels(asToken, roomId, (levels, replacing): LevelPlan<boolean> => {
    // A mute (at or below users_default) stays, so a later join cannot lift it.
    const muted = own(levels.users, ra) && isLevel(levels.users[ra]) && (levels.users[ra] as number) <= levels.usersDefault;
    if (!replacing && (!own(levels.users, ra) || muted)) return { done: false };
    const users = { ...levels.users };
    if (!muted) delete users[ra];
    return { write: { ...levels.content, users }, result: !muted };
  });

// ── the relay identity ──────────────────────────────────────────────────────

interface RelayContext {
  asToken: string;
  config: MatrixBridgeConfig;
  options: MatrixRelayIdentityOptions;
  webId: string;
  roomId: string;
  ra: string;
}

/**
 * Register without a login, make sure it holds none (a homeserver may ignore
 * `inhibit_login`, and an appservice login can be minted for any namespaced
 * user), and let the host map it back to the person: the WebID account data,
 * as on main accounts, and `config.recordIdentity`. Any failure: nothing sent.
 */
async function ensureRegistered(ctx: RelayContext): Promise<void> {
  const { asToken, ra, config } = ctx;
  if (registered.has(ra)) return;
  const result = await call('register', 'POST', '/register', asToken, undefined, {
    type: 'm.login.application_service',
    username: ra.slice(1, ra.indexOf(':')),
    inhibit_login: true,
  });
  if (!result.ok && result.json?.errcode !== 'M_USER_IN_USE') throw refused('register', result);
  if (result.ok && result.json?.user_id !== undefined && result.json.user_id !== ra) {
    throw new MatrixRelayIdentityError('refused', 'Matrix relay identity: the homeserver registered a different id', { step: 'register' });
  }
  if (!result.ok || result.json?.access_token !== undefined) {
    const devices = await call('register', 'GET', '/devices', asToken, ra);
    if (!devices.ok || !isRecord(devices.json) || !Array.isArray(devices.json.devices)) throw refused('register', devices);
    if (devices.json.devices.length) {
      const logout = await call('register', 'POST', '/logout/all', asToken, ra, {});
      if (!logout.ok) throw refused('register', logout);
      console.warn('[matrix:relay] a relay identity had a login; it was signed out');
    }
  }
  const type = config.webIdAccountDataType ?? DEFAULT_WEBID_ACCOUNT_DATA;
  const webIdData = await call('register', 'PUT', `/user/${enc(ra)}/account_data/${enc(type)}`, asToken, ra, { webId: ctx.webId });
  if (!webIdData.ok) throw refused('register', webIdData);
  if (config.recordIdentity) {
    try {
      await config.recordIdentity(ctx.webId, ra);
    } catch (cause) {
      throw new MatrixRelayIdentityError('refused', 'Matrix relay identity: the host could not record it', { step: 'register', cause });
    }
  }
  remember(registered, ra, true);
}

/** Cosmetic: a failure is logged and tried again next time. */
async function ensureDisplayName(ctx: RelayContext, displayName: string | undefined): Promise<void> {
  const name = displayName?.trim();
  if (!name || displayNames.get(ctx.ra) === name) return;
  const result = await call('profile', 'PUT', `/profile/${enc(ctx.ra)}/displayname`, ctx.asToken, ctx.ra, { displayname: name }).catch(
    () => ({ ok: false, status: 0, json: undefined }),
  );
  if (result.ok) remember(displayNames, ctx.ra, name);
  else console.warn('[matrix:relay] could not set a relay identity display name:', result.status);
}

async function membershipOf(asToken: string, roomId: string, ra: string): Promise<string | undefined> {
  const member = await call('membership', 'GET', `/rooms/${enc(roomId)}/state/m.room.member/${enc(ra)}`, asToken);
  if (member.ok) return typeof member.json?.membership === 'string' ? member.json.membership : undefined;
  if (member.status === 404 && member.json?.errcode === 'M_NOT_FOUND') return undefined;
  throw refused('membership', member);
}

async function askMayJoin(ctx: RelayContext): Promise<void> {
  let allowed: unknown;
  try {
    allowed = await ctx.options.mayJoin({ webId: ctx.webId, roomId: ctx.roomId, relayMxid: ctx.ra });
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
  const key = `${ctx.roomId}\n${ctx.ra}`;
  await ensureRegistered(ctx);
  await ensureDisplayName(ctx, displayName);
  if (!recheck && ready.has(key)) return 'ready';
  return exclusive(key, async () => {
    if (!recheck && ready.has(key)) return 'ready';
    const membership = await membershipOf(ctx.asToken, ctx.roomId, ctx.ra);
    if (membership === 'ban') throw forbidden('banned from this room', 'membership');
    if (membership !== 'join' || recheck) await askMayJoin(ctx);
    const outcome = await ensureLevel(ctx, eventType);
    if (outcome === 'full') return outcome;
    if (membership !== 'join') {
      if (membership !== 'invite') {
        const invite = await call('invite', 'POST', `/rooms/${enc(ctx.roomId)}/invite`, ctx.asToken, undefined, { user_id: ctx.ra });
        if (!invite.ok) throw refused('invite', invite);
      }
      const join = await call('join', 'POST', `/rooms/${enc(ctx.roomId)}/join`, ctx.asToken, ctx.ra, {});
      if (!join.ok) throw refused('join', join);
    }
    remember(ready, key, true);
    return outcome;
  });
}

/** A bot-sent original is the caller's only when its author stamp names them. */
async function stampedByCaller(ctx: RelayContext, content: unknown): Promise<boolean> {
  const stamp = isRecord(content) ? content[ctx.options.actorContentField ?? DEFAULT_MATRIX_ACTOR_FIELD] : undefined;
  const id = isRecord(stamp) && typeof stamp.id === 'string' ? stamp.id : undefined;
  return !!id && (sameWebId(id, ctx.webId) || id === (await matrixMxidFor(ctx.webId, ctx.config)));
}

async function deliver(ctx: RelayContext, input: MatrixRelayIdentitySend, redacts: string | undefined, asRelay: boolean): Promise<string> {
  const room = enc(input.roomId);
  // The bot's txnIds are scoped to the author: the homeserver deduplicates per sender.
  const txn = enc(asRelay ? input.txnId : `relay.${ctx.ra.slice(1, ctx.ra.indexOf(':'))}.${input.txnId}`);
  const asUser = asRelay ? ctx.ra : undefined;
  const result =
    redacts !== undefined
      ? await call('send', 'PUT', `/rooms/${room}/redact/${enc(redacts)}/${txn}`, ctx.asToken, asUser,
          typeof input.content.reason === 'string' ? { reason: input.content.reason } : {})
      : await call('send', 'PUT', `/rooms/${room}/send/${enc(input.eventType)}/${txn}`, ctx.asToken, asUser, input.content);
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
  if (typeof roomId !== 'string' || !roomId.startsWith('!') || roomId.length > 512) throw invalid('roomId is not a room id');
  if (typeof config?.serverName !== 'string' || !config.serverName) throw invalid('config.serverName is required');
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
  if (typeof eventType !== 'string' || !eventType.trim() || eventType.length > 255) throw invalid('eventType is required');
  if (!isRecord(content)) throw invalid('content must be an object');
  if (typeof txnId !== 'string' || !txnId || txnId.length > 255) throw invalid('txnId is required');
  if (displayName !== undefined && typeof displayName !== 'string') throw invalid('displayName must be a string');
  if (!isRecord(options) || typeof options.mayJoin !== 'function') throw invalid('options.mayJoin is required');
  if (options.sendLevel !== undefined && (!isLevel(options.sendLevel) || options.sendLevel < 0)) {
    throw invalid('sendLevel must be a non-negative integer');
  }
  if (options.actorContentField !== undefined && (typeof options.actorContentField !== 'string' || !options.actorContentField)) {
    throw invalid('actorContentField must be a string');
  }
  const changed = changedEventOf({ eventType, content });
  if (changed === null) throw invalid('an edit or redaction needs its target event id');
  const field = options.actorContentField ?? DEFAULT_MATRIX_ACTOR_FIELD;
  const stamp = content[field];
  const stampId = isRecord(stamp) && typeof stamp.id === 'string' && stamp.id ? stamp.id : undefined;
  if (eventType !== REDACTION && !stampId) throw invalid(`content needs the author stamp (${field})`);
  if (stamp !== undefined && !stampId) throw invalid(`the author stamp (${field}) needs an id`);
  return { webId, target: changed, stampId };
}

/**
 * Privileged server primitive: send one timeline event as the relay identity
 * of `webId`, a WebID the host has authenticated. Never a silent send as the
 * wrong identity: every failure throws `MatrixRelayIdentityError` before the
 * send, and the one fallback, the bot when the room's levels are full, is
 * chosen before the send and reported in `via`. Edits and redactions go as
 * their original's sender. See docs/relay-identities.md.
 */
export async function sendAsRelayIdentity(
  input: MatrixRelayIdentitySend,
  config: MatrixBridgeConfig,
  options: MatrixRelayIdentityOptions,
): Promise<MatrixRelayIdentitySendResult> {
  const checked = validate(input, options, config);
  const asToken = requireAsToken(config, (message) => new MatrixRelayIdentityError('not-configured', message));
  const ra = await relayMxidFor(checked.webId, config);
  // The stamp names the author, and the relay identity is always the caller's: they must agree.
  if (checked.stampId && !sameWebId(checked.stampId, checked.webId) && checked.stampId !== (await matrixMxidFor(checked.webId, config))) {
    throw invalid("the author stamp names someone other than this person's WebID or main id");
  }
  const ctx: RelayContext = { asToken, config, options, webId: checked.webId, roomId: input.roomId, ra };
  const key = `${config.serverName}\n${input.roomId}\n${ra}\n${input.txnId}`;
  if (input.eventType !== REDACTION) return send(ctx, input, checked.target, key);
  const running = redactions.get(key);
  if (running) return running;
  const attempt = send(ctx, input, checked.target, key);
  redactions.set(key, attempt);
  try {
    return await attempt;
  } finally {
    if (redactions.get(key) === attempt) redactions.delete(key);
  }
}

async function send(
  ctx: RelayContext,
  input: MatrixRelayIdentitySend,
  target: string | undefined,
  key: string,
): Promise<MatrixRelayIdentitySendResult> {
  const chosen = paths.get(key);
  let path = chosen;
  let original: Awaited<ReturnType<typeof call>> | undefined;
  // A redaction always reads its target, so a retry finds one that already landed.
  if (target !== undefined && (!path || input.eventType === REDACTION)) {
    original = await call('original', 'GET', `/rooms/${enc(input.roomId)}/event/${enc(target)}`, ctx.asToken);
    if (original.status === 404) {
      throw new MatrixRelayIdentityError('not-own-event', 'Matrix relay identity: the original event was not found', {
        status: 404,
        step: 'original',
      });
    }
    if (!original.ok) throw refused('original', original);
    const sender = original.json?.sender;
    if (!path) {
      if (sender === ctx.ra) path = 'relay-identity';
      else if (typeof sender === 'string' && sender === (await botMxid(ctx.asToken)) && (await stampedByCaller(ctx, original.json?.content))) {
        path = 'bot-original';
      } else {
        throw new MatrixRelayIdentityError('not-own-event', 'Matrix relay identity: the original was sent by someone else', {
          step: 'original',
        });
      }
    }
  }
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
  const sender = asRelay ? ctx.ra : await botMxid(ctx.asToken);
  // Fixed before the send, so a retry of this txnId never switches sender.
  remember(paths, key, path);
  const redacts = input.eventType === REDACTION ? target : undefined;
  const landed = original?.json?.unsigned?.redacted_because;
  if (redacts !== undefined && isRecord(landed) && landed.sender === sender && typeof landed.event_id === 'string') {
    return { eventId: landed.event_id, sender, via: path }; // landed on an earlier attempt
  }
  try {
    return { eventId: await deliver(ctx, input, redacts, asRelay), sender, via: path };
  } catch (error) {
    if (!asRelay || !(error instanceof MatrixRelayIdentityError) || error.kind !== 'forbidden') throw error;
    // Its level or membership went since it was cached; the person may have been removed.
    // Ask the host again before anything is re-joined or resent.
    ready.delete(`${ctx.roomId}\n${ctx.ra}`);
    if ((await ensureRelayIdentity(ctx, input.eventType, undefined, true)) === 'full') throw error;
    return { eventId: await deliver(ctx, input, redacts, true), sender, via: path };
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
  const asToken = requireAsToken(config, (message) => new MatrixRelayIdentityError('not-configured', message));
  const ra = await relayMxidFor(canonicalId, config);
  const key = `${roomId}\n${ra}`;
  return exclusive(key, async () => {
    ready.delete(key);
    let kicked = false;
    const present = (membership: string | undefined) => membership === 'join' || membership === 'invite' || membership === 'knock';
    if (present(await membershipOf(asToken, roomId, ra))) {
      const kick = await call('kick', 'POST', `/rooms/${enc(roomId)}/kick`, asToken, undefined, {
        user_id: ra,
        ...(options.reason ? { reason: options.reason } : {}),
      });
      if (kick.ok) kicked = true;
      else if (present(await membershipOf(asToken, roomId, ra))) throw refused('kick', kick); // gone meanwhile is success
    }
    const levelRemoved = await dropLevel(asToken, roomId, ra);
    return { relayMxid: ra, kicked, levelRemoved };
  });
}

/** @internal Tests only: forget this process's caches. */
export function resetRelayIdentityCachesForTests(): void {
  for (const map of [bots, registered, displayNames, ready, exclusiveRuns, levelQueues, paths, redactions]) map.clear();
}
