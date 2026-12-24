import { localpartOfMxid, isRelayIdentityLocalpart } from '../mxid.js';
import { actorStampOf, isRecord, isTrustedRelaySender, utf8ByteLength, utf8JsonBytes } from '../enforcement.js';
import type {
  MatrixSessionRequest,
  MatrixSessionResponse,
  WebIdFromRequest,
} from './routes.js';

export const DEFAULT_MATRIX_ACTOR_FIELD = 'cm.linked.actor';
/** @internal The enforced send route's default `maxContentBytes`. */
export const DEFAULT_MAX_CONTENT_BYTES = 64 * 1024;

export interface MatrixLogicalActor {
  /** Stable application identity (normally an MXID resolved from the verified WebID). */
  id: string;
  name?: string;
}

export interface MatrixOutboundEvent {
  callerId: string;
  actor: MatrixLogicalActor;
  roomId: string;
  eventType: string;
  content: Record<string, unknown>;
  transactionId?: string;
}

export interface MatrixEnforcementDecision {
  allowed: boolean;
  /** Silent denials return the same success envelope as dispatched events. */
  silent?: boolean;
  status?: number;
  error?: string;
  freezeAccount?: boolean;
  /** Opaque host audit data; the package never interprets or returns it. */
  metadata?: Record<string, unknown>;
}

export interface MatrixEnforcementControl {
  /** Stable identifier used in audit records and diagnostics. */
  id: string;
  evaluate(
    event: Readonly<MatrixOutboundEvent>
  ): MatrixEnforcementDecision | Promise<MatrixEnforcementDecision>;
}

export interface MatrixEnforcedSendOptions {
  /** Verified host session only. Identity is never accepted from the request body. */
  resolveWebId: WebIdFromRequest;
  /** Resolve the verified caller to the logical author stamped by the trusted relay. */
  resolveActor(
    callerId: string,
    req: MatrixSessionRequest
  ): MatrixLogicalActor | Promise<MatrixLogicalActor>;
  /** Host authorization, including proof that this is a relay-locked room. */
  authorize(
    event: Readonly<MatrixOutboundEvent>
  ): MatrixEnforcementDecision | Promise<MatrixEnforcementDecision>;
  /** One or more mandatory controls. A missing/throwing control fails closed. */
  controls: readonly MatrixEnforcementControl[];
  /** Trusted relay/appservice dispatch. Browser Matrix credentials are never used here. */
  dispatch(
    event: Readonly<MatrixOutboundEvent>
  ): { eventId: string } | Promise<{ eventId: string }>;
  /** Persist reports, restrictions, or other host policy after a denial. */
  onDenied?(
    event: Readonly<MatrixOutboundEvent>,
    decision: Readonly<MatrixEnforcementDecision>,
    controlId: string
  ): void | Promise<void>;
  /**
   * Logical author of an existing room event: the stamped actor id when the
   * relay sent it, otherwise its Matrix sender (`matrixEventActorOf` computes
   * this from the raw event). A relayed redaction or `m.replace` edit is
   * dispatched only when the target's author is the caller's own actor.
   * Anything else, including an unknown target, is refused with
   * `403 not-event-owner`; a throwing resolver is `503`. Redacting other
   * people's events belongs to `createMatrixModerationHandler`.
   */
  resolveEventActor(
    target: Readonly<{ roomId: string; eventId: string }>
  ): string | null | undefined | Promise<string | null | undefined>;
  actorContentField?: string;
  maxContentBytes?: number;
  syntheticEventId?: () => string;
}

export type MatrixEnforcedSendHandler = (
  req: MatrixSessionRequest,
  res: MatrixSessionResponse
) => Promise<unknown>;

export interface MatrixModeratedRoomPowerLevelOptions {
  relayUserId: string;
  memberUserIds?: readonly string[];
  administratorUserIds?: readonly string[];
  relayLevel?: number;
  memberLevel?: number;
  sendLevel?: number;
  stateLevel?: number;
}

const parsedBody = (body: unknown): unknown => {
  if (typeof body !== 'string') return body;
  try {
    return JSON.parse(body);
  } catch {
    return body;
  }
};


const identityKeys = [
  'webId',
  'callerId',
  'senderId',
  'userId',
  'mxid',
] as const;

function hasIdentityKey(record: Record<string, unknown>): boolean {
  return identityKeys.some((key) =>
    Object.prototype.hasOwnProperty.call(record, key)
  );
}

/**
 * Whether `key` is an own property of any object nested in `value` (iterative: no stack depth limit).
 * @internal Not part of the package entry.
 */
export function hasKeyAtAnyDepth(value: unknown, key: string): boolean {
  const pending: unknown[] = [value];
  while (pending.length) {
    const next = pending.pop();
    if (Array.isArray(next)) {
      for (const item of next) pending.push(item);
    } else if (isRecord(next)) {
      if (Object.hasOwn(next, key)) return true;
      for (const item of Object.values(next)) pending.push(item);
    }
  }
  return false;
}

/**
 * The id of the relay's author stamp in `content`, if it has one.
 * @internal Not part of the package entry.
 */
export function stampIdOf(content: unknown, field: string = DEFAULT_MATRIX_ACTOR_FIELD): string | undefined {
  return actorStampOf(content, field)?.id;
}

/** Reject `.`/`..` and control chars in values that `encodeURIComponent` already escapes (event/txn ids). */
const CONTROL_CHARS = /[\x00-\x1f\x7f]/;
const isSafePathValue = (value: string) =>
  value !== '.' && value !== '..' && !CONTROL_CHARS.test(value);

/** Reject `.`/`..`, separators, query/fragment delimiters, and control chars in room ids and event types. */
const UNSAFE_SEGMENT = /[/?#\\\x00-\x1f\x7f]/;
const isSafeSegment = (value: string) =>
  isSafePathValue(value) && !UNSAFE_SEGMENT.test(value);

/**
 * What is wrong with a room id, or `undefined`.
 * @internal Shared with the relay; not part of the package entry.
 */
export function roomIdProblem(roomId: unknown): string | undefined {
  return typeof roomId === 'string' &&
    roomId.startsWith('!') &&
    roomId.length > 1 &&
    roomId.length <= 512 &&
    !/\s/.test(roomId) &&
    isSafeSegment(roomId)
    ? undefined
    : 'roomId is not a room id';
}

/**
 * What is wrong with an outbound event's shape, or `undefined`: shared by the
 * enforced send route and `sendAsRelayIdentity`.
 * @internal Not part of the package entry.
 */
export function eventShapeProblem(
  event: { roomId?: unknown; eventType?: unknown; content?: unknown; transactionId?: unknown },
  maxContentBytes: number
): string | undefined {
  const { roomId, eventType, content, transactionId } = event;
  const roomProblem = roomIdProblem(roomId);
  if (roomProblem) return roomProblem;
  if (
    typeof eventType !== 'string' ||
    !eventType.trim() ||
    eventType.trim() !== eventType ||
    eventType.length > 255 ||
    !isSafeSegment(eventType)
  ) {
    return 'eventType is required';
  }
  if (!isRecord(content)) return 'content must be an object';
  if (
    transactionId !== undefined &&
    (typeof transactionId !== 'string' ||
      !transactionId.trim() ||
      transactionId.trim() !== transactionId ||
      transactionId.length > 255 ||
      !isSafePathValue(transactionId))
  ) {
    return 'transactionId is not a transaction id';
  }
  try {
    if (utf8JsonBytes(content) > maxContentBytes) return `content is over ${maxContentBytes} bytes`;
  } catch {
    return 'content is not JSON';
  }
  return undefined;
}

function snapshotJsonContent(
  content: unknown,
  maxContentBytes: number,
  actorContentField: string
): Record<string, unknown> | null {
  if (!isRecord(content)) return null;
  let raw: string | undefined;
  let snapshot: unknown;
  try {
    raw = JSON.stringify(content);
    if (raw === undefined || utf8ByteLength(raw) > maxContentBytes) return null;
    snapshot = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!isRecord(snapshot) || hasKeyAtAnyDepth(snapshot, actorContentField)) return null;
  return snapshot;
}

function parseEvent(
  body: unknown,
  maxContentBytes: number,
  actorContentField: string
): Omit<MatrixOutboundEvent, 'callerId' | 'actor'> | null {
  if (!isRecord(body) || hasIdentityKey(body)) return null;
  const { roomId, eventType, content, transactionId } = body;
  // Snapshot once via JSON round-trip so getters, Maps, Symbols, functions,
  // and `toJSON()` cannot diverge between size check, stamp check, and dispatch.
  const snapshot = snapshotJsonContent(content, maxContentBytes, actorContentField);
  if (!snapshot) return null;
  if (eventShapeProblem({ roomId, eventType, content: snapshot, transactionId }, maxContentBytes)) return null;
  return {
    roomId: roomId as string,
    eventType: eventType as string,
    content: snapshot,
    ...(typeof transactionId === 'string' ? { transactionId } : {}),
  };
}

/**
 * The event an outbound event acts on, when it changes someone's existing
 * event: the target of a redaction or of an `m.replace` edit. `null` means a
 * change that names no target. Reactions and replies are not changes.
 * @internal Shared with the relay; not part of the package entry.
 */
export function changedEventOf(
  event: Pick<MatrixOutboundEvent, 'eventType' | 'content'>
): string | null | undefined {
  if (event.eventType === 'm.room.redaction') {
    const redacts = event.content.redacts;
    return typeof redacts === 'string' && redacts.trim().length > 0 && isSafePathValue(redacts) ? redacts : null;
  }
  const relation = event.content['m.relates_to'];
  if (isRecord(relation) && relation.rel_type === 'm.replace') {
    return typeof relation.event_id === 'string' && relation.event_id.trim().length > 0 && isSafePathValue(relation.event_id)
      ? relation.event_id
      : null;
  }
  return undefined;
}

/**
 * Logical author of a raw Matrix event, the way the client projects it: the
 * actor the relay stamped when one of `relayUserIds` sent the event, else the
 * Matrix sender. A stamp on an event a relay did not send is ignored.
 *
 * `relayIdentityServer`: also trust the stamp from that server's relay identities.
 */
export function matrixEventActorOf(
  event: { sender?: unknown; content?: unknown },
  options: {
    relayUserIds: Iterable<string>;
    actorContentField?: string;
    relayIdentityServer?: string;
  }
): string | undefined {
  const sender = typeof event?.sender === 'string' ? event.sender : undefined;
  if (!sender) return undefined;
  if (!isTrustedRelaySender(sender, new Set(options.relayUserIds), options.relayIdentityServer)) return sender;
  const field =
    typeof options.actorContentField === 'string' && options.actorContentField.trim()
      ? options.actorContentField
      : undefined;
  return stampIdOf(event.content, field) ?? sender;
}

function failure(error: string, status = 403): MatrixEnforcementDecision {
  return { allowed: false, status, error };
}

/**
 * Framework-neutral, fail-closed relay route for visible Matrix events.
 *
 * Non-bypassability also requires the room power levels returned by
 * `createModeratedRoomPowerLevels`: members must be unable to send message
 * events directly while the trusted relay remains able to dispatch them.
 */
export function createMatrixEnforcedSendHandler(
  options: MatrixEnforcedSendOptions
): MatrixEnforcedSendHandler {
  if (!options || typeof options.resolveWebId !== 'function') {
    throw new Error('createMatrixEnforcedSendHandler requires resolveWebId');
  }
  if (typeof options.resolveActor !== 'function') {
    throw new Error('createMatrixEnforcedSendHandler requires resolveActor');
  }
  if (
    typeof options.authorize !== 'function' ||
    typeof options.dispatch !== 'function'
  ) {
    throw new Error(
      'createMatrixEnforcedSendHandler requires authorize and dispatch'
    );
  }
  if (typeof options.resolveEventActor !== 'function') {
    throw new Error(
      'createMatrixEnforcedSendHandler requires resolveEventActor'
    );
  }
  if (!Array.isArray(options.controls) || options.controls.length === 0) {
    throw new Error(
      'createMatrixEnforcedSendHandler requires at least one control'
    );
  }
  const ids = new Set<string>();
  for (const control of options.controls) {
    if (!control?.id?.trim() || typeof control.evaluate !== 'function') {
      throw new Error(
        'every Matrix enforcement control requires an id and evaluate'
      );
    }
    if (ids.has(control.id))
      throw new Error(`duplicate Matrix enforcement control: ${control.id}`);
    ids.add(control.id);
  }
  if (
    options.actorContentField !== undefined &&
    (typeof options.actorContentField !== 'string' || !options.actorContentField.trim())
  ) {
    throw new Error('createMatrixEnforcedSendHandler actorContentField must be a non-empty string');
  }
  const actorContentField =
    options.actorContentField ?? DEFAULT_MATRIX_ACTOR_FIELD;
  const maxContentBytes = options.maxContentBytes ?? DEFAULT_MAX_CONTENT_BYTES;
  const syntheticEventId =
    options.syntheticEventId ??
    (() => `$${crypto.randomUUID().replaceAll('-', '')}:relay`);

  return async (req, res) => {
    const body = parsedBody(req?.body);
    if (isRecord(body) && hasIdentityKey(body)) {
      return res.status(400).json({ error: 'identity-from-session-only' });
    }
    const parsed = parseEvent(body, maxContentBytes, actorContentField);
    if (!parsed) return res.status(400).json({ error: 'invalid-matrix-event' });

    const callerId = await options.resolveWebId(req);
    if (typeof callerId !== 'string' || !callerId.trim()) {
      return res.status(401).json({ error: 'authentication-required' });
    }
    let actor: MatrixLogicalActor;
    try {
      actor = await options.resolveActor(callerId, req);
    } catch {
      return res.status(503).json({ error: 'matrix-identity-unavailable' });
    }
    if (!actor?.id?.trim()) {
      return res.status(503).json({ error: 'matrix-identity-unavailable' });
    }
    const expectedRoomId = parsed.roomId;
    const expectedEventType = parsed.eventType;
    const expectedTransactionId = parsed.transactionId;
    const expectedActorId = actor.id;
    const expectedActor: MatrixLogicalActor = {
      id: expectedActorId,
      ...(actor.name !== undefined ? { name: actor.name } : {}),
    };
    const event: MatrixOutboundEvent = {
      callerId,
      actor: { ...expectedActor },
      roomId: expectedRoomId,
      eventType: expectedEventType,
      content: parsed.content,
      ...(expectedTransactionId !== undefined ? { transactionId: expectedTransactionId } : {}),
    };
    const targetId = changedEventOf(event);
    if (targetId === null) {
      return res.status(400).json({ error: 'invalid-matrix-event' });
    }
    const revalidate = (): Record<string, unknown> | null => {
      if (
        event.callerId !== callerId ||
        event.roomId !== expectedRoomId ||
        event.eventType !== expectedEventType ||
        event.transactionId !== expectedTransactionId ||
        !isRecord(event.actor) ||
        event.actor.id !== expectedActorId ||
        event.actor.name !== expectedActor.name
      ) {
        return null;
      }
      const verified = snapshotJsonContent(event.content, maxContentBytes, actorContentField);
      if (!verified) return null;
      if (changedEventOf({ eventType: expectedEventType, content: verified }) !== targetId) {
        return null;
      }
      return verified;
    };

    let authorization: MatrixEnforcementDecision;
    try {
      authorization = await options.authorize(event);
    } catch {
      authorization = failure('matrix-authorization-unavailable', 503);
    }
    if (!authorization.allowed) {
      return res
        .status(authorization.status ?? 403)
        .json({ error: authorization.error ?? 'forbidden' });
    }
    const verifiedAfterAuth = revalidate();
    if (!verifiedAfterAuth) {
      return res.status(400).json({ error: 'invalid-matrix-event' });
    }
    event.content = verifiedAfterAuth;

    // Ownership: a member may redact or edit only their own events here (checked after room authorization).
    if (targetId !== undefined) {
      let owner: string | null | undefined;
      try {
        owner = await options.resolveEventActor({
          roomId: expectedRoomId,
          eventId: targetId,
        });
      } catch {
        return res
          .status(503)
          .json({ error: 'matrix-event-owner-unavailable' });
      }
      if (typeof owner !== 'string' || owner !== expectedActorId) {
        return res.status(403).json({ error: 'not-event-owner' });
      }
    }

    for (const control of options.controls) {
      let decision: MatrixEnforcementDecision;
      try {
        decision = await control.evaluate(event);
      } catch {
        decision = failure('matrix-control-unavailable', 503);
      }
      if (decision.allowed) {
        const verifiedAfterControl = revalidate();
        if (!verifiedAfterControl) {
          return res.status(400).json({ error: 'invalid-matrix-event' });
        }
        event.content = verifiedAfterControl;
        continue;
      }
      try {
        await options.onDenied?.(event, decision, control.id);
      } catch {
        // Enforcement already denied the event. Audit failures never turn denial into delivery.
      }
      if (decision.silent) {
        return res.status(200).json({ event_id: syntheticEventId() });
      }
      return res
        .status(decision.status ?? 403)
        .json({ error: decision.error ?? 'event-denied' });
    }

    const verifiedContent = revalidate();
    if (!verifiedContent) {
      return res.status(400).json({ error: 'invalid-matrix-event' });
    }
    const relayed: MatrixOutboundEvent = {
      callerId,
      actor: expectedActor,
      roomId: expectedRoomId,
      eventType: expectedEventType,
      ...(expectedTransactionId !== undefined ? { transactionId: expectedTransactionId } : {}),
      content: {
        ...verifiedContent,
        [actorContentField]: expectedActor,
      },
    };
    try {
      const result = await options.dispatch(relayed);
      if (!result?.eventId) throw new Error('missing event id');
      return res.status(200).json({ event_id: result.eventId });
    } catch {
      return res.status(502).json({ error: 'matrix-relay-unavailable' });
    }
  };
}

/**
 * Power levels for a moderated room: ordinary members can sync, receive,
 * type, and send receipts, but only the trusted relay can create visible
 * timeline events. This is the protocol-level half of the enforcement seam.
 */
export function createModeratedRoomPowerLevels(
  options: MatrixModeratedRoomPowerLevelOptions
): Record<string, unknown> {
  if (!options?.relayUserId?.trim()) {
    throw new Error('createModeratedRoomPowerLevels requires relayUserId');
  }
  const relayLevel = options.relayLevel ?? 100;
  const memberLevel = options.memberLevel ?? 0;
  const sendLevel = options.sendLevel ?? 50;
  const stateLevel = options.stateLevel ?? 100;
  if (
    !Number.isSafeInteger(relayLevel) ||
    !Number.isSafeInteger(memberLevel) ||
    !Number.isSafeInteger(sendLevel) ||
    !Number.isSafeInteger(stateLevel)
  ) {
    throw new Error('moderated room levels must be safe integers');
  }
  if (
    sendLevel <= memberLevel ||
    stateLevel <= memberLevel ||
    relayLevel < sendLevel ||
    relayLevel < stateLevel
  ) {
    throw new Error(
      'moderated room levels must prevent members and permit the relay'
    );
  }
  const isRa = (id: string) => isRelayIdentityLocalpart(localpartOfMxid(id.trim().toLowerCase()));
  if (isRa(options.relayUserId)) {
    throw new Error('createModeratedRoomPowerLevels: relay identities cannot be the relay or administrators');
  }
  const users: Record<string, number> = {};
  for (const id of options.memberUserIds ?? []) {
    // A relay identity at the member level would read as muted; it gets its level when it first posts.
    if (isRa(id)) {
      throw new Error('createModeratedRoomPowerLevels: relay identities are not members; leave them out');
    }
    users[id] = memberLevel;
  }
  for (const id of options.administratorUserIds ?? []) {
    if (isRa(id)) {
      throw new Error('createModeratedRoomPowerLevels: relay identities cannot be the relay or administrators');
    }
    users[id] = relayLevel;
  }
  users[options.relayUserId] = relayLevel;
  return {
    users,
    users_default: memberLevel,
    events_default: sendLevel,
    state_default: stateLevel,
    invite: relayLevel,
    kick: relayLevel,
    ban: relayLevel,
    redact: relayLevel,
    notifications: { room: relayLevel },
  };
}
