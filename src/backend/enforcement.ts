import { isRelayIdentityMxid } from '../mxid.js';
import type {
  MatrixSessionRequest,
  MatrixSessionResponse,
  WebIdFromRequest,
} from './routes.js';

export const DEFAULT_MATRIX_ACTOR_FIELD = 'cm.linked.actor';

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

const isRecord = (value: unknown): value is Record<string, unknown> =>
  Boolean(value) && typeof value === 'object' && !Array.isArray(value);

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

/** Whether `key` is an own property of any object nested in `value` (iterative: no stack depth limit). */
function hasKeyAtAnyDepth(value: unknown, key: string): boolean {
  const pending: unknown[] = [value];
  while (pending.length) {
    const next = pending.pop();
    if (Array.isArray(next)) {
      pending.push(...next);
    } else if (isRecord(next)) {
      if (Object.prototype.hasOwnProperty.call(next, key)) return true;
      pending.push(...Object.values(next));
    }
  }
  return false;
}

function parseEvent(
  body: unknown,
  maxContentBytes: number,
  actorContentField: string
): Omit<MatrixOutboundEvent, 'callerId' | 'actor'> | null {
  if (!isRecord(body) || hasIdentityKey(body)) return null;
  const { roomId, eventType, content, transactionId } = body;
  if (
    typeof roomId !== 'string' ||
    !roomId.startsWith('!') ||
    roomId.length > 512 ||
    typeof eventType !== 'string' ||
    !eventType.trim() ||
    eventType.length > 255 ||
    !isRecord(content) ||
    (transactionId !== undefined &&
      (typeof transactionId !== 'string' || transactionId.length > 255))
  ) {
    return null;
  }
  try {
    if (
      new TextEncoder().encode(JSON.stringify(content)).byteLength >
      maxContentBytes
    ) {
      return null;
    }
  } catch {
    return null;
  }
  // Only the relay stamps an actor. A stamp anywhere in the content, such as
  // inside an edit's `m.new_content`, is a client claiming someone's identity.
  if (hasKeyAtAnyDepth(content, actorContentField)) return null;
  return {
    roomId,
    eventType,
    content,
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
    return typeof redacts === 'string' && redacts ? redacts : null;
  }
  const relation = event.content['m.relates_to'];
  if (isRecord(relation) && relation.rel_type === 'm.replace') {
    return typeof relation.event_id === 'string' && relation.event_id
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
 * `relayIdentityServer` (opt-in): also trust the stamp on an event sent by a
 * relay identity (`@p_r_<26 base32>:<relayIdentityServer>`, see
 * `sendAsRelayIdentity`). Only the appservice can act as one, so its stamp is
 * as trustworthy as the bot's. The same shape on any other server is its own
 * author.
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
  const relays = new Set(options.relayUserIds);
  const trusted =
    relays.has(sender) ||
    (typeof options.relayIdentityServer === 'string' &&
      isRelayIdentityMxid(sender, options.relayIdentityServer));
  if (!trusted || !isRecord(event.content)) return sender;
  const stamp =
    event.content[options.actorContentField ?? DEFAULT_MATRIX_ACTOR_FIELD];
  return isRecord(stamp) && typeof stamp.id === 'string' && stamp.id
    ? stamp.id
    : sender;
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
  const actorContentField =
    options.actorContentField ?? DEFAULT_MATRIX_ACTOR_FIELD;
  const maxContentBytes = options.maxContentBytes ?? 64 * 1024;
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
    const event: MatrixOutboundEvent = { callerId, actor, ...parsed };
    const targetId = changedEventOf(event);
    if (targetId === null) {
      return res.status(400).json({ error: 'invalid-matrix-event' });
    }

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

    // Ownership: a member may redact or edit only their own events here (checked after room authorization).
    if (targetId !== undefined) {
      let owner: string | null | undefined;
      try {
        owner = await options.resolveEventActor({
          roomId: event.roomId,
          eventId: targetId,
        });
      } catch {
        return res
          .status(503)
          .json({ error: 'matrix-event-owner-unavailable' });
      }
      if (typeof owner !== 'string' || owner !== actor.id) {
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
      if (decision.allowed) continue;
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

    const relayed: MatrixOutboundEvent = {
      ...event,
      content: {
        ...event.content,
        [actorContentField]: event.actor,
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
  if (sendLevel <= memberLevel || relayLevel < sendLevel) {
    throw new Error(
      'moderated room levels must prevent members and permit the relay'
    );
  }
  const users: Record<string, number> = { [options.relayUserId]: relayLevel };
  for (const id of options.memberUserIds ?? []) users[id] = memberLevel;
  for (const id of options.administratorUserIds ?? []) users[id] = relayLevel;
  return {
    users,
    users_default: memberLevel,
    events_default: sendLevel,
    state_default: stateLevel,
    invite: relayLevel,
    kick: relayLevel,
    ban: relayLevel,
    redact: relayLevel,
  };
}
