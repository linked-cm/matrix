/**
 * Internal plumbing shared by the backend modules — SERVER-ONLY, not part of
 * the public API: the appservice tokens, the homeserver call, the typed-error
 * base, and the WebID → appservice target resolution.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { isRelayIdentityLocalpart } from '../mxid.js';
import { matrixLocalpartFor, type MatrixIdDerivationConfig } from './mxid.js';

/**
 * Refuse a relay identity where a person's main account is meant. Relay
 * identities are never signed in, signed out or given account data by these
 * paths; the main derivation cannot produce one, and this keeps it so.
 */
export function assertNotRelayIdentity(localpart: string, refused: (message: string) => Error): void {
  if (isRelayIdentityLocalpart(localpart)) {
    throw refused('Matrix bridge refused: a relay identity is never a session, revocation or ignore-list account.');
  }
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
): Promise<{ ok: boolean; status: number; json: any }> {
  const res = await fetch(`${HS_URL()}/_matrix/client/v3${path}${query}`, {
    method,
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${token}`,
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const json: any = await res.json().catch(() => undefined);
  return { ok: res.ok, status: res.status, json };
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

/**
 * The appservice token and the person's MXID. `notConfigured` builds the
 * caller's own typed error when there is no as_token.
 */
export async function bridgeTarget(
  webId: string,
  config: MatrixIdDerivationConfig & { serverName: string; registrationPath?: string },
  notConfigured: (message: string) => Error,
  refused: (message: string) => Error = (message) => new Error(message),
): Promise<{ asToken: string; mxid: string }> {
  const registrationPath = config.registrationPath ?? DEFAULT_REGISTRATION_PATH;
  const asToken = matrixAsToken(registrationPath);
  if (!asToken) {
    throw notConfigured(
      `Matrix bridge is not configured (no as_token in env or ${registrationPath}) — run the bootstrap script.`,
    );
  }
  const localpart = await matrixLocalpartFor(webId, config);
  assertNotRelayIdentity(localpart, refused);
  return { asToken, mxid: `@${localpart}:${config.serverName}` };
}
