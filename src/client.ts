/**
 * Matrix transport behind the `Messaging` seam — CLIENT-ONLY. Wraps a
 * matrix-js-sdk client: every sync/timeline tick re-extracts plain RoomSnapshots,
 * the pure mapping projects them into the Msg* contracts, and `version` bumps for
 * useSyncExternalStore. UI code is untouched — MessageClient renders this exactly
 * like the in-memory store.
 *
 * E2EE: rust-crypto is initialized when available so encrypted rooms decrypt.
 * Failures degrade to unencrypted rooms only — never a hard crash.
 */
import type {
  Messaging,
  MsgMessage,
  MsgSpace,
  MsgThread,
} from '@linked.cm/messaging';
import {
  findMyReactionEventId,
  replyFallbackBody,
  toMessages,
  toSpaces,
  toThreads,
  typingNamesOf,
  type RoomSnapshot,
  type TimelineItem,
} from './mapping.js';
import {
  createTypingThrottle,
  shouldMarkRead,
  TYPING_SERVER_TIMEOUT_MS,
} from './presence.js';
import {
  type MatrixNamespaceConfig,
  resolveMatrixNamespace,
} from './config.js';
import {
  actorStampOf,
  assertMatrixEnforcement,
  isTrustedRelaySender,
  type MatrixEnforcementRequirement,
  type MatrixEnforcementSession,
} from './enforcement.js';
import { canonicalWebId, isRelayIdentityMxid, mxidForWebId } from './mxid.js';
import {
  MediaRefused,
  openEncryptedPhoto,
  prepareEncryptedPhoto,
  refused,
  type MatrixEncryptedMediaOptions,
  type MatrixEncryptedMediaStatus,
  type MatrixMediaRefusal,
} from './encryptedMedia.js';
import {
  createDeviceGate,
  createKeyQueryWatch,
  deviceRefreshOptions,
  DEVICES_NOT_SECURED,
  DevicesNotSecured,
  type MatrixDeviceRefreshOptions,
} from './deviceRefresh.js';

export type {
  MatrixDeviceRefreshOptions,
  MatrixDevicesNotRefreshed,
  MatrixSecuringState,
  MatrixSendRefusal,
} from './deviceRefresh.js';

export type {
  MatrixAttachmentKey,
  MatrixEncryptedFile,
  MatrixEncryptedFileDraft,
  MatrixEncryptedMediaCheck,
  MatrixEncryptedMediaContext,
  MatrixEncryptedMediaOptions,
  MatrixEncryptedMediaStatus,
  MatrixEncryptedMediaVerdict,
  MatrixEncryptedUpload,
  MatrixEncryptedUploadResult,
  MatrixMediaRefusal,
  MatrixMediaRefusalCode,
} from './encryptedMedia.js';

// The crypto types below are this package's own structural types. They
// describe the part of matrix-js-sdk's `CryptoApi` and `CryptoCallbacks` that
// key setup and restore need, so the published type files never import
// matrix-js-sdk (an optional peer). The SDK's own objects fit them; for its
// full API, cast: `crypto as unknown as CryptoApi` (from
// `matrix-js-sdk/lib/crypto-api`).

/** How a secret-storage key was derived from a passphrase, if it was. */
export interface MatrixPassphraseInfo {
  algorithm: 'm.pbkdf2';
  iterations: number;
  salt: string;
  bits?: number;
}

/** A secret-storage key's description, as the SDK passes it to the callbacks. */
export interface MatrixSecretStorageKeyDescription {
  name: string;
  algorithm: string;
  passphrase: MatrixPassphraseInfo;
  iv: string;
  mac: string;
}

/** A new secret-storage (recovery) key, from `createRecoveryKeyFromPassphrase`. */
export interface MatrixGeneratedSecretStorageKey {
  privateKey: Uint8Array;
  encodedPrivateKey?: string;
  keyInfo?: { passphrase?: MatrixPassphraseInfo; name?: string };
}

/** The secret-storage state of the account, from `getSecretStorageStatus`. */
export interface MatrixSecretStorageStatus {
  ready: boolean;
  defaultKeyId: string | null;
}

/**
 * The part of matrix-js-sdk's `CryptoApi` (`client.getCrypto()`) used to set
 * up and restore keys. The object `onCrypto` receives is the SDK's own.
 */
export interface MatrixCryptoApi {
  bootstrapCrossSigning(opts: {
    setupNewCrossSigning?: boolean;
    authUploadDeviceSigningKeys?: (
      makeRequest: (authData: any) => Promise<unknown>
    ) => Promise<void>;
  }): Promise<void>;
  bootstrapSecretStorage(opts: {
    createSecretStorageKey?: () => Promise<MatrixGeneratedSecretStorageKey>;
    setupNewSecretStorage?: boolean;
    setupNewKeyBackup?: boolean;
  }): Promise<void>;
  createRecoveryKeyFromPassphrase(
    password?: string
  ): Promise<MatrixGeneratedSecretStorageKey>;
  isSecretStorageReady(): Promise<boolean>;
  getSecretStorageStatus(): Promise<MatrixSecretStorageStatus>;
  isCrossSigningReady(): Promise<boolean>;
  loadSessionBackupPrivateKeyFromSecretStorage(): Promise<void>;
  getKeyBackupInfo(): Promise<unknown>;
  checkKeyBackupAndEnable(): Promise<unknown>;
  restoreKeyBackup(opts?: object): Promise<unknown>;
}

/**
 * matrix-js-sdk `CryptoCallbacks`, as `createClient` takes them. The two
 * secret-storage callbacks are typed; an object with other SDK callbacks too
 * (an SDK-typed `CryptoCallbacks`) fits, and is passed on as given.
 */
export interface MatrixCryptoCallbacks {
  // Method syntax, so SDK-typed callbacks (which take `Uint8Array<ArrayBuffer>`
  // on newer TypeScript) fit as well.
  getSecretStorageKey?(
    opts: { keys: Record<string, MatrixSecretStorageKeyDescription> },
    name: string
  ): Promise<[string, Uint8Array] | null>;
  cacheSecretStorageKey?(
    keyId: string,
    keyInfo: MatrixSecretStorageKeyDescription,
    key: Uint8Array
  ): void;
}

/**
 * The second argument to `onCrypto`. `signal` aborts when the transport stops,
 * which the React hook does when the signed-in person changes or signs out.
 * Check it, and that `mxid` is still the signed-in account, before saving
 * anything a run produced.
 */
export interface MatrixCryptoContext {
  signal: AbortSignal;
  mxid: string;
  deviceId: string;
}
/** This device, for naming its crypto store. */
export interface MatrixCryptoDevice {
  mxid: string;
  deviceId: string;
}
/** A crypto store name prefix, or a function giving one for this device. */
export type MatrixCryptoDatabasePrefix =
  | string
  | ((device: MatrixCryptoDevice) => string);

export interface MatrixSessionInfo {
  webId: string;
  mxid: string;
  accessToken: string;
  deviceId: string;
  homeserverUrl: string;
  enforcement?: MatrixEnforcementSession;
}

/**
 * Ask the host's session route for this browser's Matrix session.
 *
 * The body is `{ name }` only — a cosmetic display name — and the cookie
 * session travels with `credentials: 'same-origin'`. This function never
 * sends a WebID. Who is signed in is the server's decision
 * (`createMatrixSessionHandler` + the host's `resolveWebId`).
 *
 * The route path is a host choice; it defaults to the one
 * `registerMatrixRoutes` mounts.
 */
/** Host credentials for the session request (e.g. a bearer token on mobile). Never identity in the body. */
export type MatrixSessionHeaders =
  | Record<string, string>
  | (() => Record<string, string> | Promise<Record<string, string>>);

export interface MatrixMessagingOptions {
  /** Refuse to start unless the server attests a mandatory relay policy. */
  requireEnforcement?: boolean | MatrixEnforcementRequirement;
  /** Verified host-session headers for the enforced send route. */
  enforcementHeaders?: MatrixSessionHeaders;
  enforcementCredentials?: RequestCredentials;
  /**
   * Also hide events whose relay-stamped author is in the viewer's
   * `m.ignored_user_list`. The homeserver filters ignored users by transport
   * sender only, and in a relay-locked room every visible event is sent by the
   * relay, so without this an ignored person's relayed messages, reactions,
   * edits and poll votes still show. Off by default. Unlike
   * `@linked.cm/messaging`'s `blockedAuthorIds`, which hides messages by
   * author, it also covers reactions, votes, edits and typing, and needs no
   * MXIDs from the host. In `keyed` mode, hosts must stamp main MXIDs (not raw
   * WebIDs) on `cm.linked.actor`, because the browser lacks the HMAC key and
   * cannot derive a keyed MXID from a raw WebID.
   */
  hideIgnoredActors?: boolean;
  /** Trust the author stamp from this server's relay identities, as from `botUserIds`. */
  relayIdentityServer?: string;
  /**
   * Turn off matrix-js-sdk's legacy voice and video call support, for apps
   * without calls. Passes `disableVoip: true` to `createClient`. That stops the
   * TURN polling of `/voip/turnServer` (a homeserver without TURN answers 404,
   * and the SDK logs "Failed to get TURN URIs" and retries every 10 minutes)
   * and the legacy WebRTC call handling (the SDK's 1:1 and group call event
   * handlers). It does not
   * change MatrixRTC, whose session manager the SDK starts either way. Only
   * `true` turns calls off; off by default, so call support stays as the SDK
   * decides.
   */
  disableVoip?: boolean;
  /**
   * matrix-js-sdk `CryptoCallbacks`, passed to `createClient` as given. For
   * example `getSecretStorageKey`, so the app supplies the secret-storage
   * (recovery) key it holds for the person. Off by default: `createClient`
   * gets no `cryptoCallbacks`.
   */
  cryptoCallbacks?: MatrixCryptoCallbacks;
  /**
   * Name prefix for this device's IndexedDB crypto store, passed to
   * `initRustCrypto({ cryptoDatabasePrefix })`. A string, or a function of
   * `{ mxid, deviceId }` so each person and device gets its own store (for
   * example `` ({ mxid, deviceId }) => `app-chat-${mxid}|${deviceId}` ``:
   * device ids are unique only per account, and an MXID cannot contain `|`).
   * Without it the SDK
   * keeps one store per browser (`matrix-js-sdk`), and a second account or
   * device on that browser fails with "the account in the store doesn't
   * match". The prefix must be a non-empty string; anything else rejects
   * `createMatrixMessaging`. Off by default: `initRustCrypto()` is called with
   * no arguments.
   */
  cryptoDatabasePrefix?: MatrixCryptoDatabasePrefix;
  /**
   * Called once with the client's crypto API (`client.getCrypto()`), after the
   * first sync completes, so the app can set up or restore keys: for example
   * `bootstrapCrossSigning`, `bootstrapSecretStorage`,
   * `loadSessionBackupPrivateKeyFromSecretStorage`, `checkKeyBackupAndEnable`
   * and `restoreKeyBackup`. Not called when encryption is unavailable, or after
   * `stop()`. The transport does not wait for it; an error it throws or
   * rejects with is logged, and the transport carries on. Off by default.
   *
   * The second argument is `{ signal, mxid, deviceId }` for this transport's
   * account. `stop()` aborts `signal`; the React hook stops the transport when
   * the signed-in person changes or signs out. A run already under way is not
   * cancelled for you: check `signal.aborted` (and that `mxid` is still the
   * signed-in account) before saving anything it produced, so one person's key
   * is never saved under another's session. The SDK may also still call
   * `cryptoCallbacks` from a stopped client's work in flight.
   */
  onCrypto?: (
    crypto: MatrixCryptoApi,
    context: MatrixCryptoContext
  ) => void | Promise<void>;
  /**
   * Leave rooms out of the transport's spaces and threads once the viewer has
   * left them or been banned: the room's state holds the viewer's own
   * `m.room.member` event with membership `leave` or `ban`. A room with no
   * such event still shows (the SDK's `getMyMembership()` answers `leave` for
   * an unknown membership; that is not used). Only `true` turns it on. Off by
   * default: every room the SDK holds is shown.
   */
  hideLeftRooms?: boolean;
  /**
   * Photos in encrypted rooms (`m.image` with an encrypted `file`, per the
   * Matrix spec). Off by default: `sendMedia` into an encrypted room drops the
   * photo as before, and a received encrypted photo shows only its body.
   *
   * - Send: the photo is encrypted on the device, and `upload` gets the
   *   ciphertext and its key, iv and hash. The app routes it through its own
   *   server (for example to scan it) and answers `{ ok: true, url }` with the
   *   mxc URL it uploaded to, or `{ ok: false, reason }`. Only an `ok` answer
   *   sends the event. A refusal, a throw, a timeout, a malformed answer or a
   *   failed send sends nothing and calls `onSendRefused` with a code and a
   *   reason the app can show (fail closed). Photos only (JPEG, PNG, GIF,
   *   WebP), at most `maxBytes`.
   * - Show: the ciphertext is downloaded with the session's token, its SHA-256
   *   checked against the event, `verify` asked (if given), and the photo
   *   decrypted into an object URL. Until then, and if any step fails, the
   *   message shows `placeholderText(status)` (or its body).
   *
   * `upload` must be a function; an object without one rejects
   * `createMatrixMessaging`. Unencrypted rooms are unchanged.
   */
  encryptedMedia?: MatrixEncryptedMediaOptions;
  /**
   * Make sure every current device of an encrypted room's members gets the
   * room key. `true`, or an object with `timeoutMs`, `onPending`,
   * `onSendRefused` and `onDevicesNotRefreshed`. Off by default: sends are encrypted for the devices the
   * SDK already knows, as before.
   *
   * Some homeservers (Continuwuity, at least 26.7.1 to 26.11.1) don't tell a
   * client about a person's new device when the two come to share an
   * encrypted room again, and the SDK can encrypt before a device query
   * returns. Messages to the missed device are then unreadable on it. With
   * this option, the first send into an encrypted room in a session, and the
   * first after any join or invite in it, waits until the SDK knows every
   * device the homeserver lists for the room's members (refreshing them with
   * `CryptoApi.markAllTrackedUsersAsDirty` when one is missing). Sends in a
   * room already checked don't wait. A member whose server can't be reached
   * over federation is never waited for: their known devices are used, and
   * `onDevicesNotRefreshed` is told.
   *
   * While sends wait, `onPending({ threadId, pending: true })` is called, so
   * the app can show "securing chat…"; nothing is shown as sent. After
   * `timeoutMs` (default 15 s; it covers a slow or hung answer from the
   * person's own homeserver) nothing is sent: `onSendRefused` gets code
   * `unavailable`, a reason and `retry()` (photos go through
   * `encryptedMedia.onSendRefused`). Never sends unencrypted. Rooms that
   * aren't encrypted are unchanged.
   */
  refreshDevicesBeforeSend?: boolean | MatrixDeviceRefreshOptions;
}

function resolveCryptoDatabasePrefix(
  prefix: MatrixCryptoDatabasePrefix,
  session: MatrixSessionInfo
): string {
  const name =
    typeof prefix === 'function'
      ? prefix({ mxid: session.mxid, deviceId: session.deviceId })
      : prefix;
  if (typeof name !== 'string' || name.trim().length === 0) {
    throw new TypeError('cryptoDatabasePrefix must be a non-empty string');
  }
  return name;
}

const LEFT_MEMBERSHIPS = new Set(['leave', 'ban']);

export interface FetchMatrixSessionOptions {
  name?: string;
  sessionRoute?: string;
  /** Extra request headers, or a function returning them, so the host's session reaches its route. */
  headers?: MatrixSessionHeaders;
  /** Defaults to `'same-origin'`; a native shell calling another origin may need `'include'`. */
  credentials?: RequestCredentials;
}

export async function fetchMatrixSession(
  options?: FetchMatrixSessionOptions
): Promise<MatrixSessionInfo> {
  const opts = options && typeof options === 'object' ? options : {};
  const sessionRoute =
    typeof opts.sessionRoute === 'string' && opts.sessionRoute.length > 0
      ? opts.sessionRoute
      : '/api/matrix/session';
  // Build the body field-by-field. Never copy `options` through: a smuggled
  // `webId` must not leave the browser.
  const payload: { name?: string } = {};
  if (typeof opts.name === 'string') payload.name = opts.name;
  const extra =
    typeof opts.headers === 'function'
      ? await opts.headers()
      : (opts.headers ?? {});
  const res = await fetch(sessionRoute, {
    method: 'POST',
    headers: { ...extra, 'Content-Type': 'application/json' },
    credentials: opts.credentials ?? 'same-origin',
    body: JSON.stringify(payload),
  });
  if (!res.ok) {
    const body = await res.json().catch(() => ({}));
    throw new Error(
      (body as any)?.error || `matrix session failed (${res.status})`
    );
  }
  return res.json();
}

const MEGOLM_ALGORITHM = 'm.megolm.v1.aes-sha2';

function isValidMegolmRoom(room: any): boolean {
  const enc = room?.currentState?.getStateEvents?.('m.room.encryption', '');
  return enc?.getContent?.()?.algorithm === MEGOLM_ALGORITHM;
}

/** Whose stamps are trusted: the bots, and with `relayIdentityServer` that server's relay identities. */
interface TrustedRelays {
  bots: Set<string>;
  relayIdentityServer?: string;
}

function resolveActorFromContent(
  transportSender: string,
  content: Record<string, unknown>,
  config: Pick<MatrixNamespaceConfig, 'actorContentField'>,
  trusted: TrustedRelays
): { sender: string; actor?: { id: string; name?: unknown } } {
  const actor = isTrustedRelaySender(transportSender, trusted.bots, trusted.relayIdentityServer)
    ? actorStampOf(content, config.actorContentField)
    : undefined;
  return { sender: actor?.id ?? transportSender, actor };
}

function snapshotRoom(
  room: any,
  myMxid: string,
  config: MatrixNamespaceConfig,
  bots: Set<string>,
  ignored?: ReadonlySet<string>,
  relayIdentityServer?: string,
  webIdToMxid?: ReadonlyMap<string, string>,
  onUnresolvedWebId?: (webId: string) => void,
  myWebId?: string
): RoomSnapshot {
  const normalizeWebIdKey = (value: unknown): string | undefined => {
    if (typeof value !== 'string') return undefined;
    const trimmed = value.trim();
    if (!/^https?:\/\//i.test(trimmed)) return undefined;
    try {
      return canonicalWebId(trimmed);
    } catch {
      return undefined;
    }
  };
  const normalizedMyWebId = normalizeWebIdKey(myWebId);
  const trusted: TrustedRelays = { bots, relayIdentityServer };
  const isIgnored = (sender: string) =>
    sender !== myMxid && !!ignored?.has(sender);
  const isIgnoredActor = (sender: string, transportSender: string): boolean => {
    if (isIgnored(sender)) return true;
    // Checking transportSender is safe for relay identities because each RA belongs to one person.
    if (
      typeof relayIdentityServer === 'string' &&
      isRelayIdentityMxid(transportSender, relayIdentityServer) &&
      isIgnored(transportSender)
    ) {
      return true;
    }
    if (ignored && ignored.size > 0) {
      const lookupKey = normalizeWebIdKey(sender);
      if (lookupKey && lookupKey !== normalizedMyWebId) {
        const derived = webIdToMxid?.get(lookupKey);
        if (derived === undefined) {
          onUnresolvedWebId?.(lookupKey);
          return true; // Fail closed until public-mode WebCrypto derivation completes.
        }
        if (derived && isIgnored(derived)) return true;
      }
    }
    return false;
  };
  const state = room.currentState;
  const get = (type: string, key = '') => state?.getStateEvents?.(type, key);
  const marker = get(config.roomMarkerType)?.getContent?.();
  const createType = get('m.room.create')?.getContent?.()?.type;
  const parent = state
    ?.getStateEvents?.('m.space.parent')?.[0]
    ?.getStateKey?.();
  const power = get('m.room.power_levels')?.getContent?.();
  const liveEvents = room.getLiveTimeline?.()?.getEvents?.() ?? [];
  const mapped: Array<{ item: TimelineItem; transportSender: string }> = liveEvents.map((ev: any) => {
    const transportSender = ev.getSender?.() ?? '';
    // The event's OWN content, never the SDK's replacement: matrix-js-sdk
    // applies an m.replace whenever the transport senders match, which in a
    // relay-locked room is every edit. The projection decides which edits
    // count, by the actor-resolved sender (`toMessages`).
    const content = {
      ...(ev.getOriginalContent?.() ?? ev.getContent?.() ?? {}),
      ...(ev.event?.redacts ? { redacts: ev.event.redacts } : {}),
    };
    const { sender, actor } = resolveActorFromContent(
      transportSender,
      content,
      config,
      trusted
    );
    return {
      transportSender,
      item: {
        id: ev.getId?.() ?? '',
        sender,
        senderName:
          typeof actor?.name === 'string'
            ? actor.name
            : room.getMember?.(sender)?.name,
        ts: ev.getTs?.() ?? 0,
        type: ev.getType?.() ?? '',
        content,
      },
    };
  });
  const events: TimelineItem[] = mapped
    .filter(({ item, transportSender }) => !isIgnoredActor(item.sender, transportSender))
    .map(({ item }) => item);
  // When the homeserver bundles a latest m.replace whose own event fell outside
  // the live timeline window, include it as a TimelineItem so `toMessages` can
  // still apply own-edits while rejecting foreign ones by resolved actor.
  const seenIds = new Set(events.map((item) => item.id).filter(Boolean));
  for (const ev of liveEvents) {
    if (ev.isRedacted?.()) continue;
    const bundled =
      ev.getServerAggregatedRelation?.('m.replace') ??
      ev.getUnsigned?.()?.['m.relations']?.['m.replace'];
    if (
      !bundled ||
      typeof bundled !== 'object' ||
      typeof bundled.event_id !== 'string' ||
      !bundled.event_id ||
      seenIds.has(bundled.event_id)
    ) {
      continue;
    }
    const bundledContent =
      bundled.content && typeof bundled.content === 'object'
        ? (bundled.content as Record<string, unknown>)
        : {};
    const transportSender = typeof bundled.sender === 'string' ? bundled.sender : '';
    const { sender, actor } = resolveActorFromContent(
      transportSender,
      bundledContent,
      config,
      trusted
    );
    seenIds.add(bundled.event_id);
    if (isIgnoredActor(sender, transportSender)) continue;
    events.push({
      id: bundled.event_id,
      sender,
      senderName:
        typeof actor?.name === 'string'
          ? actor.name
          : room.getMember?.(sender)?.name,
      ts:
        typeof bundled.origin_server_ts === 'number'
          ? bundled.origin_server_ts
          : (ev.getTs?.() ?? 0),
      type: typeof bundled.type === 'string' ? bundled.type : 'm.room.message',
      content: bundledContent,
    });
  }
  // Typing: matrix-js-sdk keeps `member.typing` current from m.typing EDUs; the
  // pure mapping filters the viewer/bots and resolves display names.
  const typingNames = typingNamesOf(
    (room.getMembers?.() ?? [])
      .filter((m: any) => m?.typing === true && !isIgnored(m.userId ?? ''))
      .map((m: any) => ({ userId: m.userId ?? '', name: m.name })),
    myMxid,
    bots
  );
  return {
    roomId: room.roomId,
    name: room.name ?? room.roomId,
    isSpace: createType === 'm.space',
    parentId: parent,
    encrypted: isValidMegolmRoom(room),
    marker,
    postLevel: power?.events_default,
    myLevel: power?.users?.[myMxid] ?? power?.users_default ?? 0,
    unread: room.getUnreadNotificationCount?.() || undefined,
    typingNames: typingNames.length ? typingNames : undefined,
    events,
  };
}

/**
 * Create the live transport. Dynamic-imports matrix-js-sdk so SSR and non-chat
 * surfaces never pay for it. `config` carries every host-chosen Matrix name; only
 * `serverName` is required.
 */
export async function createMatrixMessaging(
  session: MatrixSessionInfo,
  namespace: Partial<MatrixNamespaceConfig> &
    Pick<MatrixNamespaceConfig, 'serverName'>,
  options: MatrixMessagingOptions = {}
): Promise<Messaging & { stop(): void }> {
  assertMatrixEnforcement(session, options.requireEnforcement);
  const hasNamespaceActorField =
    typeof namespace.actorContentField === 'string' &&
    namespace.actorContentField.trim().length > 0;
  const config = resolveMatrixNamespace(
    !hasNamespaceActorField &&
      typeof session.enforcement?.actorContentField === 'string' &&
      session.enforcement.actorContentField.trim()
      ? { ...namespace, actorContentField: session.enforcement.actorContentField }
      : hasNamespaceActorField
        ? namespace
        : { ...namespace, actorContentField: undefined }
  );
  const bots = new Set(config.botUserIds);
  const sdk = await import('matrix-js-sdk');
  // Fail FAST and loudly when the homeserver is unreachable from THIS
  // browser: matrix-js-sdk's startClient never rejects on sync failure, which
  // previously produced a "live" transport with zero rooms (empty chat).
  const probe = await fetch(
    `${session.homeserverUrl}/_matrix/client/versions`,
    {
      signal: AbortSignal.timeout(8000),
    }
  );
  if (!probe.ok) throw new Error(`homeserver unreachable: ${probe.status}`);
  const mediaOption = options.encryptedMedia;
  const mediaHooks =
    mediaOption && typeof mediaOption === 'object' ? mediaOption : undefined;
  if (mediaHooks) {
    if (typeof mediaHooks.upload !== 'function') {
      throw new TypeError('encryptedMedia.upload must be a function');
    }
    // A hook that is set but not a function is a configuration error, never skipped.
    for (const hook of ['verify', 'onSendRefused', 'placeholderText'] as const) {
      if (mediaHooks[hook] !== undefined && typeof mediaHooks[hook] !== 'function') {
        throw new TypeError(`encryptedMedia.${hook} must be a function`);
      }
    }
  }
  const refreshOptions = deviceRefreshOptions(options.refreshDevicesBeforeSend);
  // Opt-in only: the SDK's own device queries are watched, so the gate knows when one came back.
  const keyQueries = refreshOptions ? createKeyQueryWatch() : undefined;
  const cryptoDatabasePrefix =
    options.cryptoDatabasePrefix === undefined
      ? undefined
      : resolveCryptoDatabasePrefix(options.cryptoDatabasePrefix, session);
  const client = sdk.createClient({
    baseUrl: session.homeserverUrl,
    accessToken: session.accessToken,
    userId: session.mxid,
    deviceId: session.deviceId,
    ...(options.disableVoip === true ? { disableVoip: true } : {}),
    ...(keyQueries ? { fetchFn: keyQueries.fetchFn } : {}),
    ...(options.cryptoCallbacks && typeof options.cryptoCallbacks === 'object'
      ? // The package's structural type for the SDK's CryptoCallbacks.
        { cryptoCallbacks: options.cryptoCallbacks as any }
      : {}),
  });
  let cryptoReady = false;
  try {
    if (cryptoDatabasePrefix === undefined) {
      await (client as any).initRustCrypto?.();
    } else {
      await (client as any).initRustCrypto?.({ cryptoDatabasePrefix });
    }
    cryptoReady = Boolean((client as any).getCrypto?.());
  } catch (cause) {
    cryptoReady = false;
    console.warn(
      '[matrix] crypto unavailable — encrypted rooms stay closed:',
      cause
    );
  }

  let v = 0;
  let spaces: MsgSpace[] = [];
  let threads: MsgThread[] = [];
  let messagesByThread = new Map<string, MsgMessage[]>();
  let snapshotsById = new Map<string, RoomSnapshot>();
  const localEchoesByThread = new Map<string, TimelineItem[]>();
  const listeners = new Set<() => void>();
  const webIdToMxid = new Map<string, string>();
  const pendingWebIds = new Set<string>();
  let stopped = false;
  /** Aborts the `onCrypto` context's signal; set only when `onCrypto` is on. */
  let abortCrypto: (() => void) | undefined;
  // Encrypted photos (only with `encryptedMedia`): per-event state, object URLs, a stop signal.
  type ShownPhoto = NonNullable<MsgMessage['media']>;
  const mediaStop = mediaHooks ? new AbortController() : undefined;
  const photoState = new Map<
    string,
    MatrixEncryptedMediaStatus | { state: 'ready'; media: ShownPhoto }
  >();
  const objectUrls = new Set<string>();

  const resolveWebId = (webId: string) => {
    let key: string;
    try {
      key = canonicalWebId(webId);
    } catch {
      key = webId.trim().replace(/\/+$/, '');
      if (!stopped && !webIdToMxid.has(key)) {
        webIdToMxid.set(key, '');
        queueMicrotask(() => {
          if (!stopped) reproject();
        });
      }
      return;
    }
    if (stopped || pendingWebIds.has(key) || webIdToMxid.has(key)) return;
    pendingWebIds.add(key);
    void mxidForWebId(key, config.serverName).then(
      (mxid) => {
        pendingWebIds.delete(key);
        webIdToMxid.set(key, mxid);
        if (!stopped) reproject();
      },
      () => {
        pendingWebIds.delete(key);
        webIdToMxid.set(key, '');
        if (!stopped) reproject();
      }
    );
  };

  const reproject = () => {
    const ignored = options.hideIgnoredActors
      ? new Set<string>(client.getIgnoredUsers?.() ?? [])
      : undefined;
    const held = client.getRooms();
    const rooms: RoomSnapshot[] = (
      options.hideLeftRooms === true
        ? held.filter(
            (room: any) =>
              !LEFT_MEMBERSHIPS.has(
                room.currentState
                  ?.getStateEvents?.('m.room.member', session.mxid)
                  ?.getContent?.()?.membership
              )
          )
        : held
    )
      .map((room: any) =>
        snapshotRoom(
          room,
          session.mxid,
          config,
          bots,
          ignored,
          options.relayIdentityServer,
          webIdToMxid,
          resolveWebId,
          session.webId
        )
      );
    for (const room of rooms) {
      const serverEventIds = new Set(room.events.map((event) => event.id));
      const echoes = (localEchoesByThread.get(room.roomId) ?? []).filter(
        (event) => !serverEventIds.has(event.id)
      );
      if (echoes.length) {
        room.events = [...room.events, ...echoes];
        localEchoesByThread.set(room.roomId, echoes);
      } else {
        localEchoesByThread.delete(room.roomId);
      }
    }
    snapshotsById = new Map(rooms.map((r) => [r.roomId, r]));
    spaces = toSpaces(rooms);
    threads = toThreads(rooms);
    const seenPhotos = new Set<string>();
    messagesByThread = new Map(
      rooms
        .filter((r) => !r.isSpace)
        .map((r) => {
          const projected = toMessages(
            r,
            session.mxid,
            bots,
            config,
            session.homeserverUrl
          );
          return [
            r.roomId,
            mediaHooks ? withEncryptedPhotos(r, projected, seenPhotos) : projected,
          ];
        })
    );
    if (mediaHooks) prunePhotos(seenPhotos);
    v += 1;
    listeners.forEach((fn) => fn());
  };

  /**
   * How a message event carries media, for encrypted rooms: `encrypted` is an
   * `m.image` with an encrypted `file` and no `url`, the only kind shown
   * there; `other` is any other `m.image` or `m.file` (a plain `url`, `url`
   * and `file`, or a file that is not a photo), which is never shown.
   */
  function mediaKindOf(item: TimelineItem): 'encrypted' | 'other' | undefined {
    if (item.type !== 'm.room.message') return undefined;
    const content = item.content;
    if (content.msgtype !== 'm.image' && content.msgtype !== 'm.file') return undefined;
    return content.msgtype === 'm.image' &&
      typeof content.url !== 'string' &&
      !!content.file &&
      typeof content.file === 'object'
      ? 'encrypted'
      : 'other';
  }

  type PhotoStatus = MatrixEncryptedMediaStatus | { state: 'ready'; media: ShownPhoto };

  function setRefused(roomId: string, eventId: string, why: MediaRefused): void {
    const refusal: MatrixMediaRefusal = {
      threadId: roomId,
      eventId,
      code: why.code,
      reason: why.reason,
    };
    const status: PhotoStatus = { state: 'refused', refusal };
    if (why.code === 'unavailable') {
      refusal.retry = () => {
        if (stopped || photoState.get(eventId) !== status) return;
        photoState.delete(eventId);
        reproject();
      };
    }
    photoState.set(eventId, status);
  }

  function openPhoto(roomId: string, item: TimelineItem, pending: PhotoStatus): void {
    // Only the entry this download was started for may be replaced by its outcome:
    // an event that left the projection meanwhile (redacted, or its room gone) stays gone.
    const current = () => !stopped && photoState.get(item.id) === pending;
    void openEncryptedPhoto(
      { threadId: roomId, eventId: item.id, sender: item.sender, content: item.content },
      mediaHooks!,
      {
        mxid: session.mxid,
        deviceId: session.deviceId,
        accessToken: session.accessToken,
        homeserverUrl: session.homeserverUrl,
        stopSignal: mediaStop!.signal,
      }
    ).then(
      (blob) => {
        if (!current()) return;
        const url = URL.createObjectURL(blob);
        objectUrls.add(url);
        const info = (item.content.info ?? {}) as Record<string, unknown>;
        photoState.set(item.id, {
          state: 'ready',
          media: {
            kind: 'image',
            url,
            name:
              typeof item.content.body === 'string' && item.content.body
                ? item.content.body
                : 'attachment',
            mimeType: blob.type || undefined,
            size: blob.size,
            width: typeof info.w === 'number' ? info.w : undefined,
            height: typeof info.h === 'number' ? info.h : undefined,
          },
        });
        reproject();
      },
      (cause) => {
        if (!current()) return;
        setRefused(roomId, item.id, cause instanceof MediaRefused ? cause : refused('unavailable'));
        reproject();
      }
    );
  }

  /** In an encrypted room, show only checked encrypted photos; every other attachment gets the placeholder. */
  function withEncryptedPhotos(
    room: RoomSnapshot,
    messages: MsgMessage[],
    seen: Set<string>
  ): MsgMessage[] {
    if (!room.encrypted) return messages;
    const media = new Map<string, TimelineItem>();
    for (const item of room.events) {
      if (mediaKindOf(item)) media.set(item.id, item);
    }
    if (media.size === 0) return messages;
    return messages.map((message) => {
      const item = media.get(message.id);
      if (!item) return message;
      seen.add(item.id);
      let status = photoState.get(item.id);
      if (!status) {
        if (mediaKindOf(item) === 'encrypted') {
          const pending: PhotoStatus = { state: 'loading' };
          photoState.set(item.id, pending);
          if (!stopped) openPhoto(room.roomId, item, pending);
        } else {
          setRefused(
            room.roomId,
            item.id,
            new MediaRefused('unsupported', 'Only end-to-end encrypted photos are shown here.')
          );
        }
        status = photoState.get(item.id)!;
      }
      if (status.state === 'ready') {
        return { ...message, text: undefined, media: status.media };
      }
      let text: string | undefined;
      try {
        text = mediaHooks!.placeholderText?.(status);
      } catch (cause) {
        console.warn('[matrix] placeholderText failed:', cause);
      }
      // No media in any case; without a placeholder, the body (the file name) as before.
      const { media: _dropped, ...rest } = message;
      const body = typeof item.content.body === 'string' && item.content.body ? item.content.body : undefined;
      return { ...rest, text: typeof text === 'string' ? text : (rest.text ?? body) };
    });
  }

  /** Forget photos no longer projected (redacted, or their room gone), revoking their object URLs. */
  function prunePhotos(seen: Set<string>): void {
    for (const [eventId, status] of photoState) {
      if (seen.has(eventId)) continue;
      if (status.state === 'ready') {
        URL.revokeObjectURL(status.media.url);
        objectUrls.delete(status.media.url);
      }
      photoState.delete(eventId);
    }
  }

  client.on('sync' as any, reproject);
  client.on('Room.timeline' as any, reproject);
  client.on('Room.redaction' as any, reproject);
  client.on('Room.name' as any, reproject);
  client.on('RoomState.events' as any, reproject);
  client.on('Event.decrypted' as any, reproject);
  client.on('Room.localEchoUpdated' as any, reproject);
  // Live signals : member typing flips + receipt updates (ours echoed back
  // recomputes getUnreadNotificationCount) must reproject like timeline ticks.
  client.on('RoomMember.typing' as any, reproject);
  client.on('Room.receipt' as any, reproject);
  if (options.hideIgnoredActors) {
    // A changed ignore list (from this or another device, or the server)
    // re-filters what is already on screen.
    client.on('accountData' as any, (event: any) => {
      if (event?.getType?.() === 'm.ignored_user_list') reproject();
    });
  }
  const onCrypto = options.onCrypto;
  if (typeof onCrypto === 'function' && cryptoReady) {
    const abort = new AbortController();
    abortCrypto = () => abort.abort();
    const context: MatrixCryptoContext = {
      signal: abort.signal,
      mxid: session.mxid,
      deviceId: session.deviceId,
    };
    let handedOver = false;
    const handOver = (syncState: string) => {
      if (handedOver || syncState !== 'PREPARED') return;
      const crypto = (client as any).getCrypto?.();
      if (!crypto) return;
      handedOver = true;
      client.off('sync' as any, handOver);
      void Promise.resolve()
        .then(() => (stopped ? undefined : onCrypto(crypto, context)))
        .catch((cause) => {
          console.warn('[matrix] onCrypto failed:', cause);
        });
    };
    client.on('sync' as any, handOver);
  }
  await client.startClient({ initialSyncLimit: 30 });

  // Typing throttle + receipt guard state  — pure decisions, per-transport.
  const typingThrottle = createTypingThrottle();
  const ackedEventByThread = new Map<string, string>();

  const refuseSend = (threadId: string, cause: unknown, upload: unknown) => {
    const why = cause instanceof MediaRefused ? cause : refused('unavailable');
    const refusal: MatrixMediaRefusal = { threadId, code: why.code, reason: why.reason };
    if (why.code === 'unavailable' || why.code === 'send-failed') {
      // A retry after stop() does nothing: sendEncryptedPhoto returns at once.
      refusal.retry = () => void sendEncryptedPhoto(threadId, upload);
    }
    try {
      mediaHooks?.onSendRefused?.(refusal);
    } catch (error) {
      console.warn('[matrix] onSendRefused failed:', error);
    }
  };

  /**
   * True only when an event to this room goes out end-to-end encrypted, sent
   * by this client with Megolm: never through the relay, which would post the
   * attachment's key in the clear.
   */
  const sendsEndToEnd = (threadId: string): boolean => {
    if (!cryptoReady || !(client as any).getCrypto?.()) return false;
    const room = snapshotsById.get(threadId);
    if (!room?.encrypted) return false;
    const liveRoom = client.getRoom?.(threadId);
    if (!liveRoom || !isValidMegolmRoom(liveRoom)) return false;
    if (
      typeof (client as any).isRoomEncrypted === 'function' &&
      (client as any).isRoomEncrypted(threadId) !== true
    ) {
      return false;
    }
    const enforcement = session.enforcement;
    if (enforcement) {
      if (enforcement.allowDirectEncryptedRooms !== true) return false;
      if (
        typeof room.myLevel !== 'number' ||
        typeof room.postLevel !== 'number' ||
        room.myLevel < room.postLevel
      ) {
        return false;
      }
    }
    return true;
  };

  const NOT_END_TO_END = 'Photos can only be sent here end-to-end encrypted, and this room cannot send them that way.';

  /** Encrypt, hand to the app's upload hook, then send end-to-end; every other outcome sends nothing. */
  const sendEncryptedPhoto = async (threadId: string, upload: any) => {
    if (stopped) return;
    if (!cryptoReady || !(client as any).getCrypto?.()) {
      refuseSend(threadId, refused('unavailable'), upload);
      return;
    }
    if (!sendsEndToEnd(threadId)) {
      refuseSend(threadId, new MediaRefused('unsupported', NOT_END_TO_END), upload);
      return;
    }
    let content: Record<string, unknown>;
    try {
      content = await prepareEncryptedPhoto(threadId, upload, mediaHooks!, {
        mxid: session.mxid,
        deviceId: session.deviceId,
        stopSignal: mediaStop!.signal,
      });
    } catch (cause) {
      if (!stopped) refuseSend(threadId, cause, upload);
      return;
    }
    if (stopped) return;
    if (deviceGate) {
      try {
        await deviceGate.wait(threadId);
      } catch (cause) {
        if (cause instanceof DevicesNotSecured && !stopped) {
          refuseSend(threadId, new MediaRefused('unavailable', DEVICES_NOT_SECURED), upload);
        }
        return;
      }
      if (stopped) return;
    }
    // Checked again: the room may have changed during the upload or the device check.
    if (!sendsEndToEnd(threadId)) {
      refuseSend(threadId, new MediaRefused('unsupported', NOT_END_TO_END), upload);
      return;
    }
    try {
      const res = (await client.sendEvent(
        threadId as any,
        'm.room.message' as any,
        content as any
      )) as { event_id?: unknown } | undefined;
      if (typeof res?.event_id === 'string' && res.event_id) {
        const echoes = localEchoesByThread.get(threadId) ?? [];
        echoes.push({
          id: res.event_id,
          sender: session.mxid,
          ts: Date.now(),
          type: 'm.room.message',
          content,
        });
        localEchoesByThread.set(threadId, echoes);
      }
      reproject();
    } catch (cause) {
      console.warn('[matrix] encrypted photo send failed:', cause);
      refuseSend(threadId, refused('send-failed'), upload);
    }
  };

  // Opt-in: check an encrypted room's devices before the SDK encrypts into it.
  const deviceGate = refreshOptions
    ? createDeviceGate({
        client,
        mxid: session.mxid,
        options: refreshOptions,
        queries: keyQueries!,
        // Outside the SDK, so the gate's own query never counts as the SDK's.
        listDevices: async (userIds) => {
          const response = await fetch(
            `${session.homeserverUrl.replace(/\/$/, '')}/_matrix/client/v3/keys/query`,
            {
              method: 'POST',
              headers: {
                Authorization: `Bearer ${session.accessToken}`,
                'Content-Type': 'application/json',
              },
              body: JSON.stringify({
                device_keys: Object.fromEntries(userIds.map((id) => [id, []])),
              }),
            }
          );
          if (!response.ok) throw new Error(`keys/query failed (${response.status})`);
          const answer = (await response.json()) as {
            device_keys?: Record<string, Record<string, unknown>>;
            failures?: Record<string, unknown>;
          };
          const unreachable = new Set(Object.keys(answer.failures ?? {}));
          return {
            devices: answer.device_keys ?? {},
            failed: userIds.filter((id) => unreachable.has(id.slice(id.indexOf(':') + 1))),
          };
        },
        isEncrypted: (roomId) =>
          snapshotsById.get(roomId)?.encrypted === true ||
          client.getRoom?.(roomId)?.hasEncryptionStateEvent?.() === true,
        changed: () => reproject(),
      })
    : undefined;

  /**
   * Wait at the device gate. `true`: send now. `false`: don't send (refused,
   * reported with `resend` as its retry, or the transport stopped).
   */
  const passDeviceGate = async (threadId: string, resend: () => Promise<void>): Promise<boolean> => {
    try {
      await deviceGate!.wait(threadId);
      return !stopped;
    } catch (cause) {
      if (cause instanceof DevicesNotSecured) {
        deviceGate!.refuse(threadId, () => {
          resend().catch((error: unknown) => console.warn('[matrix] send failed:', error));
        });
      }
      return false;
    }
  };

  const relayVisibleEvent = async (
    threadId: string,
    eventType: string,
    content: Record<string, unknown>
  ): Promise<void> => {
    const enforcement = session.enforcement;
    const resend = () => relayVisibleEvent(threadId, eventType, content);
    if (!enforcement) {
      if (deviceGate && !(await passDeviceGate(threadId, resend))) return;
      await client.sendEvent(threadId as any, eventType as any, content as any);
      return;
    }
    const room = snapshotsById.get(threadId);
    if (enforcement.allowDirectEncryptedRooms === true && room?.encrypted) {
      // Run again after the device gate's wait: the room may have changed meanwhile.
      const assertDirectEncrypted = (current: RoomSnapshot | undefined) => {
        if (!cryptoReady || !(client as any).getCrypto?.()) {
          throw new Error('matrix crypto unavailable for encrypted room');
        }
        const liveRoom = client.getRoom?.(threadId);
        const sdkEncrypted =
          typeof (client as any).isRoomEncrypted === 'function'
            ? (client as any).isRoomEncrypted(threadId) === true
            : true;
        if (!current?.encrypted || !liveRoom || !isValidMegolmRoom(liveRoom) || !sdkEncrypted) {
          throw new Error('matrix room is not validly encrypted');
        }
        if (
          typeof current.myLevel !== 'number' ||
          typeof current.postLevel !== 'number' ||
          current.myLevel < current.postLevel
        ) {
          throw new Error('matrix encrypted room is relay-locked');
        }
      };
      assertDirectEncrypted(room);
      if (eventType === 'm.room.encrypted') {
        throw new Error('cannot send raw m.room.encrypted');
      }
      if (
        typeof content.url === 'string' &&
        content.url.startsWith('mxc://')
      ) {
        throw new Error(
          'unencrypted media into encrypted rooms is not supported'
        );
      }
      if (eventType === 'm.room.redaction') {
        if (typeof content.redacts !== 'string' || !content.redacts.trim()) {
          throw new Error('matrix redaction requires a target event id');
        }
        await client.redactEvent(threadId as any, content.redacts as any);
        reproject();
        return;
      }
      if (deviceGate) {
        if (!(await passDeviceGate(threadId, resend))) return;
        assertDirectEncrypted(snapshotsById.get(threadId));
      }
      const res = (await client.sendEvent(
        threadId as any,
        eventType as any,
        content as any
      )) as { event_id?: unknown } | undefined;
      if (typeof res?.event_id === 'string' && res.event_id) {
        const echoes = localEchoesByThread.get(threadId) ?? [];
        echoes.push({
          id: res.event_id,
          sender: session.mxid,
          ts: Date.now(),
          type: eventType,
          content,
        });
        localEchoesByThread.set(threadId, echoes);
      }
      reproject();
      return;
    }
    if (
      !room ||
      typeof room.myLevel !== 'number' ||
      typeof room.postLevel !== 'number' ||
      room.myLevel >= room.postLevel
    ) {
      throw new Error('matrix room is not relay-locked');
    }
    const headers =
      typeof options.enforcementHeaders === 'function'
        ? await options.enforcementHeaders()
        : (options.enforcementHeaders ?? {});
    const response = await fetch(enforcement.sendRoute, {
      method: 'POST',
      credentials: options.enforcementCredentials ?? 'same-origin',
      headers: { ...headers, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        roomId: threadId,
        eventType,
        content,
        transactionId: crypto.randomUUID(),
      }),
    });
    if (!response.ok) {
      const body = await response.json().catch(() => ({}));
      throw new Error(
        (body as { error?: string }).error ??
          `matrix relay failed (${response.status})`
      );
    }
    const result = (await response.json().catch(() => ({}))) as {
      event_id?: unknown;
    };
    if (typeof result.event_id !== 'string' || !result.event_id) {
      throw new Error('matrix relay returned no event id');
    }
    const echoes = localEchoesByThread.get(threadId) ?? [];
    echoes.push({
      id: result.event_id,
      sender: session.mxid,
      ts: Date.now(),
      type: eventType,
      content,
    });
    localEchoesByThread.set(threadId, echoes);
    reproject();
  };

  return {
    spaces: () => spaces,
    threads: (spaceId) => threads.filter((t) => t.spaceId === spaceId),
    messages: (threadId) => messagesByThread.get(threadId) ?? [],
    send: (threadId, text) => {
      relayVisibleEvent(threadId, 'm.room.message', {
        msgtype: 'm.text',
        body: text,
      }).catch((cause: unknown) =>
        console.warn('[matrix] send failed:', cause)
      );
    },
    // Cards ride custom event types (`<prefix><kind>`); `body` keeps a plain-text
    // fallback so foreign Matrix clients render SOMETHING.
    sendData: (threadId, data, fallbackText) => {
      const kind =
        data &&
        typeof data === 'object' &&
        typeof (data as any).kind === 'string'
          ? (data as any).kind
          : 'card';
      const { kind: _k, ...rest } = (data ?? {}) as Record<string, unknown>;
      relayVisibleEvent(threadId, `${config.cardEventPrefix}${kind}`, {
        ...rest,
        body: fallbackText ?? (rest.title as string) ?? 'Card',
      }).catch((cause: unknown) =>
        console.warn('[matrix] card send failed:', cause)
      );
    },
    // Body-less signal events (e.g. poll responses/closes). Exactly the given content, NO
    // fallback body: foreign clients must render nothing (a "pollId/optionIds" text bubble
    // would be noise), and the projection excludes these types from the message stream —
    // they exist only for the client-side aggregation.
    sendSignal: (threadId, type, content) => {
      relayVisibleEvent(threadId, type, content).catch((cause: unknown) =>
        console.warn('[matrix] signal send failed:', cause)
      );
    },
    // Attachments  — upload to the media repo, then m.image / m.file with
    // metadata. UNENCRYPTED ROOMS ONLY: matrix-js-sdk does not auto-encrypt attachments
    // (that needs the encrypt-attachment path, a later phase) — posting a plaintext mxc
    // into an E2EE room would silently break the room's confidentiality promise, so we
    // refuse. Skill gating (skills/*.available) prevents reaching this; the guard is
    // defense-in-depth for any future non-skill caller.
    sendMedia: (threadId, upload) => {
      const targetRoom = snapshotsById.get(threadId);
      if (mediaHooks && targetRoom?.encrypted) {
        void sendEncryptedPhoto(threadId, upload);
        return;
      }
      if (!targetRoom || targetRoom.encrypted) {
        console.warn(
          '[matrix] media into encrypted or unprojected rooms is not supported yet — dropped'
        );
        return;
      }
      client
        .uploadContent(upload.blob as any, { type: upload.mimeType } as any)
        .then(({ content_uri }: { content_uri: string }) =>
          relayVisibleEvent(threadId, 'm.room.message', {
            msgtype: upload.kind === 'image' ? 'm.image' : 'm.file',
            body: upload.name,
            url: content_uri,
            info: {
              mimetype: upload.mimeType,
              size: upload.blob.size,
              ...(upload.width != null ? { w: upload.width } : {}),
              ...(upload.height != null ? { h: upload.height } : {}),
            },
          })
        )
        .catch((cause: unknown) =>
          console.warn('[matrix] media send failed:', cause)
        );
    },
    // ── conversation features  — native Matrix relations ──
    react: (threadId, eventId, emoji) => {
      relayVisibleEvent(threadId, 'm.reaction', {
        'm.relates_to': {
          rel_type: 'm.annotation',
          event_id: eventId,
          key: emoji,
        },
      }).catch((cause: unknown) =>
        console.warn('[matrix] react failed:', cause)
      );
    },
    unreact: (threadId, eventId, emoji) => {
      const events = snapshotsById.get(threadId)?.events ?? [];
      const mine = findMyReactionEventId(events, session.mxid, eventId, emoji);
      if (!mine) return;
      (session.enforcement
        ? relayVisibleEvent(threadId, 'm.room.redaction', { redacts: mine })
        : client.redactEvent(threadId as any, mine as any)
      ).catch((cause: unknown) =>
        console.warn('[matrix] unreact failed:', cause)
      );
    },
    sendReply: (threadId, text, inReplyToEventId) => {
      const target = snapshotsById
        .get(threadId)
        ?.events.find((e) => e.id === inReplyToEventId);
      const originalBody =
        typeof target?.content.body === 'string' ? target.content.body : '';
      relayVisibleEvent(threadId, 'm.room.message', {
        msgtype: 'm.text',
        // Rich-reply fallback body per spec, so foreign clients render the quote.
        body: target
          ? replyFallbackBody(target.sender, originalBody, text)
          : text,
        'm.relates_to': { 'm.in_reply_to': { event_id: inReplyToEventId } },
      }).catch((cause: unknown) =>
        console.warn('[matrix] reply failed:', cause)
      );
    },
    edit: (threadId, eventId, newText) => {
      relayVisibleEvent(threadId, 'm.room.message', {
        msgtype: 'm.text',
        body: `* ${newText}`, // legacy-client fallback per spec
        'm.new_content': { msgtype: 'm.text', body: newText },
        'm.relates_to': { rel_type: 'm.replace', event_id: eventId },
      }).catch((cause: unknown) =>
        console.warn('[matrix] edit failed:', cause)
      );
    },
    remove: (threadId, eventId) => {
      (session.enforcement
        ? relayVisibleEvent(threadId, 'm.room.redaction', { redacts: eventId })
        : client.redactEvent(threadId as any, eventId as any)
      ).catch((cause: unknown) =>
        console.warn('[matrix] delete failed:', cause)
      );
    },
    // Matrix-native abuse reporting reaches the homeserver operator. It does not replace
    // a host's durable report/moderation queue; MessageClient can call both.
    report: async (
      threadId: string,
      eventId: string,
      report: { reason: string; score?: number }
    ) => {
      await client.reportEvent(
        threadId,
        eventId,
        report.score ?? -100,
        report.reason
      );
    },
    // Matrix ignored-users is one-way and account-scoped. Keep the seam honest: this is
    // exposed as ignoreAuthor, never as a bilateral product-level block.
    ignoreAuthor: async (authorId: string) => {
      const ignored = client.getIgnoredUsers?.() ?? [];
      if (ignored.includes(authorId)) return;
      await client.setIgnoredUsers([...ignored, authorId]);
      reproject();
    },
    unignoreAuthor: async (authorId: string) => {
      const ignored = client.getIgnoredUsers?.() ?? [];
      if (!ignored.includes(authorId)) return;
      await client.setIgnoredUsers(
        ignored.filter((id: string) => id !== authorId)
      );
      reproject();
    },
    // ── live signals  — typing + read receipts, natively Matrix ──
    // The UI fires this on every keystroke; the pure throttle collapses that to at most
    // one `true` per TYPING_REFRESH_MS (refreshing the server's 6s notice) and only
    // meaningful `false`s (send/blur/cleared draft while a notice is outstanding).
    setTyping: (threadId, typing) => {
      if (!typingThrottle.shouldSend(threadId, typing, Date.now())) return;
      client
        .sendTyping(threadId as any, typing, TYPING_SERVER_TIMEOUT_MS)
        .catch((cause: unknown) =>
          console.warn('[matrix] typing failed:', cause)
        );
    },
    // Receipt on the room's LATEST event, guarded so re-fires from render effects are
    // no-ops until something newer arrives (no receipt→sync→version→receipt loop). The
    // local notification count zeroes optimistically — the badge clears the moment the
    // viewer looks, without waiting a sync round-trip; the server echo then confirms.
    markRead: (threadId) => {
      const room: any = client.getRoom?.(threadId);
      const events: any[] = room?.getLiveTimeline?.()?.getEvents?.() ?? [];
      const latest = events[events.length - 1];
      const latestId: string | undefined = latest?.getId?.();
      if (!shouldMarkRead(latestId, ackedEventByThread.get(threadId))) return;
      ackedEventByThread.set(threadId, latestId!);
      client
        .sendReadReceipt(latest)
        .catch((cause: unknown) =>
          console.warn('[matrix] read receipt failed:', cause)
        );
      try {
        room?.setUnreadNotificationCount?.('total' as any, 0);
        room?.setUnreadNotificationCount?.('highlight' as any, 0);
      } catch {
        /* older sdk shapes — the next sync clears it instead */
      }
      reproject();
    },
    subscribe: (fn) => {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
    version: () => v,
    // Topology changes (DM/space creation) go through server routes, not
    // client mutation — reprojection picks the new room up from sync.
    mutate: (fn) => {
      fn();
      reproject();
    },
    stop: () => {
      stopped = true;
      deviceGate?.stop();
      abortCrypto?.();
      if (mediaStop) {
        mediaStop.abort();
        objectUrls.forEach((url) => URL.revokeObjectURL(url));
        objectUrls.clear();
      }
      client.removeAllListeners();
      client.stopClient();
    },
  } as Messaging & { stop(): void };
}
