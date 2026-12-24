/**
 * Internal plumbing shared by the backend modules — SERVER-ONLY, not part of
 * the public API: the appservice tokens, the homeserver call, the typed-error
 * base, and the WebID → appservice target resolution.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { DEFAULT_MATRIX_NAMESPACE } from '../config.js';
import { isValidServerName } from '../mxid.js';
import { matrixLocalpartFor, type MatrixIdDerivationConfig } from './mxid.js';

export { isRecord, utf8JsonBytes } from '../enforcement.js';

/** Error thrown when `withTimeout` exceeds its deadline. */
export class HostTimeoutError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'HostTimeoutError';
  }
}

/** Race `task` against a timeout so a hung host callback cannot stall a queue. */
export async function withTimeout<T>(task: Promise<T> | T, timeoutMs: number, message: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      task,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new HostTimeoutError(message)), homeserverTimeout(timeoutMs));
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

/** Account-data type storing the subject's WebID on a Matrix account. */
export const DEFAULT_WEBID_ACCOUNT_DATA = DEFAULT_MATRIX_NAMESPACE.webIdAccountDataType;

/**
 * Run `task` after every earlier task queued under `key` in `queues`, in call
 * order, whether they succeeded or failed. This process only.
 */
export function serialized<T>(queues: Map<string, Promise<unknown>>, key: string, task: () => Promise<T>): Promise<T> {
  const previous = queues.get(key) ?? Promise.resolve();
  const run = previous.then(task, task);
  const tail = run.then(
    () => undefined,
    () => undefined,
  );
  queues.set(key, tail);
  void tail.then(() => {
    if (queues.get(key) === tail) queues.delete(key);
  });
  return run;
}

export const DEFAULT_REGISTRATION_PATH = 'infra/matrix/appservice.yaml';

export const HS_URL = () => process.env.MATRIX_HS_URL || 'http://127.0.0.1:4148';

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

/**
 * One client-server API call. `json` is `undefined` when the response body is
 * not JSON. A network failure rejects.
 */
export async function hs(
  path: string,
  body: unknown,
  token: string,
  query = '',
  method: 'GET' | 'PUT' | 'POST' | 'DELETE' = 'POST',
  timeoutMs?: number,
): Promise<HsResult> {
  const res = await fetch(`${HS_URL()}/_matrix/client/v3${path}${query}`, {
    method,
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${token}`,
    },
    // Opt-in: a hung request must not hold a queue (a room's levels, a person's ignores) forever.
    ...(timeoutMs === undefined ? {} : { signal: AbortSignal.timeout(homeserverTimeout(timeoutMs)) }),
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  let json: any;
  if (typeof res.text === 'function') {
    // Read body as text so AbortSignal TimeoutError and network failures propagate
    // while non-JSON bodies (e.g. HTML proxy pages) still yield `json: undefined`.
    const text = await res.text();
    if (text) {
      try {
        json = JSON.parse(text);
      } catch {
        json = undefined;
      }
    }
  } else {
    try {
      json = await res.json();
    } catch (cause) {
      if (!(cause instanceof SyntaxError)) throw cause;
      json = undefined;
    }
  }
  return { ok: res.ok, status: res.status, json };
}

/** The default for `MatrixBridgeConfig.homeserverTimeoutMs` where relay identities are used. */
export const DEFAULT_HOMESERVER_TIMEOUT_MS = 10_000;
/** Node timers overflow past signed 32-bit int and fire in ~1 ms. */
const MAX_HOMESERVER_TIMEOUT_MS = 2_147_483_647;

export const homeserverTimeout = (timeoutMs: unknown): number =>
  typeof timeoutMs === 'number' && Number.isFinite(timeoutMs) && Number.isInteger(timeoutMs) && timeoutMs > 0
    ? Math.min(timeoutMs, MAX_HOMESERVER_TIMEOUT_MS)
    : DEFAULT_HOMESERVER_TIMEOUT_MS;

export type HsResult = { ok: boolean; status: number; json: any };

/** The appservice token and the request timeout, for `homeserverCaller`. */
export interface HsTarget {
  token: string;
  timeoutMs?: number;
}

type ErrorDetails<S extends string> = { status?: number; errcode?: string; cause?: unknown; step: S };

/**
 * `call` and `refused` for one module, with its own typed error: a network
 * failure or timeout is `unreachable`, a homeserver error `refused`.
 */
export function homeserverCaller<K extends string, S extends string, E extends Error>(
  prefix: string,
  makeError: (kind: 'unreachable' | 'refused' | K, message: string, details: ErrorDetails<S>) => E,
) {
  const refused = (step: S, result?: Pick<HsResult, 'status' | 'json'>, kind: 'refused' | K = 'refused'): E => {
    const errcode = typeof result?.json?.errcode === 'string' ? result.json.errcode : undefined;
    const detail = result ? `: ${errcode ?? result.status} ${typeof result.json?.error === 'string' ? result.json.error : ''}` : '';
    return makeError(kind, `${prefix} (${step})${detail}`.trim(), { status: result?.status, errcode, step });
  };
  const call = async (
    step: S,
    method: 'GET' | 'PUT' | 'POST' | 'DELETE',
    path: string,
    target: HsTarget,
    asUser?: string,
    body?: unknown,
  ): Promise<HsResult> => {
    try {
      return await hs(path, body, target.token, asUser ? `?user_id=${encodeURIComponent(asUser)}` : '', method, target.timeoutMs);
    } catch (cause) {
      throw makeError('unreachable', `${prefix} (${step}): homeserver unreachable`, { cause, step });
    }
  };
  return { call, refused };
}

/** Base of the backend's typed errors: a `kind`, plus the homeserver's answer when there was one. */
export class MatrixBridgeError<K extends string> extends Error {
  readonly kind: K;
  /** HTTP status from the homeserver, when it answered. */
  readonly status?: number;
  /** Matrix `errcode` from the homeserver, when it sent one. */
  readonly errcode?: string;

  constructor(
    kind: K,
    message: string,
    details: { status?: number; errcode?: string; cause?: unknown } = {},
  ) {
    super(message, details.cause === undefined ? undefined : { cause: details.cause });
    this.kind = kind;
    this.status = details.status;
    this.errcode = details.errcode;
  }
}

/** The message when `relayIdentities` or `sendAsRelayIdentity` has no `recordRelayIdentity`. */
export const RELAY_RECORDER_REQUIRED = 'relay identities require recordRelayIdentity, so the host can resolve relay identities';

/** True when relay identities are on without the recorder they need. */
export const missingRelayRecorder = (config: { relayIdentities?: boolean; recordRelayIdentity?: unknown }) =>
  config.relayIdentities === true && typeof config.recordRelayIdentity !== 'function';

export const accountDataPath = (mxid: string, type: string) =>
  `/user/${encodeURIComponent(mxid)}/account_data/${encodeURIComponent(type)}`;

/** The appservice token; `notConfigured` builds the caller's own typed error when there is none. */
export function requireAsToken(
  config: { registrationPath?: string },
  notConfigured: (message: string) => Error,
): string {
  const registrationPath = config.registrationPath ?? DEFAULT_REGISTRATION_PATH;
  const asToken = matrixAsToken(registrationPath);
  if (!asToken) {
    throw notConfigured(
      `Matrix bridge is not configured (no as_token in env or ${registrationPath}) — run the bootstrap script.`,
    );
  }
  return asToken;
}

/**
 * The appservice token and the person's MXID. `notConfigured` builds the
 * caller's own typed error when there is no as_token.
 */
export async function bridgeTarget(
  webId: string,
  config: MatrixIdDerivationConfig & { serverName: string; registrationPath?: string },
  notConfigured: (message: string) => Error,
): Promise<{ asToken: string; mxid: string }> {
  if (!isValidServerName(config?.serverName)) {
    throw new Error('serverName must be a non-empty Matrix server name');
  }
  const asToken = requireAsToken(config, notConfigured);
  const localpart = await matrixLocalpartFor(webId, config);
  return { asToken, mxid: `@${localpart}:${config.serverName}` };
}
