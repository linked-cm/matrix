/**
 * Ignores — SERVER-ONLY. Adds people to a person's `m.ignored_user_list`
 * (Matrix's standard per-user ignore), acting as that person's puppet through
 * the appservice, so the homeserver stops sending them those people's events.
 * Which lists name whom is host policy.
 *
 * The person's own ignores are kept. Entries this package writes are recorded
 * in a second account-data event (`managedIgnoresAccountDataType`), so lifting
 * an ignore removes only those entries. The record is a separate event
 * because clients rewrite `m.ignored_user_list` whole (matrix-js-sdk's
 * `setIgnoredUsers` drops any extra key), which would lose a marker kept inside it.
 */
import { matrixAsToken, type MatrixBridgeConfig } from './identity.js';
import { matrixLocalpartFor } from './mxid.js';

const IGNORED_USER_LIST = 'm.ignored_user_list';
const DEFAULT_REGISTRATION_PATH = 'infra/matrix/appservice.yaml';
export const DEFAULT_MANAGED_IGNORES_ACCOUNT_DATA = 'cm.linked.managed_ignores';

const HS_URL = () => process.env.MATRIX_HS_URL || 'http://127.0.0.1:4148';

/** What happened to one person's ignore list. */
export interface MatrixIgnoreResult {
  mxid: string;
  /**
   * `updated`: the list changed. `unchanged`: it already matched.
   * `no-account`: the person has no Matrix account yet, so nothing was written;
   * `reconcileMatrixIgnores` (or `ignoredWebIdsFor`) applies it at provisioning.
   */
  status: 'updated' | 'unchanged' | 'no-account';
}

/** Why an ignore-list change failed. */
export type MatrixIgnoreErrorKind = 'not-configured' | 'refused' | 'unreachable';

/** An ignore-list change that did not happen. Never swallowed: the host decides whether to retry. */
export class MatrixIgnoreError extends Error {
  readonly kind: MatrixIgnoreErrorKind;
  /** HTTP status from the homeserver, when it answered. */
  readonly status?: number;
  /** Matrix `errcode` from the homeserver, when it sent one. */
  readonly errcode?: string;

  constructor(
    kind: MatrixIgnoreErrorKind,
    message: string,
    details: { status?: number; errcode?: string; cause?: unknown } = {},
  ) {
    super(message, details.cause === undefined ? undefined : { cause: details.cause });
    this.name = 'MatrixIgnoreError';
    this.kind = kind;
    this.status = details.status;
    this.errcode = details.errcode;
  }
}

interface Target {
  asToken: string;
  mxid: string;
  recordType: string;
}

function asTokenFor(config: MatrixBridgeConfig): string {
  const registrationPath = config.registrationPath ?? DEFAULT_REGISTRATION_PATH;
  const asToken = matrixAsToken(registrationPath);
  if (!asToken) {
    throw new MatrixIgnoreError(
      'not-configured',
      `Matrix bridge is not configured (no as_token in env or ${registrationPath}) — run the bootstrap script.`,
    );
  }
  return asToken;
}

function requireWebId(webId: unknown, name: string): string {
  if (typeof webId !== 'string' || !webId.trim()) {
    throw new TypeError(`${name} requires a WebID`);
  }
  return webId;
}

async function mxidOf(webId: string, config: MatrixBridgeConfig): Promise<string> {
  return `@${await matrixLocalpartFor(webId, config)}:${config.serverName}`;
}

async function call(
  method: 'GET' | 'PUT',
  path: string,
  asToken: string,
  query = '',
  body?: unknown,
): Promise<{ ok: boolean; status: number; json: any }> {
  let res: Response;
  try {
    res = await fetch(`${HS_URL()}/_matrix/client/v3${path}${query}`, {
      method,
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${asToken}` },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  } catch (cause) {
    throw new MatrixIgnoreError('unreachable', 'Matrix ignore failed: homeserver unreachable', { cause });
  }
  const json: any = await res.json().catch(() => ({}));
  return { ok: res.ok, status: res.status, json };
}

function refused(what: string, result: { status: number; json: any }): MatrixIgnoreError {
  const errcode = typeof result.json?.errcode === 'string' ? result.json.errcode : undefined;
  return new MatrixIgnoreError(
    'refused',
    `Matrix ignore failed (${what}): ${errcode ?? result.status} ${result.json?.error ?? ''}`.trim(),
    { status: result.status, errcode },
  );
}

/** Whether the homeserver knows the account. A missing profile (404) means no account yet. */
async function accountExists(target: Target): Promise<boolean> {
  const result = await call('GET', `/profile/${encodeURIComponent(target.mxid)}`, target.asToken);
  return result.status !== 404;
}

/** Read one account-data event as the person; absent is `{}`. */
async function readAccountData(target: Target, type: string): Promise<Record<string, unknown>> {
  const result = await call(
    'GET',
    `/user/${encodeURIComponent(target.mxid)}/account_data/${encodeURIComponent(type)}`,
    target.asToken,
    `?user_id=${encodeURIComponent(target.mxid)}`,
  );
  if (result.ok) {
    return result.json && typeof result.json === 'object' && !Array.isArray(result.json) ? result.json : {};
  }
  if (result.status === 404 || result.json?.errcode === 'M_NOT_FOUND') return {};
  throw refused(`read ${type}`, result);
}

async function writeAccountData(target: Target, type: string, content: Record<string, unknown>): Promise<void> {
  const result = await call(
    'PUT',
    `/user/${encodeURIComponent(target.mxid)}/account_data/${encodeURIComponent(type)}`,
    target.asToken,
    `?user_id=${encodeURIComponent(target.mxid)}`,
    content,
  );
  if (!result.ok) throw refused(`write ${type}`, result);
}

const sameSet = (a: ReadonlySet<string>, b: ReadonlySet<string>) =>
  a.size === b.size && [...a].every((value) => b.has(value));

type Change =
  | { kind: 'add'; mxids: ReadonlySet<string> }
  | { kind: 'remove'; mxids: ReadonlySet<string> }
  | { kind: 'exact'; mxids: ReadonlySet<string> };

/**
 * Read the person's list and the package's record, apply `change`, and write
 * back only what differs.
 *
 * Write order keeps a failure halfway safe. The record grows before the list
 * gains an entry, so an entry the package adds is never mistaken for the
 * person's own. The list loses an entry before the record does, so a removal
 * cut short leaves only a stale record line, which the next change clears.
 */
async function applyChange(target: Target, change: Change): Promise<MatrixIgnoreResult> {
  if (!(await accountExists(target))) return { mxid: target.mxid, status: 'no-account' };

  const content = await readAccountData(target, IGNORED_USER_LIST);
  const rawIgnored = content.ignored_users;
  const ignored: Record<string, unknown> =
    rawIgnored && typeof rawIgnored === 'object' && !Array.isArray(rawIgnored)
      ? { ...(rawIgnored as Record<string, unknown>) }
      : {};
  const recordContent = await readAccountData(target, target.recordType);
  const managed = new Set(
    Array.isArray(recordContent.users)
      ? recordContent.users.filter((user): user is string => typeof user === 'string')
      : [],
  );

  const wanted = new Set([...change.mxids].filter((mxid) => mxid !== target.mxid));
  const toAdd = change.kind === 'remove' ? new Set<string>() : wanted;
  const toRemove =
    change.kind === 'add'
      ? new Set<string>()
      : change.kind === 'remove'
        ? new Set([...wanted].filter((mxid) => managed.has(mxid)))
        : new Set([...managed].filter((mxid) => !wanted.has(mxid)));

  let listChanged = false;
  const grown = new Set(managed);
  for (const mxid of toAdd) {
    if (Object.prototype.hasOwnProperty.call(ignored, mxid)) continue; // already ignored: the person's own or ours
    ignored[mxid] = {};
    grown.add(mxid);
    listChanged = true;
  }
  for (const mxid of toRemove) {
    if (!Object.prototype.hasOwnProperty.call(ignored, mxid)) continue;
    delete ignored[mxid];
    listChanged = true;
  }
  const final = new Set([...grown].filter((mxid) => !toRemove.has(mxid)));

  const recordWith = (users: ReadonlySet<string>) => ({ ...recordContent, users: [...users].sort() });
  if (!sameSet(grown, managed)) await writeAccountData(target, target.recordType, recordWith(grown));
  if (listChanged) await writeAccountData(target, IGNORED_USER_LIST, { ...content, ignored_users: ignored });
  if (!sameSet(final, grown)) await writeAccountData(target, target.recordType, recordWith(final));

  return {
    mxid: target.mxid,
    status: listChanged || !sameSet(final, managed) ? 'updated' : 'unchanged',
  };
}

// One change at a time per MXID in this process: each read-modify-write sees
// the previous one's result, so concurrent changes for one person never lose
// an entry.
const queues = new Map<string, Promise<unknown>>();

function serialized<T>(mxid: string, task: () => Promise<T>): Promise<T> {
  const previous = queues.get(mxid) ?? Promise.resolve();
  const run = previous.then(task, task);
  const tail = run.then(
    () => undefined,
    () => undefined,
  );
  queues.set(mxid, tail);
  void tail.then(() => {
    if (queues.get(mxid) === tail) queues.delete(mxid);
  });
  return run;
}

async function targetFor(webId: string, config: MatrixBridgeConfig, asToken: string): Promise<Target> {
  return {
    asToken,
    mxid: await mxidOf(webId, config),
    recordType: config.managedIgnoresAccountDataType ?? DEFAULT_MANAGED_IGNORES_ACCOUNT_DATA,
  };
}

/** Resolve and validate one directed pair. */
async function directedPair(from: string, to: string, name: string, config: MatrixBridgeConfig) {
  requireWebId(from, name);
  requireWebId(to, name);
  const asToken = asTokenFor(config);
  const [source, target] = await Promise.all([
    targetFor(from, config, asToken),
    targetFor(to, config, asToken),
  ]);
  if (source.mxid === target.mxid) throw new TypeError(`${name} requires two different people`);
  return { source, target };
}

const changeOne = (source: Target, otherMxid: string, on: boolean) =>
  serialized(source.mxid, () =>
    applyChange(source, { kind: on ? 'add' : 'remove', mxids: new Set([otherMxid]) }),
  );

/**
 * Privileged server primitive. With `on: true`, `fromWebId` ignores `toWebId`
 * in Matrix: the homeserver stops sending `from` the events `to` sends, in
 * every room they share, and drops `to`'s invites to `from`. Only `from`'s
 * account data is written; `to`'s is never read or changed. With `on: false`,
 * the entry is removed only if this package added it; an ignore `from` set
 * themselves stays.
 *
 * Which direction a host applies is host policy. `from`'s own client can read
 * `from`'s list, so whoever is ignoring can see whom they ignore.
 *
 * Takes WebIDs and resolves them with the bridge's configured derivation.
 * Idempotent. If `from` has no Matrix account yet the result is `no-account`;
 * apply it at provisioning with `reconcileMatrixIgnores` or the bridge's
 * `ignoredWebIdsFor`. Throws `MatrixIgnoreError`.
 */
export async function setMatrixIgnore(
  fromWebId: string,
  toWebId: string,
  on: boolean,
  config: MatrixBridgeConfig,
): Promise<MatrixIgnoreResult> {
  if (typeof on !== 'boolean') throw new TypeError('setMatrixIgnore requires on: boolean');
  const { source, target } = await directedPair(fromWebId, toWebId, 'setMatrixIgnore', config);
  return changeOne(source, target.mxid, on);
}

/**
 * Convenience over `setMatrixIgnore` in both directions: `a` ignores `b` and
 * `b` ignores `a`. Note that `b`'s own list then names `a`, and the reverse.
 *
 * Both sides are attempted even when one fails; the first failure is then
 * thrown as a `MatrixIgnoreError`.
 */
export async function setMatrixMutualIgnore(
  a: string,
  b: string,
  on: boolean,
  config: MatrixBridgeConfig,
): Promise<{ a: MatrixIgnoreResult; b: MatrixIgnoreResult }> {
  if (typeof on !== 'boolean') throw new TypeError('setMatrixMutualIgnore requires on: boolean');
  const { source: targetA, target: targetB } = await directedPair(a, b, 'setMatrixMutualIgnore', config);
  const [resultA, resultB] = await Promise.allSettled([
    changeOne(targetA, targetB.mxid, on),
    changeOne(targetB, targetA.mxid, on),
  ]);
  if (resultA.status === 'rejected') throw resultA.reason;
  if (resultB.status === 'rejected') throw resultB.reason;
  return { a: resultA.value, b: resultB.value };
}

/**
 * Privileged server primitive. Make the entries this package manages in the
 * person's ignore list exactly `ignoredWebIds`: add the missing ones, remove
 * the package's entries that are no longer listed, and leave the person's own
 * ignores alone. Call it when a Matrix account is provisioned, with the people
 * the host decides this person ignores.
 *
 * A person without an account is `no-account`. Throws `MatrixIgnoreError`.
 */
export async function reconcileMatrixIgnores(
  webId: string,
  ignoredWebIds: Iterable<string>,
  config: MatrixBridgeConfig,
): Promise<MatrixIgnoreResult> {
  requireWebId(webId, 'reconcileMatrixIgnores');
  if (!ignoredWebIds || typeof (ignoredWebIds as Iterable<string>)[Symbol.iterator] !== 'function') {
    throw new TypeError('reconcileMatrixIgnores requires an iterable of WebIDs');
  }
  const asToken = asTokenFor(config);
  const target = await targetFor(webId, config, asToken);
  const others = new Set<string>();
  for (const other of ignoredWebIds) {
    others.add(await mxidOf(requireWebId(other, 'reconcileMatrixIgnores'), config));
  }
  return serialized(target.mxid, () => applyChange(target, { kind: 'exact', mxids: others }));
}
