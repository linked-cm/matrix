/**
 * Server-side MXID derivation — SERVER-ONLY. Applies the configured
 * `idDerivation` (see `src/mxid.ts` for both modes). In `keyed` mode the HMAC
 * key is read here, from `MatrixBridgeConfig.idKey` or the `MATRIX_ID_KEY`
 * environment variable, and nowhere else. It never leaves this process: no
 * response, client config or log carries it.
 */
import type { MatrixIdDerivation } from '../config.js';
import {
  isRelayIdentityMxid,
  isValidServerName,
  keyedLocalpartForWebId,
  keyedRelayLocalpartForWebId,
  localpartForWebId,
  MIN_ID_KEY_BYTES,
  relayLocalpartForWebId,
} from '../mxid.js';

/** Environment variable holding the `keyed` mode key when config has none. */
export const MATRIX_ID_KEY_ENV = 'MATRIX_ID_KEY';

/** A key with fewer distinct byte values than this is refused as weak. */
const MIN_DISTINCT_KEY_BYTES = 8;

let warnedKeyIgnored = false;

/** Once per process: a key is configured but ids stay public. Never throws. */
function warnIfKeyIgnored(config: MatrixIdDerivationConfig): void {
  if (warnedKeyIgnored) return;
  const envKey = process.env[MATRIX_ID_KEY_ENV];
  if (config.idKey === undefined && !envKey) return;
  warnedKeyIgnored = true;
  console.warn(
    `[matrix:identity] ${MATRIX_ID_KEY_ENV} (or idKey) is set but idDerivation is not 'keyed', so MXIDs stay public (SHA-256 of the WebID). Set idDerivation: 'keyed' to use the key, or remove it.`,
  );
}

/** The id derivation settings of a bridge config. */
export interface MatrixIdDerivationConfig {
  /** `public` (default) or `keyed`. See `src/mxid.ts`. */
  idDerivation?: MatrixIdDerivation;
  /**
   * `keyed` mode key, at least 32 bytes (a string counts its UTF-8 bytes) with
   * at least 8 distinct byte values. A string key with leading or trailing whitespace is refused, never trimmed;
   * a valid key is used exactly as given. When absent, `MATRIX_ID_KEY` is read
   * from the environment. Changing it changes every keyed id; rotation is
   * unsupported.
   */
  idKey?: string | Uint8Array;
}

type ResolvedDerivation =
  | { mode: 'public' }
  | { mode: 'keyed'; key: Uint8Array };

function keyBytes(raw: string | Uint8Array | undefined): Uint8Array | null {
  if (raw instanceof Uint8Array) return raw;
  if (typeof raw === 'string' && raw.length > 0) return new TextEncoder().encode(raw);
  return null;
}

function resolveDerivation(config: MatrixIdDerivationConfig): ResolvedDerivation {
  const mode = config.idDerivation ?? 'public';
  if (mode === 'public') {
    warnIfKeyIgnored(config);
    return { mode };
  }
  if (mode !== 'keyed') {
    throw new Error(
      `Unknown Matrix idDerivation '${String(mode)}' — expected 'public' or 'keyed'.`,
    );
  }
  const raw = config.idKey ?? process.env[MATRIX_ID_KEY_ENV];
  // Fail closed rather than trim: trimming would silently derive different ids
  // from the bytes another deployment hashes. A valid key is used byte for byte.
  if (typeof raw === 'string' && raw.length > 0 && /^\s|\s$/.test(raw)) {
    throw new Error(
      `Matrix idDerivation 'keyed' key has leading or trailing whitespace: ${MATRIX_ID_KEY_ENV} (or idKey) looks like it came from a file with a stray newline. Remove the whitespace; the key is never trimmed.`,
    );
  }
  const key = keyBytes(raw);
  if (!key) {
    throw new Error(
      `Matrix idDerivation 'keyed' needs a key: set ${MATRIX_ID_KEY_ENV} (or idKey in the bridge config) to at least ${MIN_ID_KEY_BYTES} bytes.`,
    );
  }
  if (key.byteLength < MIN_ID_KEY_BYTES) {
    throw new Error(
      `Matrix idDerivation 'keyed' key is too short: ${MATRIX_ID_KEY_ENV} (or idKey) must be at least ${MIN_ID_KEY_BYTES} bytes.`,
    );
  }
  if (new Set(key).size < MIN_DISTINCT_KEY_BYTES) {
    throw new Error(
      `Matrix idDerivation 'keyed' key is too weak: ${MATRIX_ID_KEY_ENV} (or idKey) has fewer than ${MIN_DISTINCT_KEY_BYTES} distinct byte values. Generate one with \`openssl rand -base64 48\`.`,
    );
  }
  return { mode, key };
}

/**
 * Validate the id derivation settings, throwing a clear error when `keyed`
 * mode has no valid key (missing, short, weak, or with surrounding whitespace).
 * Call it at startup; `createMatrixSessionHandler` calls it at construction on
 * the derivation settings it is given, including when `ensureSession` is
 * injected.
 */
export function assertMatrixIdDerivation(config: MatrixIdDerivationConfig): void {
  resolveDerivation(config);
}

/** The subject's Matrix localpart under the configured derivation. */
export async function matrixLocalpartFor(
  webId: string,
  config: MatrixIdDerivationConfig,
): Promise<string> {
  const derivation = resolveDerivation(config);
  return derivation.mode === 'keyed'
    ? keyedLocalpartForWebId(webId, derivation.key)
    : localpartForWebId(webId);
}

/** The subject's MXID under the configured derivation. */
export async function matrixMxidFor(
  webId: string,
  config: MatrixIdDerivationConfig & { serverName: string },
): Promise<string> {
  if (!isValidServerName(config?.serverName)) {
    throw new Error('serverName must be a non-empty Matrix server name');
  }
  return `@${await matrixLocalpartFor(webId, config)}:${config.serverName}`;
}

/**
 * The person's relay identity localpart (`p_r_<26 base32>`) under the
 * configured derivation: the same mode and key as their main id, with the
 * digest domain-separated so the two can never coincide.
 */
export async function relayLocalpartFor(
  webId: string,
  config: MatrixIdDerivationConfig,
): Promise<string> {
  const derivation = resolveDerivation(config);
  return derivation.mode === 'keyed'
    ? keyedRelayLocalpartForWebId(webId, derivation.key)
    : relayLocalpartForWebId(webId);
}

/**
 * The person's relay identity MXID, `@p_r_<26 base32>:<server>`: the second
 * Matrix account the server sends as in moderated rooms. Never signed in.
 */
export async function relayMxidFor(
  webId: string,
  config: MatrixIdDerivationConfig & { serverName: string },
): Promise<string> {
  if (!isValidServerName(config?.serverName)) {
    throw new Error('serverName must be a non-empty Matrix server name');
  }
  const mxid = `@${await relayLocalpartFor(webId, config)}:${config.serverName}`;
  if (!isRelayIdentityMxid(mxid, config.serverName)) {
    throw new Error('relay identity derivation produced an unexpected id');
  }
  return mxid;
}
