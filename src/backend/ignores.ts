/**
 * Ignores — SERVER-ONLY. Adds people to a person's `m.ignored_user_list`
 * (Matrix's standard per-user ignore), acting as that person's puppet through
 * the appservice, so the homeserver stops sending them those people's events.
 * Whose lists name whom is host policy.
 */
import { canonicalWebId } from '../mxid.js';
import { bridgeTarget, hs, MatrixBridgeError } from './bridge.js';
import type { MatrixBridgeConfig } from './identity.js';
import { matrixMxidFor } from './mxid.js';

const IGNORED_USER_LIST = 'm.ignored_user_list';
export const DEFAULT_MANAGED_IGNORES_ACCOUNT_DATA = 'cm.linked.managed_ignores';
/** Merges onto a concurrent write before giving up. */
const MAX_MERGE_ATTEMPTS = 3;

/** What happened to one person's ignore list. */
export interface MatrixIgnoreResult {
  mxid: string;
  /**
   * `updated`: the list changed. `unchanged`: it already matched.
   * `no-account`: the person has no Matrix account yet, so nothing was written;
   * the bridge's `ignoredWebIdsFor` (or `reconcileMatrixIgnores`) applies it
   * at provisioning.
   */
  status: 'updated' | 'unchanged' | 'no-account';
}

/** Why an ignore-list change failed. `invalid`: an entry is not a WebID. */
export type MatrixIgnoreErrorKind = 'invalid' | 'not-configured' | 'refused' | 'unreachable';

/** An ignore-list change that did not happen. Never swallowed: the host decides whether to retry. */
export class MatrixIgnoreError extends MatrixBridgeError<MatrixIgnoreErrorKind> {
  constructor(
    kind: MatrixIgnoreErrorKind,
    message: string,
    details: { status?: number; errcode?: string; cause?: unknown } = {},
  ) {
    super(kind, message, details);
    this.name = 'MatrixIgnoreError';
  }
}

interface Target {
  asToken: string;
  mxid: string;
  recordType: string;
}

/** The package's claims, from its record event. */
interface Claims {
  users: Set<string>;
  pending: Set<string>;
  removing: Set<string>;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  Boolean(value) && typeof value === 'object' && !Array.isArray(value);
const has = (list: Record<string, unknown>, mxid: string) =>
  Object.prototype.hasOwnProperty.call(list, mxid);
const sameSet = (a: ReadonlySet<string>, b: ReadonlySet<string>) =>
  a.size === b.size && [...a].every((value) => b.has(value));
const sameKeys = (a: Record<string, unknown>, b: Record<string, unknown>) =>
  sameSet(new Set(Object.keys(a)), new Set(Object.keys(b)));
const sameClaims = (a: Claims, b: Claims) =>
  sameSet(a.users, b.users) && sameSet(a.pending, b.pending) && sameSet(a.removing, b.removing);

function refused(what: string, result?: { status: number; json: any }): MatrixIgnoreError {
  const errcode = typeof result?.json?.errcode === 'string' ? result.json.errcode : undefined;
  return new MatrixIgnoreError(
    'refused',
    `Matrix ignore failed (${what})${result ? `: ${errcode ?? result.status} ${result.json?.error ?? ''}` : ''}`.trim(),
    { status: result?.status, errcode },
  );
}

async function call(method: 'GET' | 'PUT', path: string, target: Target, asUser = true, body?: unknown) {
  try {
    const query = asUser ? `?user_id=${encodeURIComponent(target.mxid)}` : '';
    return await hs(path, body, target.asToken, query, method);
  } catch (cause) {
    throw new MatrixIgnoreError('unreachable', 'Matrix ignore failed: homeserver unreachable', { cause });
  }
}

/** Only `404 M_NOT_FOUND` from the profile endpoint means "no account yet"; any other failure is an error. */
async function accountExists(target: Target): Promise<boolean> {
  const result = await call('GET', `/profile/${encodeURIComponent(target.mxid)}`, target, false);
  if (result.ok) return true;
  if (result.status === 404 && result.json?.errcode === 'M_NOT_FOUND') return false;
  throw refused('account lookup', result);
}

const accountDataPath = (target: Target, type: string) =>
  `/user/${encodeURIComponent(target.mxid)}/account_data/${encodeURIComponent(type)}`;

/** One account-data event, read as the person: absent is `{}`; anything unparseable refuses. */
async function readAccountData(target: Target, type: string): Promise<Record<string, unknown>> {
  const result = await call('GET', accountDataPath(target, type), target);
  if (result.ok) {
    if (!isRecord(result.json)) throw refused(`unparseable ${type}`, result);
    return result.json;
  }
  if (result.status === 404 && result.json?.errcode === 'M_NOT_FOUND') return {};
  throw refused(`read ${type}`, result);
}

async function writeAccountData(target: Target, type: string, content: Record<string, unknown>): Promise<void> {
  const result = await call('PUT', accountDataPath(target, type), target, true, content);
  if (!result.ok) throw refused(`write ${type}`, result);
}

async function readList(target: Target) {
  const content = await readAccountData(target, IGNORED_USER_LIST);
  const ignored = content.ignored_users ?? {};
  if (!isRecord(ignored)) throw refused(`unparseable ${IGNORED_USER_LIST}`);
  return { content, ignored: { ...ignored } };
}

async function readClaims(target: Target): Promise<{ claims: Claims; rest: Record<string, unknown> }> {
  const { users, pending, removing, ...rest } = await readAccountData(target, target.recordType);
  const set = (value: unknown): Set<string> => {
    if (value === undefined) return new Set();
    if (!Array.isArray(value) || !value.every((entry) => typeof entry === 'string')) {
      throw refused(`unparseable ${target.recordType}`);
    }
    return new Set(value);
  };
  return { claims: { users: set(users), pending: set(pending), removing: set(removing) }, rest };
}

const writeClaims = (target: Target, claims: Claims, rest: Record<string, unknown>) =>
  writeAccountData(target, target.recordType, {
    ...rest,
    users: [...claims.users].sort(),
    pending: [...claims.pending].sort(),
    removing: [...claims.removing].sort(),
  });

/**
 * Ownership protocol. The record event names the entries the package owns
 * (`users`) and those it is adding (`pending`) or removing (`removing`). It is
 * written before the list, and an entry becomes owned only after the list
 * write succeeded and was read back. A `pending` or `removing` entry left by a
 * call that failed midway is never trusted: if the entry is in the list it is
 * the person's own and stays, otherwise it is forgotten. An owned entry the
 * person removed is no longer owned. So no failure, retry or order of calls
 * removes an ignore the person set; when ownership is unclear, the ignore
 * stays. The list is re-read just before the write and verified after it; if
 * another write landed in between, the package's additions are merged onto it
 * and its removals are not repeated (an entry that came back is the person's).
 */
async function applyChange(
  target: Target,
  decide: (owned: ReadonlySet<string>) => { add: ReadonlySet<string>; remove: ReadonlySet<string> },
): Promise<MatrixIgnoreResult> {
  const before = await readList(target);
  const { claims, rest } = await readClaims(target);
  const owned = new Set([...claims.users].filter((mxid) => has(before.ignored, mxid)));
  const decision = decide(owned);
  const add = new Set([...decision.add].filter((mxid) => mxid !== target.mxid && !has(before.ignored, mxid)));
  const remove = new Set([...decision.remove].filter((mxid) => owned.has(mxid)));
  const kept = new Set([...owned].filter((mxid) => !remove.has(mxid)));

  const announced: Claims = { users: kept, pending: add, removing: remove };
  if (!sameClaims(announced, claims)) await writeClaims(target, announced, rest);

  let final = before.ignored;
  let listChanged = false;
  const added = new Set<string>();
  if (add.size || remove.size) {
    // Re-read just before writing, so a client write can be lost only in one round trip.
    let current = await readList(target);
    for (const mxid of add) if (!has(current.ignored, mxid)) added.add(mxid); // there already: the person's own
    let removing: ReadonlySet<string> = remove;
    for (let attempt = 1; ; attempt++) {
      const next = { ...current.ignored };
      for (const mxid of added) next[mxid] = {};
      for (const mxid of removing) delete next[mxid];
      if (sameKeys(next, current.ignored)) {
        final = current.ignored;
        break;
      }
      await writeAccountData(target, IGNORED_USER_LIST, { ...current.content, ignored_users: next });
      listChanged = true;
      const check = await readList(target);
      if (sameKeys(check.ignored, next)) {
        final = check.ignored;
        break;
      }
      if (attempt >= MAX_MERGE_ATTEMPTS) throw refused('the ignore list kept changing');
      current = check;
      removing = new Set();
    }
  }

  const confirmed: Claims = {
    users: new Set([...kept, ...added].filter((mxid) => has(final, mxid))),
    pending: new Set(),
    removing: new Set(),
  };
  if (!sameClaims(confirmed, announced)) await writeClaims(target, confirmed, rest);
  return { mxid: target.mxid, status: listChanged ? 'updated' : 'unchanged' };
}

// One change at a time per person, in call order: a call joins its person's
// queue before its first await. This process only; other processes are not
// coordinated.
const queues = new Map<string, Promise<unknown>>();

function serialized<T>(key: string, task: () => Promise<T>): Promise<T> {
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

const queueKey = (canonical: string, config: MatrixBridgeConfig) =>
  `${config.serverName}\n${config.idDerivation ?? 'public'}\n${canonical}`;

/** The person whose list changes: a bad value is a caller error. */
function personWebId(webId: unknown, name: string): string {
  if (typeof webId !== 'string' || !webId.trim()) throw new TypeError(`${name} requires a WebID`);
  return canonicalWebId(webId);
}

/** Someone to ignore: a bad value is `MatrixIgnoreError` `invalid`. */
function otherWebId(webId: unknown): string {
  try {
    if (typeof webId !== 'string' || !webId.trim()) throw new TypeError('not a WebID');
    return canonicalWebId(webId);
  } catch (cause) {
    throw new MatrixIgnoreError('invalid', 'Matrix ignore failed: an entry is not a WebID', { cause });
  }
}

async function targetFor(webId: string, config: MatrixBridgeConfig): Promise<Target> {
  const { asToken, mxid } = await bridgeTarget(webId, config, (message) => new MatrixIgnoreError('not-configured', message));
  return { asToken, mxid, recordType: config.managedIgnoresAccountDataType ?? DEFAULT_MANAGED_IGNORES_ACCOUNT_DATA };
}

/**
 * Privileged server primitive: `from` stops (`on: true`) or resumes (`on: false`) seeing `to`'s events.
 * Writes only `from`'s account data, removes only an entry this package added, and is idempotent.
 * `no-account` when `from` has no Matrix account yet. Throws `MatrixIgnoreError`.
 */
export function setMatrixIgnore(
  fromWebId: string,
  toWebId: string,
  on: boolean,
  config: MatrixBridgeConfig,
): Promise<MatrixIgnoreResult> {
  try {
    if (typeof on !== 'boolean') throw new TypeError('setMatrixIgnore requires on: boolean');
    const from = personWebId(fromWebId, 'setMatrixIgnore');
    const to = otherWebId(toWebId);
    if (from === to) throw new TypeError('setMatrixIgnore requires two different people');
    return serialized(queueKey(from, config), async () => {
      const target = await targetFor(from, config);
      if (!(await accountExists(target))) return { mxid: target.mxid, status: 'no-account' };
      const only = new Set([await matrixMxidFor(to, config)]);
      const none = new Set<string>();
      return applyChange(target, () => (on ? { add: only, remove: none } : { add: none, remove: only }));
    });
  } catch (error) {
    return Promise.reject(error);
  }
}

function reconcile(
  webId: string,
  ignoredWebIds: Iterable<string>,
  config: MatrixBridgeConfig,
  probeAccount: boolean,
): Promise<MatrixIgnoreResult> {
  try {
    const person = personWebId(webId, 'reconcileMatrixIgnores');
    if (!ignoredWebIds || typeof (ignoredWebIds as Iterable<string>)[Symbol.iterator] !== 'function') {
      throw new MatrixIgnoreError('invalid', 'Matrix ignore failed: the ignore list is not iterable');
    }
    const others = new Set<string>();
    for (const other of ignoredWebIds) {
      const canonical = otherWebId(other);
      if (canonical !== person) others.add(canonical);
    }
    return serialized(queueKey(person, config), async () => {
      const target = await targetFor(person, config);
      if (probeAccount && !(await accountExists(target))) return { mxid: target.mxid, status: 'no-account' };
      const wanted = new Set(await Promise.all([...others].map((other) => matrixMxidFor(other, config))));
      return applyChange(target, (owned) => ({
        add: wanted,
        remove: new Set([...owned].filter((mxid) => !wanted.has(mxid))),
      }));
    });
  } catch (error) {
    return Promise.reject(error);
  }
}

/**
 * Privileged server primitive. Make the entries this package owns in the
 * person's ignore list exactly `ignoredWebIds`: add the missing ones, remove
 * owned entries no longer listed, and leave the person's own ignores alone.
 * Call it for each affected person when the host's blocks change, and at
 * provisioning (or set the bridge's `ignoredWebIdsFor`). The host decides
 * whose lists name whom.
 *
 * `no-account` when the person has no Matrix account yet. Throws
 * `MatrixIgnoreError` (`invalid` for an entry that is not a WebID).
 */
export function reconcileMatrixIgnores(
  webId: string,
  ignoredWebIds: Iterable<string>,
  config: MatrixBridgeConfig,
): Promise<MatrixIgnoreResult> {
  return reconcile(webId, ignoredWebIds, config, true);
}

/** @internal The mint path: the account was just registered or logged in, so there is no existence probe. */
export function reconcileMatrixIgnoresForMint(
  webId: string,
  ignoredWebIds: Iterable<string>,
  config: MatrixBridgeConfig,
): Promise<MatrixIgnoreResult> {
  return reconcile(webId, ignoredWebIds, config, false);
}
