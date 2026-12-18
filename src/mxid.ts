/**
 * WebID ↔ MXID derivation. The Matrix localpart is a STABLE, OPAQUE, NON-PII
 * derivation of the subject's canonical WebID — never a name or an email. The
 * graph mirrors the mapping (`MatrixIdentityShape`) for reverse resolution,
 * which a one-way derivation cannot give you.
 *
 * Shape: `@p_<26 chars base32(digest)>:<server name>` — 130 bits of the digest,
 * collision-safe at any plausible population, and matching the appservice's
 * exclusive namespace `@p_.*`. Both modes share prefix, alphabet and length, so
 * `isSubjectMxid` and the namespace hold for either.
 *
 * Two modes (`idDerivation` on the backend `MatrixBridgeConfig`):
 *
 * - `public` (default): digest = SHA-256(canonical WebID). Anyone who knows a
 *   WebID can compute its MXID, so any component (app, appservice, browser,
 *   tests) derives the same MXID with no lookup. Use it where people's chat
 *   ids may be derivable from their WebIDs.
 * - `keyed`: digest = HMAC-SHA256(server-held key, canonical WebID). Knowing a
 *   WebID no longer reveals the Matrix account. Only the server holds the key,
 *   so only the server derives ids; clients take their own MXID from the
 *   session route and resolve anyone else's through the server or the mapping
 *   the app chooses to publish. Findability becomes the person's choice.
 *   Use it where the WebID → MXID link must not be computable.
 *
 * Changing the key changes every keyed id. Rotation is not supported: a
 * deployment that changes the key must reseed or migrate its Matrix accounts.
 *
 * WebCrypto keeps this file isomorphic (browser + Node 18+). The keyed function
 * takes the key as an argument and never reads it from anywhere itself; the
 * backend (`@linked.cm/matrix/backend`) is what reads and validates the key.
 */

const LOCALPART_PREFIX = 'p_';
const LOCALPART_HASH_CHARS = 26;
// RFC 4648 base32, lowercased — MXID localparts must be lowercase.
const BASE32 = 'abcdefghijklmnopqrstuvwxyz234567';

function base32(bytes: Uint8Array, chars: number): string {
  let bits = 0;
  let value = 0;
  let out = '';
  for (const byte of bytes) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5 && out.length < chars) {
      out += BASE32[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
    if (out.length >= chars) break;
  }
  return out;
}

/**
 * Canonicalize before hashing so trailing-slash drift can't fork identities.
 * @internal Exported for the backend; not part of the package entry.
 */
export function canonicalWebId(webId: string): string {
  const trimmed = webId.trim();
  if (!/^https?:\/\//.test(trimmed)) {
    throw new Error('webId must be an absolute IRI');
  }
  return trimmed.replace(/\/+$/, '');
}

function localpartOf(digest: ArrayBuffer): string {
  return `${LOCALPART_PREFIX}${base32(new Uint8Array(digest), LOCALPART_HASH_CHARS)}`;
}

/**
 * Relay identities: a person's second Matrix account, used only by the
 * server to send in moderated rooms on their behalf (see the backend's
 * `sendAsRelayIdentity`). Shape `@p_r_<26 base32>:<server>`: inside the
 * appservice's exclusive `@p_.*` namespace, and never a main id, whose
 * localpart is `p_` followed by base32 only (base32 has no `_`).
 *
 * The digest is domain-separated: the derivation hashes `relay:` + the
 * canonical WebID, and a canonical WebID always starts with `http`, so no
 * main-id input can equal a relay input, in either mode.
 */
const RELAY_LOCALPART_PREFIX = 'p_r_';
const RELAY_DOMAIN = 'relay:';

function relayLocalpartOf(digest: ArrayBuffer): string {
  return `${RELAY_LOCALPART_PREFIX}${base32(new Uint8Array(digest), LOCALPART_HASH_CHARS)}`;
}

const relayInput = (webId: string) => new TextEncoder().encode(`${RELAY_DOMAIN}${canonicalWebId(webId)}`);

/**
 * `public` mode localpart: SHA-256 of the canonical WebID. Computable by anyone.
 *
 * @remarks Public mode only. Do not use it in a `keyed` deployment: it yields
 * ids that do not exist there and recreates the computable link keyed mode
 * removes. Use the backend's `matrixLocalpartFor(webId, config)` instead.
 */
export async function localpartForWebId(webId: string): Promise<string> {
  const data = new TextEncoder().encode(canonicalWebId(webId));
  return localpartOf(await globalThis.crypto.subtle.digest('SHA-256', data));
}

/**
 * `public` mode MXID.
 *
 * @remarks Public mode only. Do not use it in a `keyed` deployment; use the
 * backend's `matrixMxidFor(webId, config)` instead.
 */
export async function mxidForWebId(webId: string, serverName: string): Promise<string> {
  return `@${await localpartForWebId(webId)}:${serverName}`;
}

/** Minimum `keyed` mode key length, in bytes. */
export const MIN_ID_KEY_BYTES = 32;

/**
 * `keyed` mode localpart: HMAC-SHA256(key, canonical WebID). Server-side only —
 * the key must never reach a browser. Hosts normally call the backend's
 * `matrixLocalpartFor(webId, config)`, which reads and validates the key.
 */
export async function keyedLocalpartForWebId(
  webId: string,
  key: Uint8Array,
): Promise<string> {
  if (!(key instanceof Uint8Array) || key.byteLength < MIN_ID_KEY_BYTES) {
    throw new Error(
      `keyed Matrix id derivation needs a key of at least ${MIN_ID_KEY_BYTES} bytes`,
    );
  }
  const data = new TextEncoder().encode(canonicalWebId(webId));
  const cryptoKey = await globalThis.crypto.subtle.importKey(
    'raw',
    new Uint8Array(key), // a copy backed by a plain ArrayBuffer
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  );
  return localpartOf(await globalThis.crypto.subtle.sign('HMAC', cryptoKey, data));
}

/**
 * `public` mode relay identity localpart. Server-side callers use the backend's
 * `relayMxidFor(webId, config)`, which applies the configured mode.
 * @internal Not part of the package entry.
 */
export async function relayLocalpartForWebId(webId: string): Promise<string> {
  return relayLocalpartOf(await globalThis.crypto.subtle.digest('SHA-256', relayInput(webId)));
}

async function hmac(key: Uint8Array, data: Uint8Array): Promise<ArrayBuffer> {
  if (!(key instanceof Uint8Array) || key.byteLength < MIN_ID_KEY_BYTES) {
    throw new Error(
      `keyed Matrix id derivation needs a key of at least ${MIN_ID_KEY_BYTES} bytes`,
    );
  }
  const cryptoKey = await globalThis.crypto.subtle.importKey(
    'raw',
    new Uint8Array(key), // a copy backed by a plain ArrayBuffer
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  );
  return globalThis.crypto.subtle.sign('HMAC', cryptoKey, new Uint8Array(data));
}

/**
 * `keyed` mode relay identity localpart: HMAC-SHA256(key, `relay:` + canonical
 * WebID). Server-side only.
 * @internal Not part of the package entry.
 */
export async function keyedRelayLocalpartForWebId(
  webId: string,
  key: Uint8Array,
): Promise<string> {
  return relayLocalpartOf(await hmac(key, relayInput(webId)));
}

const serverPattern = (serverName: string) => serverName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * True for a relay identity MXID on `serverName`: `@p_r_<26 base32>:<serverName>`.
 * Only the appservice can create or act as such an account (exclusive
 * namespace, never signed in), so a client may trust the author stamp on an
 * event it sent, exactly as on an event the relay bot sent.
 */
export function isRelayIdentityMxid(mxid: unknown, serverName: string): boolean {
  if (typeof mxid !== 'string' || typeof serverName !== 'string' || !serverName) return false;
  return new RegExp(
    `^@${RELAY_LOCALPART_PREFIX}[a-z2-7]{${LOCALPART_HASH_CHARS}}:${serverPattern(serverName)}$`,
  ).test(mxid);
}

/** True for a relay identity localpart (`p_r_<26 base32>`), on any server. */
export function isRelayIdentityLocalpart(localpart: unknown): boolean {
  return (
    typeof localpart === 'string' &&
    new RegExp(`^${RELAY_LOCALPART_PREFIX}[a-z2-7]{${LOCALPART_HASH_CHARS}}$`).test(localpart)
  );
}

/** True for MXIDs inside the appservice's exclusive subject namespace. */
export function isSubjectMxid(mxid: string, serverName: string): boolean {
  return new RegExp(
    `^@${LOCALPART_PREFIX}[a-z2-7]{${LOCALPART_HASH_CHARS}}:${serverName.replace(/\./g, '\\.')}$`,
  ).test(mxid);
}
