import { isRelayIdentityMxid } from './mxid.js';

/** @internal Shared with client and backend enforcement; not part of the package entry. */
export const isRecord = (value: unknown): value is Record<string, unknown> =>
  Boolean(value) && typeof value === 'object' && !Array.isArray(value);

/** @internal UTF-8 byte length of a string. */
export const utf8ByteLength = (value: string): number =>
  new TextEncoder().encode(value).byteLength;

/** @internal UTF-8 byte length of `JSON.stringify(value)`; throws `TypeError` if not JSON. */
export function utf8JsonBytes(value: unknown): number {
  const json = JSON.stringify(value);
  if (json === undefined) throw new TypeError('value is not JSON');
  return utf8ByteLength(json);
}

/** @internal Shared with client and backend enforcement; not part of the package entry. */
export function isTrustedRelaySender(
  sender: string,
  relays: ReadonlySet<string>,
  relayIdentityServer?: string,
): boolean {
  if (!sender) return false;
  return (
    relays.has(sender) ||
    (typeof relayIdentityServer === 'string' && isRelayIdentityMxid(sender, relayIdentityServer))
  );
}

/** @internal Shared with client and backend enforcement; not part of the package entry. */
export function actorStampOf(
  content: unknown,
  field = 'cm.linked.actor',
): { id: string; name?: unknown } | undefined {
  const stamp = isRecord(content) && Object.hasOwn(content, field) ? content[field] : undefined;
  return isRecord(stamp) && typeof stamp.id === 'string' && stamp.id.trim().length > 0
    ? (stamp as { id: string; name?: unknown })
    : undefined;
}

/** Server-issued proof that visible events must use a mandatory relay route. */
export interface MatrixEnforcementSession {
  mode: 'relay';
  /** Stable host policy identifier, useful when clients require a particular policy. */
  policyId: string;
  /** Authenticated host route backed by `createMatrixEnforcedSendHandler`. */
  sendRoute: string;
  /** Trusted logical-author field stamped by the relay. */
  actorContentField?: string;
  /** Allow end-to-end encrypted rooms to send and redact directly via client Megolm encryption. */
  allowDirectEncryptedRooms?: boolean;
}

export interface MatrixEnforcementRequirement {
  /** `true` accepts any active relay policy; a string requires that policy id. */
  policyId?: string;
}

export function assertMatrixEnforcement(
  session: { enforcement?: MatrixEnforcementSession },
  requirement: boolean | MatrixEnforcementRequirement | undefined
): void {
  if (!requirement) return;
  const enforcement = session.enforcement;
  if (
    !enforcement ||
    enforcement.mode !== 'relay' ||
    typeof enforcement.sendRoute !== 'string' ||
    !enforcement.sendRoute.trim() ||
    typeof enforcement.policyId !== 'string' ||
    !enforcement.policyId.trim()
  ) {
    throw new Error('matrix enforcement is required but unavailable');
  }
  if (
    enforcement.allowDirectEncryptedRooms !== undefined &&
    typeof enforcement.allowDirectEncryptedRooms !== 'boolean'
  ) {
    throw new Error(
      'matrix enforcement allowDirectEncryptedRooms must be boolean'
    );
  }
  if (
    enforcement.actorContentField !== undefined &&
    (typeof enforcement.actorContentField !== 'string' || !enforcement.actorContentField.trim())
  ) {
    throw new Error(
      'matrix enforcement actorContentField must be a non-empty string'
    );
  }
  const policyId =
    typeof requirement === 'object' ? requirement.policyId : undefined;
  if (policyId && enforcement.policyId !== policyId) {
    throw new Error(`matrix enforcement policy mismatch: expected ${policyId}`);
  }
}
