/**
 * Matrix identity bridge — SERVER-ONLY. A verified host session yields a Matrix
 * session with no second credential: the backend holds the appservice `as_token`
 * and registers-or-logs-in the caller's puppet MXID via
 * `m.login.application_service`. (Continuwuity ships no MSC3861/MAS, so
 * appservice-mediated auth is the supported route.)
 *
 * The as_token NEVER reaches a client; callers receive only their own
 * user-scoped access token.
 */
import {
  accountDataPath,
  bridgeTarget,
  DEFAULT_HOMESERVER_TIMEOUT_MS,
  DEFAULT_WEBID_ACCOUNT_DATA,
  homeserverCaller,
  hs,
  HS_URL,
  MatrixBridgeError,
  matrixAsToken,
  matrixHsToken,
  missingRelayRecorder,
  RELAY_RECORDER_REQUIRED,
  requireAsToken,
} from './bridge.js';
import { reconcileMatrixIgnoresForMint } from './ignores.js';
import { matrixLocalpartFor, type MatrixIdDerivationConfig } from './mxid.js';

export { matrixAsToken, matrixHsToken };

export interface MatrixIdentity {
  webId: string;
  mxid: string;
  accessToken: string;
  deviceId: string;
  homeserverUrl: string;
}

/** Everything the bridge needs that is not a Matrix protocol fact. */
export interface MatrixBridgeConfig extends MatrixIdDerivationConfig {
  /** Homeserver domain — the part after the colon in an MXID. */
  serverName: string;
  /** Account-data type storing the subject's WebID on the Matrix account. */
  webIdAccountDataType?: string;
  /** Path to the appservice registration YAML, when tokens are not in env. */
  registrationPath?: string;
  /**
   * Mirror the WebID↔MXID mapping into the host's graph. Optional and non-fatal:
   * a mirror hiccup must never block a login. Hosts normally pass a writer built
   * on MatrixIdentityShape.
   */
  recordIdentity?: (webId: string, mxid: string) => Promise<unknown>;
  /**
   * Account-data type in which `setMatrixIgnore` and
   * `reconcileMatrixIgnores` record the `m.ignored_user_list` entries they
   * wrote. Defaults to `cm.linked.managed_ignores`.
   */
  managedIgnoresAccountDataType?: string;
  /**
   * The people this person ignores, as the host decides: the host chooses
   * whose lists name whom. When set, every `ensureMatrixSession` reconciles
   * the person's ignore list with it (`reconcileMatrixIgnores`) before
   * returning the session, so an ignore decided while the person had no
   * account applies once they have one. If that fails for any reason,
   * including an entry that is not a WebID (`MatrixIgnoreError` `invalid`),
   * the session is refused and the device just minted is removed. Unset:
   * sessions are minted exactly as before.
   */
  ignoredWebIdsFor?: (webId: string) => Iterable<string> | Promise<Iterable<string>>;
  /** Ignore lists also name each counterpart's relay identity (see docs/relay-identities.md). */
  relayIdentities?: boolean;
  /**
   * Required with `relayIdentities` and by `sendAsRelayIdentity`: record a
   * person's relay identity for reverse lookup, separately from
   * `recordIdentity`, so a host that keeps one Matrix id per WebID never has
   * its main id replaced. Unlike `recordIdentity` it is fatal: a relay
   * identity the host cannot resolve would be an unknown member in its rooms
   * (and lose the host's membership and age rules), so nothing is sent.
   * It must be idempotent: it can run again after a restart or for a
   * concurrent first post.
   */
  recordRelayIdentity?: (webId: string, relayMxid: string) => Promise<unknown>;
  /**
   * Milliseconds before a homeserver request counts as unreachable. Applies
   * to every call when set; unset, only relay-identity calls (and ignores
   * with `relayIdentities`) time out, after 10000.
   */
  homeserverTimeoutMs?: number;
}


/** What BROWSERS should dial: the public domain when fronted by Caddy
 *  (staging/prod), else the loopback that local dev genuinely exposes. */
const HS_PUBLIC_URL = () => process.env.MATRIX_PUBLIC_URL || HS_URL();

// Process-local bookkeeping so a revocation cannot be outrun by a mint for the
// same puppet: mints in flight when a revocation starts are awaited and
// revoked again, and mints that start during a revocation are refused.
const mintsInFlight = new Map<string, Set<Promise<unknown>>>();
const revoking = new Map<string, number>();

/**
 * Privileged server primitive. Register-or-login the puppet for `webId` and
 * return that account's user-scoped access token.
 *
 * Call this only with a WebID the host has authenticated, or a WebID the host
 * is authorized to provision (for example the other party of a direct
 * conversation the session user is allowed to open). Never pass a WebID taken
 * from a request body. The safe default for the caller's own session is
 * `createMatrixSessionHandler`, which reads the host's verified session and
 * refuses a body `webId`.
 *
 * Register wins the common first-contact case; M_USER_IN_USE falls through
 * to appservice login. Both paths are idempotent per call — each issues a
 * new device, which the client persists (device reuse is the client's job,
 * matrix-js-sdk crypto store).
 */
export async function ensureMatrixSession(
  webId: string,
  config: MatrixBridgeConfig,
  displayName?: string,
): Promise<MatrixIdentity> {
  const asToken = requireAsToken(config, (message) => new Error(message));
  if (missingRelayRecorder(config)) {
    throw new Error(`ensureMatrixSession: ${RELAY_RECORDER_REQUIRED}.`);
  }
  // Configured derivation: `keyed` mode throws here, before any homeserver
  // call, when the key is missing or short.
  const localpart = await matrixLocalpartFor(webId, config);
  const mxid = `@${localpart}:${config.serverName}`;
  if (revoking.has(mxid)) {
    throw new Error('Matrix session refused: this person\'s sessions are being revoked.');
  }
  const mint = mintSession(webId, config, displayName, asToken, localpart, mxid);
  const inFlight = mintsInFlight.get(mxid) ?? new Set<Promise<unknown>>();
  mintsInFlight.set(mxid, inFlight);
  inFlight.add(mint);
  try {
    return await mint;
  } finally {
    inFlight.delete(mint);
    if (!inFlight.size) mintsInFlight.delete(mxid);
  }
}

async function mintSession(
  webId: string,
  config: MatrixBridgeConfig,
  displayName: string | undefined,
  asToken: string,
  localpart: string,
  mxid: string,
): Promise<MatrixIdentity> {
  let session = await hs(
    '/register',
    { type: 'm.login.application_service', username: localpart },
    asToken,
    '',
    'POST',
    config.homeserverTimeoutMs,
  );
  if (!session.ok && session.json?.errcode === 'M_USER_IN_USE') {
    session = await hs(
      '/login',
      {
        type: 'm.login.application_service',
        identifier: { type: 'm.id.user', user: localpart },
      },
      asToken,
      '',
      'POST',
      config.homeserverTimeoutMs,
    );
  }
  if (!session.ok || !session.json?.access_token) {
    throw new Error(
      `Matrix session failed: ${session.json?.errcode ?? 'unknown'} ${session.json?.error ?? ''}`.trim(),
    );
  }
  const accessToken = session.json.access_token as string;
  const deviceId =
    typeof session.json.device_id === 'string' && session.json.device_id.trim()
      ? session.json.device_id.trim()
      : undefined;

  // WebID on the Matrix account: chat identity resolves back to linked data.
  // Account data is per-user server-side storage; the write is idempotent and
  // non-fatal (profile sugar, not a safety property).
  await hs(
    accountDataPath(mxid, config.webIdAccountDataType ?? DEFAULT_WEBID_ACCOUNT_DATA),
    { webId },
    accessToken,
    '',
    'PUT',
    config.homeserverTimeoutMs,
  ).catch(() => {});

  // Human display name on the puppet (authors otherwise render as raw MXIDs).
  // Cosmetic, never identity: the MXID stays the opaque anchor.
  if (displayName?.trim()) {
    await hs(
      `/profile/${encodeURIComponent(mxid)}/displayname`,
      { displayname: displayName.trim() },
      accessToken,
      '',
      'PUT',
      config.homeserverTimeoutMs,
    ).catch(() => {});
  }

  // Graph mirror for reverse lookup (MXID → subject) used by safety audits.
  // Non-fatal: a mirror hiccup must not block login; audits treat unknown
  // accounts protectively anyway.
  if (config.recordIdentity) {
    try {
      await config.recordIdentity(webId, mxid);
    } catch (cause) {
      console.warn('[matrix:identity] mirror failed:', cause);
    }
  }

  if (config.ignoredWebIdsFor) {
    try {
      const source = config.ignoredWebIdsFor;
      const result = await reconcileMatrixIgnoresForMint(webId, () => source(webId), config);
      if (result.status === 'no-account') throw new Error('Matrix account missing after provisioning');
    } catch (cause) {
      // Never hand out a session whose ignores are not in place, and remove
      // the device just minted (or log out if device_id was omitted) so no unused token stays valid.
      const cleanupTimeout = config.homeserverTimeoutMs ?? (config.relayIdentities === true ? DEFAULT_HOMESERVER_TIMEOUT_MS : undefined);
      const removed = deviceId
        ? await hs(
            `/devices/${encodeURIComponent(deviceId)}`,
            {},
            asToken,
            `?user_id=${encodeURIComponent(mxid)}`,
            'DELETE',
            cleanupTimeout,
          ).catch((error: unknown) => ({ ok: false, status: 0, json: undefined, error }))
        : await hs('/logout', {}, accessToken, '', 'POST', cleanupTimeout).catch((error: unknown) => ({
            ok: false,
            status: 0,
            json: undefined,
            error,
          }));
      let leftover = '';
      if (!removed.ok) {
        const label = deviceId ?? '(missing device_id)';
        leftover = ` The new device ${label} could not be removed (${(removed.json?.errcode ?? removed.status) || 'unreachable'}).`;
        console.warn('[matrix:identity] refused session left a device:', label, removed.json?.errcode ?? removed.status);
      }
      throw new Error(`Matrix session refused: the ignore list could not be applied.${leftover}`, { cause });
    }
  }

  return {
    webId,
    mxid,
    accessToken,
    deviceId: deviceId ?? '',
    // Browser-facing: server-side calls in this module keep using HS_URL().
    homeserverUrl: HS_PUBLIC_URL(),
  };
}

/** Why a revocation failed. `not-found`: the homeserver has no such device or user. */
export type MatrixRevocationErrorKind =
  | 'not-configured'
  | 'not-found'
  | 'refused'
  | 'unreachable';

/** A revocation that did not happen. Never swallowed: the host decides whether to retry. */
export class MatrixRevocationError extends MatrixBridgeError<MatrixRevocationErrorKind> {
  constructor(
    kind: MatrixRevocationErrorKind,
    message: string,
    details: { status?: number; errcode?: string; cause?: unknown } = {},
  ) {
    super(kind, message, details);
    this.name = 'MatrixRevocationError';
  }
}

const revocationTarget = (webId: string, config: MatrixBridgeConfig) =>
  bridgeTarget(webId, config, (message) => new MatrixRevocationError('not-configured', message));

const revocation = homeserverCaller<MatrixRevocationErrorKind, string, MatrixRevocationError>(
  'Matrix revocation failed',
  (kind, message, details) => new MatrixRevocationError(kind, message, details),
);

/** One appservice call asserted as `mxid`; any failure becomes a typed error. */
async function revokeCall(
  path: string,
  asToken: string,
  mxid: string,
  method: 'POST' | 'DELETE',
  timeoutMs?: number,
): Promise<void> {
  const step = method === 'DELETE' ? 'device' : 'logout';
  const result = await revocation.call(step, method, path, { token: asToken, timeoutMs }, mxid, {});
  if (result.ok) return;
  const errcode = typeof result.json?.errcode === 'string' ? result.json.errcode : undefined;
  const notFound = result.status === 404 || errcode === 'M_NOT_FOUND' || errcode === 'M_UNKNOWN_DEVICE';
  throw revocation.refused(step, result, notFound ? 'not-found' : 'refused');
}

/**
 * Privileged server primitive. End ONE Matrix session: delete the puppet's
 * device `deviceId` (`DELETE /devices/{deviceId}`, asserted as the person), so
 * that device's access token stops working. Use it on sign-out: the person's
 * other devices, and their encryption keys, are untouched.
 *
 * `deviceId` is the one the session route returned to that browser
 * (`MatrixSessionInfo.deviceId`). The call is scoped to this WebID's puppet,
 * so a device id reported by the client can only end that person's own device.
 *
 * Throws `MatrixRevocationError`.
 */
export async function revokeMatrixDevice(
  webId: string,
  config: MatrixBridgeConfig,
  deviceId: string,
): Promise<{ mxid: string; deviceId: string }> {
  if (typeof deviceId !== 'string' || !deviceId.trim()) {
    throw new TypeError('revokeMatrixDevice requires a deviceId');
  }
  const { asToken, mxid } = await revocationTarget(webId, config);
  await revokeCall(`/devices/${encodeURIComponent(deviceId)}`, asToken, mxid, 'DELETE', config.homeserverTimeoutMs);
  return { mxid, deviceId };
}

/**
 * Privileged server primitive. End EVERY Matrix session of the person: the
 * appservice signs their puppet out on all devices (`POST /logout/all`,
 * asserted as the person), so every token issued for them stops working and
 * their devices' encryption keys are deleted. Use it on removal, freeze and
 * deletion, not on an ordinary sign-out (`revokeMatrixDevice`).
 *
 * Order matters. First make the host refuse new sessions for the person (its
 * `resolveWebId` or `ensureSession`), then call this. Within this process the
 * package also closes the race: a mint for the person that starts while this
 * runs is refused, and one already in flight is awaited and revoked again.
 * Other server processes are not covered, so the host-side block comes first.
 *
 * It does not deactivate the account or leave rooms. Throws
 * `MatrixRevocationError`.
 */
export async function revokeMatrixSessions(
  webId: string,
  config: MatrixBridgeConfig,
): Promise<{ mxid: string }> {
  const { asToken, mxid } = await revocationTarget(webId, config);
  revoking.set(mxid, (revoking.get(mxid) ?? 0) + 1);
  try {
    let firstError: unknown;
    try {
      await revokeCall('/logout/all', asToken, mxid, 'POST', config.homeserverTimeoutMs);
    } catch (error) {
      firstError = error;
    }
    const raced = [...(mintsInFlight.get(mxid) ?? [])];
    if (raced.length) {
      await Promise.allSettled(raced);
      await revokeCall('/logout/all', asToken, mxid, 'POST', config.homeserverTimeoutMs);
      firstError = undefined;
    }
    if (firstError !== undefined) throw firstError;
  } finally {
    const left = (revoking.get(mxid) ?? 1) - 1;
    if (left > 0) revoking.set(mxid, left);
    else revoking.delete(mxid);
  }
  return { mxid };
}
