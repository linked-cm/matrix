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
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { matrixLocalpartFor, type MatrixIdDerivationConfig } from './mxid.js';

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
   * Account-data type in which `setMatrixIgnore`, `setMatrixMutualIgnore` and
   * `reconcileMatrixIgnores` record the `m.ignored_user_list` entries they
   * wrote. Defaults to `cm.linked.managed_ignores`.
   */
  managedIgnoresAccountDataType?: string;
  /**
   * The people this person ignores, as the host decides (the host chooses
   * whose lists name whom). When set, every `ensureMatrixSession` reconciles the person's ignore list
   * with it (`reconcileMatrixIgnores`) before returning the session, so an
   * ignore set while the person had no account applies once they have one.
   * If that fails, the session is refused and the device just minted is
   * removed. Unset: sessions are minted exactly as before.
   */
  ignoredWebIdsFor?: (webId: string) => Iterable<string> | Promise<Iterable<string>>;
}

const DEFAULT_REGISTRATION_PATH = 'infra/matrix/appservice.yaml';
const DEFAULT_WEBID_ACCOUNT_DATA = 'cm.linked.webid';

const HS_URL = () => process.env.MATRIX_HS_URL || 'http://127.0.0.1:4148';
/** What BROWSERS should dial: the public domain when fronted by Caddy
 *  (staging/prod), else the loopback that local dev genuinely exposes. */
const HS_PUBLIC_URL = () => process.env.MATRIX_PUBLIC_URL || HS_URL();

/** Read one token from env, else from the generated appservice registration. */
function readToken(
  envName: string,
  field: 'as_token' | 'hs_token',
  registrationPath: string,
): string | null {
  if (process.env[envName]) return process.env[envName]!;
  try {
    const yaml = readFileSync(join(process.cwd(), registrationPath), 'utf8');
    return yaml.match(new RegExp(`^${field}:\\s*"([^"]+)"`, 'm'))?.[1] ?? null;
  } catch {
    return null; // homeserver not provisioned — bridge disabled
  }
}

const asTokenCache = new Map<string, string | null>();
const hsTokenCache = new Map<string, string | null>();

/** as_token from env (staging/prod) or the generated registration (local dev). */
export function matrixAsToken(registrationPath = DEFAULT_REGISTRATION_PATH): string | null {
  if (!asTokenCache.has(registrationPath)) {
    asTokenCache.set(registrationPath, readToken('MATRIX_AS_TOKEN', 'as_token', registrationPath));
  }
  return asTokenCache.get(registrationPath)!;
}

/** hs_token: how the HOMESERVER authenticates itself to our appservice endpoints. */
export function matrixHsToken(registrationPath = DEFAULT_REGISTRATION_PATH): string | null {
  if (!hsTokenCache.has(registrationPath)) {
    hsTokenCache.set(registrationPath, readToken('MATRIX_HS_TOKEN', 'hs_token', registrationPath));
  }
  return hsTokenCache.get(registrationPath)!;
}

async function hs(
  path: string,
  body: unknown,
  token: string,
  query = '',
  method: 'POST' | 'DELETE' = 'POST',
) {
  const res = await fetch(`${HS_URL()}/_matrix/client/v3${path}${query}`, {
    method,
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${token}`,
    },
    body: JSON.stringify(body),
  });
  const json: any = await res.json().catch(() => ({}));
  return { ok: res.ok, status: res.status, json };
}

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
  const registrationPath = config.registrationPath ?? DEFAULT_REGISTRATION_PATH;
  const asToken = matrixAsToken(registrationPath);
  if (!asToken) {
    throw new Error(
      `Matrix bridge is not configured (no as_token in env or ${registrationPath}) — run the bootstrap script.`,
    );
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
  );
  if (!session.ok && session.json?.errcode === 'M_USER_IN_USE') {
    session = await hs(
      '/login',
      {
        type: 'm.login.application_service',
        identifier: { type: 'm.id.user', user: localpart },
      },
      asToken,
    );
  }
  if (!session.ok || !session.json?.access_token) {
    throw new Error(
      `Matrix session failed: ${session.json?.errcode ?? 'unknown'} ${session.json?.error ?? ''}`.trim(),
    );
  }
  const accessToken = session.json.access_token as string;
  const deviceId = session.json.device_id as string;

  // WebID on the Matrix account: chat identity resolves back to linked data.
  // Account data is per-user server-side storage; the write is idempotent and
  // non-fatal (profile sugar, not a safety property).
  await fetch(
    `${HS_URL()}/_matrix/client/v3/user/${encodeURIComponent(mxid)}/account_data/${encodeURIComponent(config.webIdAccountDataType ?? DEFAULT_WEBID_ACCOUNT_DATA)}`,
    {
      method: 'PUT',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${accessToken}`,
      },
      body: JSON.stringify({ webId }),
    },
  ).catch(() => {});

  // Human display name on the puppet (authors otherwise render as raw MXIDs).
  // Cosmetic, never identity: the MXID stays the opaque anchor.
  if (displayName?.trim()) {
    await fetch(
      `${HS_URL()}/_matrix/client/v3/profile/${encodeURIComponent(mxid)}/displayname`,
      {
        method: 'PUT',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${accessToken}`,
        },
        body: JSON.stringify({ displayname: displayName.trim() }),
      },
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
      const { reconcileMatrixIgnores } = await import('./ignores.js');
      await reconcileMatrixIgnores(webId, await config.ignoredWebIdsFor(webId), config);
    } catch (cause) {
      // Never hand out a session whose ignores are not in place. Remove the
      // device just minted (best effort) so no unused token stays valid.
      await hs(
        `/devices/${encodeURIComponent(deviceId)}`,
        {},
        asToken,
        `?user_id=${encodeURIComponent(mxid)}`,
        'DELETE',
      ).catch(() => {});
      throw new Error('Matrix session refused: the ignore list could not be applied.', { cause });
    }
  }

  return {
    webId,
    mxid,
    accessToken,
    deviceId,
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
export class MatrixRevocationError extends Error {
  readonly kind: MatrixRevocationErrorKind;
  /** HTTP status from the homeserver, when it answered. */
  readonly status?: number;
  /** Matrix `errcode` from the homeserver, when it sent one. */
  readonly errcode?: string;

  constructor(
    kind: MatrixRevocationErrorKind,
    message: string,
    details: { status?: number; errcode?: string; cause?: unknown } = {},
  ) {
    super(message, details.cause === undefined ? undefined : { cause: details.cause });
    this.name = 'MatrixRevocationError';
    this.kind = kind;
    this.status = details.status;
    this.errcode = details.errcode;
  }
}

async function revocationTarget(webId: string, config: MatrixBridgeConfig) {
  const registrationPath = config.registrationPath ?? DEFAULT_REGISTRATION_PATH;
  const asToken = matrixAsToken(registrationPath);
  if (!asToken) {
    throw new MatrixRevocationError(
      'not-configured',
      `Matrix bridge is not configured (no as_token in env or ${registrationPath}) — run the bootstrap script.`,
    );
  }
  const localpart = await matrixLocalpartFor(webId, config);
  return { asToken, mxid: `@${localpart}:${config.serverName}` };
}

/** One appservice call asserted as `mxid`; any failure becomes a typed error. */
async function revokeCall(
  path: string,
  asToken: string,
  mxid: string,
  method: 'POST' | 'DELETE',
): Promise<void> {
  let result: Awaited<ReturnType<typeof hs>>;
  try {
    result = await hs(path, {}, asToken, `?user_id=${encodeURIComponent(mxid)}`, method);
  } catch (cause) {
    throw new MatrixRevocationError('unreachable', 'Matrix revocation failed: homeserver unreachable', { cause });
  }
  if (result.ok) return;
  const errcode = typeof result.json?.errcode === 'string' ? result.json.errcode : undefined;
  const kind =
    result.status === 404 || errcode === 'M_NOT_FOUND' || errcode === 'M_UNKNOWN_DEVICE'
      ? 'not-found'
      : 'refused';
  throw new MatrixRevocationError(
    kind,
    `Matrix revocation failed: ${errcode ?? result.status} ${result.json?.error ?? ''}`.trim(),
    { status: result.status, errcode },
  );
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
  await revokeCall(`/devices/${encodeURIComponent(deviceId)}`, asToken, mxid, 'DELETE');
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
      await revokeCall('/logout/all', asToken, mxid, 'POST');
    } catch (error) {
      firstError = error;
    }
    const raced = [...(mintsInFlight.get(mxid) ?? [])];
    if (raced.length) {
      await Promise.allSettled(raced);
      await revokeCall('/logout/all', asToken, mxid, 'POST');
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
