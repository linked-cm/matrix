/**
 * Ignores — SERVER-ONLY. Adds people to a person's `m.ignored_user_list`
 * (Matrix's standard per-user ignore), acting as that person's puppet through
 * the appservice, so the homeserver stops sending them those people's events.
 * Whose lists name whom is host policy.
 */
import { canonicalWebId, isRelayIdentityLocalpart, localpartOfMxid } from '../mxid.js';
import {
  accountDataPath,
  bridgeTarget,
  DEFAULT_HOMESERVER_TIMEOUT_MS,
  homeserverCaller,
  homeserverTimeout,
  HostTimeoutError,
  type HsResult,
  isRecord,
  MatrixBridgeError,
  missingRelayRecorder,
  RELAY_RECORDER_REQUIRED,
  serialized,
  withTimeout,
} from './bridge.js';
import type { MatrixBridgeConfig } from './identity.js';
import { matrixMxidFor, relayMxidFor } from './mxid.js';

const IGNORED_USER_LIST = 'm.ignored_user_list';
export const DEFAULT_MANAGED_IGNORES_ACCOUNT_DATA = 'cm.linked.managed_ignores';
/** Merges onto a concurrent write before giving up. */
const MAX_MERGE_ATTEMPTS = 3;

/** What happened to one person's ignore list. */
export interface MatrixIgnoreResult {
  mxid: string;
  /**
   * `updated`: the list or the package's record changed. `unchanged`: both
   * already matched.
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
  timeoutMs?: number;
}

const sameSet = (a: ReadonlySet<string>, b: ReadonlySet<string>) =>
  a.size === b.size && [...a].every((value) => b.has(value));
const sameKeys = (a: Record<string, unknown>, b: Record<string, unknown>) =>
  sameSet(new Set(Object.keys(a)), new Set(Object.keys(b)));

const homeserver = homeserverCaller<MatrixIgnoreErrorKind, string, MatrixIgnoreError>(
  'Matrix ignore failed',
  (kind, message, details) => new MatrixIgnoreError(kind, message, details),
);
const refused = (what: string, result?: HsResult) => homeserver.refused(what, result);

/** One call as the person (or as the appservice when `asUser` is false). */
const call = (what: string, method: 'GET' | 'PUT', path: string, target: Target, asUser = true, body?: unknown) =>
  homeserver.call(what, method, path, { token: target.asToken, timeoutMs: target.timeoutMs }, asUser ? target.mxid : undefined, body);

/** Only `404 M_NOT_FOUND` from the profile endpoint means "no account yet"; any other failure is an error. */
async function accountExists(target: Target): Promise<boolean> {
  const result = await call('account lookup', 'GET', `/profile/${encodeURIComponent(target.mxid)}`, target, false);
  if (result.ok) return true;
  if (result.status === 404 && result.json?.errcode === 'M_NOT_FOUND') return false;
  throw refused('account lookup', result);
}

const dataPath = (target: Target, type: string) => accountDataPath(target.mxid, type);

/** One account-data event, read as the person: absent is `{}`; anything unparseable refuses. */
async function readAccountData(target: Target, type: string): Promise<Record<string, unknown>> {
  const result = await call(`read ${type}`, 'GET', dataPath(target, type), target);
  if (result.ok) {
    if (!isRecord(result.json)) throw refused(`unparseable ${type}`, result);
    return result.json;
  }
  if (result.status === 404 && result.json?.errcode === 'M_NOT_FOUND') return {};
  throw refused(`read ${type}`, result);
}

async function writeAccountData(target: Target, type: string, content: Record<string, unknown>): Promise<void> {
  const result = await call(`write ${type}`, 'PUT', dataPath(target, type), target, true, content);
  if (!result.ok) throw refused(`write ${type}`, result);
}

async function readList(target: Target) {
  const content = await readAccountData(target, IGNORED_USER_LIST);
  const ignored = content.ignored_users === undefined ? {} : content.ignored_users;
  if (!isRecord(ignored)) throw refused(`unparseable ${IGNORED_USER_LIST}`);
  return { content, ignored: { ...ignored } };
}

/**
 * The package's record: `target`, the entries the host wants ignored;
 * `users`, the entries the package owns; and `own`, the entries it last saw
 * in the list without owning. A field that does not parse (the person's client
 * can edit this event) is `undefined`, and the record is rebuilt rather than
 * refusing every later call.
 */
async function readRecord(target: Target) {
  const { users, own, target: wanted, ...rest } = await readAccountData(target, target.recordType);
  const set = (value: unknown): Set<string> | undefined => {
    if (value === undefined) return new Set();
    if (!Array.isArray(value) || !value.every((entry) => typeof entry === 'string')) return undefined;
    return new Set(value);
  };
  const owned = set(users);
  // Without a readable `users`, a missing `own` or `target` means unknown, not empty.
  // Likewise, omitting `users` while `own` or `target` is present means the claims field
  // is missing and the record must be treated as corrupted.
  const missingUsers = users === undefined && (own !== undefined || wanted !== undefined);
  const record = {
    users: missingUsers ? undefined : owned,
    own: own === undefined && (missingUsers || !owned) ? undefined : set(own),
    target: wanted === undefined ? (missingUsers ? undefined : owned && new Set(owned)) : set(wanted),
    rest,
  };
  if (!record.users || !record.own || !record.target) {
    console.warn(`[matrix:ignores] rebuilding an unreadable ${target.recordType} for ${target.mxid}`);
  }
  return record;
}

interface RecordState {
  users: ReadonlySet<string>;
  own: ReadonlySet<string>;
  target: ReadonlySet<string>;
}

const writeRecord = (target: Target, state: RecordState, rest: Record<string, unknown>) =>
  writeAccountData(target, target.recordType, {
    ...rest,
    target: [...state.target].sort(),
    users: [...state.users].sort(),
    own: [...state.own].sort(),
  });

const sameRecord = (a: RecordState, b: Partial<RecordState>) =>
  !!b.users && !!b.own && !!b.target && sameSet(a.users, b.users) && sameSet(a.own, b.own) && sameSet(a.target, b.target);

/**
 * Ownership rule. The record keeps the host's target apart from the package's
 * claims: the list wanted is always derived from the target, the claims only
 * say which entries the package may remove. An entry already in the list when
 * the package first wants it is the person's own and is never claimed. An
 * entry the package adds is claimed before the list is written and stays
 * claimed until it is seen gone from the list while not targeted. A failure
 * never changes ownership, so every step can be repeated: each call writes the
 * record first, derives `list − (claims − target) ∪ (claims ∩ target)`,
 * re-reads the list just before writing, verifies after, and merges onto a
 * write that landed in between, additions and removals alike. If the record
 * does not parse, `own` (else the target) decides what the package owns, and
 * the claims (else the new target) stand in for the stored target.
 */
async function applyChange(
  target: Target,
  plan: (stored: ReadonlySet<string>) => ReadonlySet<string> | Promise<ReadonlySet<string>>,
): Promise<MatrixIgnoreResult> {
  const before = await readList(target);
  const listed = (mxid: string) => Object.hasOwn(before.ignored, mxid);
  const record = await readRecord(target);
  const owned =
    record.users ??
    (record.own
      ? new Set(Object.keys(before.ignored).filter((mxid) => !record.own!.has(mxid)))
      : undefined);
  // If `target` is unparseable, fall back to `owned` so existing blocks are never wiped.
  const stored = record.target ?? owned ?? new Set<string>();
  const wanted = new Set([...(await plan(stored))].filter((mxid) => mxid !== target.mxid));
  const effectiveOwned = owned ?? new Set([...wanted].filter(listed));

  // A claim neither listed nor wanted is a removal confirmed by observation.
  // New claims are wanted entries not in the list yet; one already there unclaimed is the person's.
  const claims = new Set([
    ...[...effectiveOwned].filter((mxid) => listed(mxid) || wanted.has(mxid)),
    ...[...wanted].filter((mxid) => !listed(mxid)),
  ]);
  const adds = [...claims].filter((mxid) => wanted.has(mxid));
  const removes = [...claims].filter((mxid) => !wanted.has(mxid));
  const announced: RecordState = {
    users: claims,
    own: new Set(Object.keys(before.ignored).filter((mxid) => !claims.has(mxid))),
    target: wanted,
  };
  let recordChanged = !sameRecord(announced, record);
  if (recordChanged) await writeRecord(target, announced, record.rest);

  let final = before.ignored;
  let listChanged = false;
  if (adds.length || removes.length) {
    // Re-read just before writing, so a client write can be lost only in one round trip.
    let current = await readList(target);
    for (let attempt = 1; ; attempt++) {
      const next = { ...current.ignored };
      for (const mxid of adds) if (!Object.hasOwn(next, mxid)) next[mxid] = {};
      for (const mxid of removes) delete next[mxid];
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
    }
  }

  // A removal is confirmed now that the list was read back without it.
  const users = new Set([...claims].filter((mxid) => wanted.has(mxid) || Object.hasOwn(final, mxid)));
  const settled: RecordState = {
    users,
    own: new Set(Object.keys(final).filter((mxid) => !users.has(mxid))),
    target: wanted,
  };
  if (!sameRecord(settled, announced)) {
    await writeRecord(target, settled, record.rest);
    recordChanged = recordChanged || !sameSet(users, record.users ?? new Set());
  }
  return { mxid: target.mxid, status: listChanged || recordChanged ? 'updated' : 'unchanged' };
}

// One change at a time per person, in call order: a call joins its person's
// queue before its first await. This process only: a host must make these
// calls from one process, or serialize them itself.
const queues = new Map<string, Promise<unknown>>();

const serializedFor = <T>(key: string, task: () => Promise<T>): Promise<T> => serialized(queues, key, task);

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

/** With `relayIdentities`, the host must be able to resolve relay identities back to people. */
function assertRelayRecording(config: MatrixBridgeConfig): void {
  if (missingRelayRecorder(config)) throw new MatrixIgnoreError('not-configured', `Matrix ignore failed: ${RELAY_RECORDER_REQUIRED}`);
}

function recordTypeOf(config: MatrixBridgeConfig): string {
  const raw = config.managedIgnoresAccountDataType;
  if (raw === undefined) return DEFAULT_MANAGED_IGNORES_ACCOUNT_DATA;
  if (typeof raw !== 'string' || !raw.trim() || raw.trim() !== raw) {
    throw new TypeError('managedIgnoresAccountDataType must be a non-empty string without surrounding whitespace');
  }
  if (raw === IGNORED_USER_LIST) {
    throw new TypeError(`managedIgnoresAccountDataType must not equal ${IGNORED_USER_LIST}`);
  }
  return raw;
}

async function targetFor(webId: string, config: MatrixBridgeConfig): Promise<Target> {
  const recordType = recordTypeOf(config);
  const { asToken, mxid } = await bridgeTarget(webId, config, (message) => new MatrixIgnoreError('not-configured', message));
  return {
    asToken,
    mxid,
    recordType,
    // Opt-in: as before unless the host sets a timeout or turns relay identities on.
    timeoutMs: config.homeserverTimeoutMs ?? (config.relayIdentities === true ? DEFAULT_HOMESERVER_TIMEOUT_MS : undefined),
  };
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
    recordTypeOf(config);
    assertRelayRecording(config);
    return serializedFor(queueKey(from, config), async () => {
      const target = await targetFor(from, config);
      if (!(await accountExists(target))) return { mxid: target.mxid, status: 'no-account' };
      const other = await matrixMxidFor(to, config);
      // A relay identity is named only with `relayIdentities`; an unblock
      // always lifts it, so turning the option off never strands one.
      const relay = !on || config.relayIdentities === true ? await relayMxidFor(to, config) : undefined;
      return applyChange(target, (stored) => {
        const wanted = new Set(stored);
        if (on) {
          wanted.add(other);
          if (relay) wanted.add(relay);
        } else {
          wanted.delete(other);
          if (relay) wanted.delete(relay);
        }
        return wanted;
      });
    });
  } catch (error) {
    return Promise.reject(error);
  }
}

function webIdsOf(ignoredWebIds: unknown, person: string): Set<string> {
  if (!ignoredWebIds || typeof (ignoredWebIds as Iterable<string>)[Symbol.iterator] !== 'function') {
    throw new MatrixIgnoreError('invalid', 'Matrix ignore failed: the ignore list is not iterable');
  }
  const others = new Set<string>();
  for (const other of ignoredWebIds as Iterable<unknown>) {
    const canonical = otherWebId(other);
    if (canonical !== person) others.add(canonical);
  }
  return others;
}

function reconcile(
  webId: string,
  source: Set<string> | (() => Iterable<string> | Promise<Iterable<string>>),
  config: MatrixBridgeConfig,
  probeAccount: boolean,
): Promise<MatrixIgnoreResult> {
  try {
    const person = personWebId(webId, 'reconcileMatrixIgnores');
    recordTypeOf(config);
    assertRelayRecording(config);
    return serializedFor(queueKey(person, config), async () => {
      // A deferred source is read inside the queue, ordered with other changes.
      const timeoutMs = config.homeserverTimeoutMs ?? (config.relayIdentities === true ? DEFAULT_HOMESERVER_TIMEOUT_MS : undefined);
      const readSource = async () => {
        if (typeof source !== 'function') return source;
        if (timeoutMs === undefined) return webIdsOf(await source(), person);
        const pending = source();
        let raw: Iterable<string>;
        try {
          raw = await withTimeout(pending, homeserverTimeout(timeoutMs), 'ignoredWebIdsFor timed out');
        } catch (cause) {
          if (cause instanceof HostTimeoutError) {
            throw new MatrixIgnoreError('unreachable', 'Matrix ignore failed: ignoredWebIdsFor timed out', { cause });
          }
          throw cause;
        }
        return webIdsOf(raw, person);
      };
      const others = await readSource();
      const target = await targetFor(person, config);
      if (probeAccount && !(await accountExists(target))) return { mxid: target.mxid, status: 'no-account' };
      const mainIds = await Promise.all([...others].map(async (other) => ({ other, main: await matrixMxidFor(other, config) })));
      // With the option off, a relay identity already named for someone still blocked stays named:
      // turning the option off never brings back what a block hid. Only derive relay ids when the
      // option is on or the stored target already holds a relay identity.
      return applyChange(target, async (stored) => {
        const checkRelays =
          config.relayIdentities === true ||
          [...stored].some((id) => isRelayIdentityLocalpart(localpartOfMxid(id)));
        const wanted = new Set<string>();
        for (const { other, main } of mainIds) {
          wanted.add(main);
          if (!checkRelays) continue;
          const relay = await relayMxidFor(other, config);
          if (config.relayIdentities === true || stored.has(relay)) wanted.add(relay);
        }
        return wanted;
      });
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
  try {
    return reconcile(webId, webIdsOf(ignoredWebIds, personWebId(webId, 'reconcileMatrixIgnores')), config, true);
  } catch (error) {
    return Promise.reject(error);
  }
}

/**
 * @internal The mint path. The account was just registered or logged in, so
 * there is no existence probe, and `source` is read inside the person's queue.
 */
export function reconcileMatrixIgnoresForMint(
  webId: string,
  source: () => Iterable<string> | Promise<Iterable<string>>,
  config: MatrixBridgeConfig,
): Promise<MatrixIgnoreResult> {
  return reconcile(webId, source, config, false);
}
