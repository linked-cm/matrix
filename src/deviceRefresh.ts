/**
 * Make sure a client knows every current device of an encrypted room's
 * members before it encrypts into that room (`refreshDevicesBeforeSend`).
 *
 * A client learns about other people's new devices from the homeserver's
 * `device_lists.changed`. Some homeservers (Continuwuity 26.7.1 to at least
 * 26.11.1) leave it out when two people come to share an encrypted room
 * again: only the person who joins last hears about the other. A device the
 * other person signed in on while they shared no room then never gets the
 * room key, and every message to it is unreadable. Separately, even when the
 * homeserver does list the change, the SDK can encrypt before its device
 * query has come back.
 *
 * So, before the first send into an encrypted room in a session and after any
 * join or invite in it, the gate asks the homeserver for the members' devices
 * (`/keys/query`) and compares them with the devices the SDK's crypto knows.
 * When one is missing, it marks every tracked user's device list as out of
 * date (`CryptoApi.markAllTrackedUsersAsDirty`), has the SDK send its device
 * query (`CryptoApi.prepareToEncrypt`), and waits until the SDK knows them,
 * or until the SDK's own query for those people has come back: a device still
 * missing then is one the SDK rejected (a bad self-signature, or a device a
 * hostile homeserver made up), and the send goes ahead without it. A member
 * whose server can't be reached over federation (`failures`) is never waited
 * for: the message goes to the devices the SDK already knows for them, as it
 * would without the gate. The gate never adds or trusts a device: it only
 * waits. Sends in a room that is already checked go straight through.
 */

/** Whether sends into a room are waiting while its devices are checked. */
export interface MatrixSecuringState {
  threadId: string;
  /** `true` while sends wait ("securing chat…"); `false` once they go or are refused. */
  pending: boolean;
}

/** A send that was not made because the room's devices couldn't be checked in time. Nothing was sent. */
export interface MatrixSendRefusal {
  threadId: string;
  code: 'unavailable';
  /** A short reason the app can show. */
  reason: string;
  /** Send the same message again; it checks the room's devices again first. Does nothing after `stop()`. */
  retry: () => void;
}

/** Members whose devices couldn't be refreshed because their server couldn't be reached. */
export interface MatrixDevicesNotRefreshed {
  threadId: string;
  /** Their user ids. The message went to the devices already known for them. */
  userIds: string[];
}

export interface MatrixDeviceRefreshOptions {
  /**
   * How long a send may wait for the room's devices, in milliseconds. Default
   * 15 000. It covers only a slow or hung answer from the person's own
   * homeserver: a member's unreachable server never makes a send wait.
   */
  timeoutMs?: number;
  /** Called when sends into a room start waiting (`pending: true`) and when they stop. */
  onPending?: (state: MatrixSecuringState) => void;
  /**
   * Called for each send refused on timeout, with a retry. Photos sent with
   * `encryptedMedia` are refused through `encryptedMedia.onSendRefused`
   * instead, with code `unavailable` and a retry.
   */
  onSendRefused?: (refusal: MatrixSendRefusal) => void;
  /**
   * Called, for information only, when a check found members whose server
   * couldn't be reached (`failures` in `/keys/query`). The send isn't held:
   * it goes to the devices already known for them.
   */
  onDevicesNotRefreshed?: (info: MatrixDevicesNotRefreshed) => void;
}

export const DEFAULT_DEVICE_REFRESH_TIMEOUT_MS = 15_000;
/** The longest timer `setTimeout` keeps (2^31 − 1 ms); longer timeouts are clamped to it. */
export const MAX_DEVICE_REFRESH_TIMEOUT_MS = 2_147_483_647;
export const DEVICES_NOT_SECURED =
  "This chat couldn't be secured for everyone's current devices in time, so the message wasn't sent.";

/** The gate refused: the room's devices weren't confirmed before the timeout. */
export class DevicesNotSecured extends Error {
  readonly code = 'unavailable' as const;
  constructor() {
    super(DEVICES_NOT_SECURED);
  }
}

/** The transport stopped while a send waited; nothing is sent or reported. */
export class GateStopped extends Error {}

/** The options object, or `undefined` when the option is off. Throws on a malformed object. */
export function deviceRefreshOptions(value: unknown): MatrixDeviceRefreshOptions | undefined {
  if (value === true) return {};
  if (!value || typeof value !== 'object') return undefined;
  const options = value as MatrixDeviceRefreshOptions;
  for (const hook of ['onPending', 'onSendRefused', 'onDevicesNotRefreshed'] as const) {
    if (options[hook] !== undefined && typeof options[hook] !== 'function') {
      throw new TypeError(`refreshDevicesBeforeSend.${hook} must be a function`);
    }
  }
  return options;
}

const KICK_EVERY_MS = 1_000;
const POLL_EVERY_MS = 100;

/** The server name of a user id (`@local:server`). */
const serverOf = (userId: string) => userId.slice(userId.indexOf(':') + 1);

/** The servers a `/keys/query` answer lists under `failures` (unreachable), or `undefined` if it isn't JSON. */
function failedServers(text: string): Set<string> | undefined {
  try {
    const answer = JSON.parse(text) as { failures?: Record<string, unknown> };
    return new Set(Object.keys(answer?.failures ?? {}));
  } catch {
    return undefined;
  }
}

/**
 * Watches the SDK client's own `/keys/query` requests, through the `fetchFn`
 * given to `createClient`, so the gate knows when the SDK's refreshed device
 * query for a person has come back. Only the SDK's requests pass through it.
 *
 * An answer counts only once its whole body has arrived (it is read here and
 * handed on unchanged). It counts for a person whose server it lists under
 * `failures` too, noted as such: the SDK then keeps the devices it knew. The
 * gate then reads the devices through the SDK, which waits for the SDK to
 * store that answer.
 */
export function createKeyQueryWatch() {
  let started = 0;
  /** Per user, the sequence number of the latest SDK query covering them that came back. */
  const answered = new Map<string, number>();
  /** Per user, whether that latest answer listed their server under `failures`. */
  const unreachable = new Map<string, boolean>();
  const fetchFn = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url = input instanceof Request ? input.url : String(input);
    // Only the POST carries a body naming people; anything else names nobody.
    if (!/\/keys\/query(\?|$)/.test(url)) return globalThis.fetch(input, init);
    const sequence = ++started;
    let users: string[] = [];
    try {
      users = Object.keys(JSON.parse(String(init?.body ?? '{}'))?.device_keys ?? {});
    } catch {
      users = [];
    }
    const response = await globalThis.fetch(input, init);
    if (!response.ok) return response;
    const text = await response.text();
    const failed = failedServers(text);
    if (failed) {
      for (const user of users) {
        if (sequence < (answered.get(user) ?? 0)) continue;
        answered.set(user, sequence);
        unreachable.set(user, failed.has(serverOf(user)));
      }
    }
    return new Response(text, { status: response.status, statusText: response.statusText, headers: response.headers });
  };
  return {
    fetchFn,
    /** A point to compare later queries against. */
    mark: () => started,
    /** True once an SDK query for `userId` that started after `since` has come back. */
    answeredSince: (userId: string, since: number) => (answered.get(userId) ?? 0) > since,
    /** True when that latest answer for `userId` listed their server under `failures`. */
    unreachable: (userId: string) => unreachable.get(userId) === true,
  };
}

export function createDeviceGate(deps: {
  // The SDK client, kept structural so no SDK type reaches the published types.
  client: any;
  mxid: string;
  options: MatrixDeviceRefreshOptions;
  /**
   * The members' devices as the homeserver lists them (`/keys/query`, outside
   * the SDK), and the members whose server it couldn't reach (`failures`).
   */
  listDevices: (userIds: string[]) => Promise<{ devices: Record<string, Record<string, unknown>>; failed: string[] }>;
  /** The SDK's own device queries. */
  queries: ReturnType<typeof createKeyQueryWatch>;
  isEncrypted: (roomId: string) => boolean;
  /** A change the app may want to render (pending state). */
  changed: () => void;
}) {
  const { client, mxid, options } = deps;
  const timeoutMs =
    typeof options.timeoutMs === 'number' && Number.isFinite(options.timeoutMs) && options.timeoutMs > 0
      ? Math.min(options.timeoutMs, MAX_DEVICE_REFRESH_TIMEOUT_MS)
      : DEFAULT_DEVICE_REFRESH_TIMEOUT_MS;
  const stop = new AbortController();
  /** Rooms checked since the session started or their last join or invite. */
  const secured = new Set<string>();
  /** A membership counter per room: a check counts only if no join or invite came during it. */
  const generations = new Map<string, number>();
  const securing = new Map<string, Promise<void>>();

  const generation = (roomId: string) => generations.get(roomId) ?? 0;

  const onMembership = (_event: unknown, member: any, oldMembership?: string) => {
    const now = member?.membership;
    if (typeof member?.roomId !== 'string' || (now !== 'join' && now !== 'invite') || now === oldMembership) return;
    generations.set(member.roomId, generation(member.roomId) + 1);
    secured.delete(member.roomId);
  };
  client.on('RoomMember.membership', onMembership);

  const pause = (ms: number) =>
    new Promise<void>((resolve, reject) => {
      if (stop.signal.aborted) return reject(new GateStopped());
      const timer = setTimeout(done, ms);
      function done() {
        stop.signal.removeEventListener('abort', aborted);
        resolve();
      }
      function aborted() {
        clearTimeout(timer);
        reject(new GateStopped());
      }
      stop.signal.addEventListener('abort', aborted, { once: true });
    });

  const setPending = (threadId: string, pending: boolean) => {
    try {
      options.onPending?.({ threadId, pending });
    } catch (cause) {
      console.warn('[matrix] onPending failed:', cause);
    }
    deps.changed();
  };

  /**
   * The members not yet settled: a device the homeserver lists that the SDK's
   * crypto doesn't know. A member whose server couldn't be reached has no
   * listed devices, so nothing to wait for: their known devices are used.
   */
  async function unsettled(crypto: any, members: string[], listed: Record<string, Record<string, unknown>>) {
    const known: Map<string, Map<string, unknown>> = await crypto.getUserDeviceInfo(members);
    return members.filter((userId) => Object.keys(listed[userId] ?? {}).some((deviceId) => !known.get(userId)?.has(deviceId)));
  }

  const notRefreshed = (roomId: string, userIds: Set<string>) => {
    if (userIds.size === 0 || !options.onDevicesNotRefreshed) return;
    try {
      options.onDevicesNotRefreshed({ threadId: roomId, userIds: [...userIds] });
    } catch (cause) {
      console.warn('[matrix] onDevicesNotRefreshed failed:', cause);
    }
  };

  /**
   * One check of the room's devices, refreshing the SDK's when one is missing.
   * Resolves with the members whose server couldn't be reached.
   */
  async function checkOnce(roomId: string, deadline: number): Promise<Set<string>> {
    const crypto = client.getCrypto?.();
    const room = client.getRoom?.(roomId);
    if (!crypto || !room) throw new DevicesNotSecured();
    const members = [
      ...new Set<string>([mxid, ...(await room.getEncryptionTargetMembers()).map((m: any) => m.userId)]),
    ];
    const { devices: listed, failed: unreachable } = await deps.listDevices(members);
    const failed = new Set(unreachable);
    if ((await unsettled(crypto, members, listed)).length === 0) return failed;
    const since = deps.queries.mark();
    await crypto.markAllTrackedUsersAsDirty();
    let kicked = 0;
    // `pause` rejects once the transport stops, which ends the loop.
    for (;;) {
      if (Date.now() - kicked >= KICK_EVERY_MS) {
        // Runs the SDK's outgoing requests, which now include the device query.
        crypto.prepareToEncrypt(room);
        kicked = Date.now();
      }
      const missing = await unsettled(crypto, members, listed);
      if (missing.length === 0) return failed;
      // The SDK has asked about them since the refresh and its whole answer has
      // arrived. Reading their devices through the SDK waits for it to store that
      // answer; devices still missing after that are ones it rejected, which get
      // nothing, or belong to someone whose server it couldn't reach this time,
      // whose known devices are used.
      if (missing.every((userId) => deps.queries.answeredSince(userId, since))) {
        await crypto.getUserDeviceInfo(missing);
        for (const userId of missing) if (deps.queries.unreachable(userId)) failed.add(userId);
        return failed;
      }
      if (Date.now() >= deadline) throw new DevicesNotSecured();
      await pause(POLL_EVERY_MS);
    }
  }

  async function secure(roomId: string): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new DevicesNotSecured()), timeoutMs);
    });
    try {
      for (;;) {
        const before = generation(roomId);
        const failed = await Promise.race([checkOnce(roomId, deadline), timeout]);
        if (stop.signal.aborted) throw new GateStopped();
        if (generation(roomId) === before) {
          secured.add(roomId);
          notRefreshed(roomId, failed);
          return;
        }
      }
    } catch (cause) {
      if (stop.signal.aborted) throw new GateStopped();
      throw cause instanceof DevicesNotSecured || cause instanceof GateStopped ? cause : new DevicesNotSecured();
    } finally {
      clearTimeout(timer);
    }
  }

  return {
    /**
     * Resolves when a send into `roomId` may be encrypted now; rejects with
     * `DevicesNotSecured` on timeout, or `GateStopped` after `stop()`. Rooms
     * that aren't encrypted, or are already checked, resolve at once.
     */
    async wait(roomId: string): Promise<void> {
      if (stop.signal.aborted) throw new GateStopped();
      if (!deps.isEncrypted(roomId)) return;
      let pending = securing.get(roomId);
      if (!pending) {
        if (secured.has(roomId)) return;
        pending = secure(roomId);
        securing.set(roomId, pending);
        setPending(roomId, true);
        const settle = () => {
          securing.delete(roomId);
          if (!stop.signal.aborted) setPending(roomId, false);
        };
        pending.then(settle, settle);
      }
      await pending;
    },
    /**
     * Report a refused send, with its retry. Only `wait` rejecting with
     * `DevicesNotSecured` leads here, which never happens after `stop()`; a
     * retry after `stop()` stops at `wait` again.
     */
    refuse(roomId: string, retry: () => void): void {
      const refusal: MatrixSendRefusal = { threadId: roomId, code: 'unavailable', reason: DEVICES_NOT_SECURED, retry };
      if (!options.onSendRefused) {
        console.warn('[matrix] send refused:', DEVICES_NOT_SECURED);
        return;
      }
      try {
        options.onSendRefused(refusal);
      } catch (cause) {
        console.warn('[matrix] onSendRefused failed:', cause);
      }
    },
    /** Stop waiting. The transport's `stop()` removes the client's listeners. */
    stop(): void {
      stop.abort();
    },
  };
}
