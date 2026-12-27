# `@linked.cm/matrix`

A Matrix transport for [`@linked.cm/messaging`](https://github.com/linked-cm/messaging).

`@linked.cm/messaging` defines the seam and the UI. This package implements the
seam against a Matrix homeserver — identity, sessions, projection, and the graph
mirror — so an app gets federated, end-to-end-encrypted chat without any
component knowing Matrix exists.

Encryption is a room policy, not an unconditional package promise. A host that
requires non-bypassable plaintext controls must either use server-readable
moderated rooms or make its trusted relay a cryptographic endpoint.

## Install

```sh
npm install @linked.cm/matrix matrix-js-sdk
```

## Entry points

- `@linked.cm/matrix` — shapes, ontology, namespace config, public-mode MXID derivation, and the pure projection
- `@linked.cm/matrix/client` — the `matrix-js-sdk` transport implementing `Messaging`
- `@linked.cm/matrix/react` — the connect/retry lifecycle hook
- `@linked.cm/matrix/backend` — **server-only**: the appservice-mediated identity bridge and keyed MXID derivation

## Nothing here is branded

Every name a host stamps into Matrix is a host choice, so it is configuration
rather than a constant:

```ts
import { resolveMatrixNamespace } from '@linked.cm/matrix';

export const chat = resolveMatrixNamespace({
  serverName: 'chat.example.org', // the only required field
  roomMarkerType: 'org.example.room', // state event carrying entity/tier/audience
  cardEventPrefix: 'org.example.', // custom timeline events that render as cards
  cardContentField: 'org.example.card',
  actorContentField: 'org.example.actor',
  botUserIds: ['@bot:chat.example.org'],
});
```

The projection tests run against a namespace that shares nothing with any
shipping app, so a hardcoded product string fails the suite instead of passing
by coincidence.

## Client

```ts
import {
  createMatrixMessaging,
  fetchMatrixSession,
} from '@linked.cm/matrix/client';

const transport = await createMatrixMessaging(
  await fetchMatrixSession({ name: viewer.name }),
  chat
);
```

`fetchMatrixSession` posts `{ name }` only, with `credentials: 'same-origin'`.
It never sends a WebID. The session route decides who is signed in.

`transport` satisfies `Messaging`, so it drops straight into `MessageClient`.
It projects rooms into spaces and threads, supports reactions, replies, edits,
redactions, attachments, typing, read receipts, body-less signal events, and
client-side poll aggregation.

In React, the lifecycle hook owns connect/retry and fails gracefully rather than
substituting demo data:

```tsx
const { transport, state } = useMatrixTransport({
  getViewer: () =>
    session ? { webId: session.webId, name: session.name } : null,
  namespace: chat,
});
```

`getViewer()` may still return `{ webId, name }` so the hook knows whether
someone is signed in and when that person changes. Only `name` is sent.

### Apps without calls

matrix-js-sdk turns on voice and video call support by default. It then polls
`/_matrix/client/v3/voip/turnServer` from start-up and every 10 minutes after.
A homeserver with no TURN server answers 404, and the SDK logs
"Failed to get TURN URIs" each time. An app with no calls can turn call support
off:

```ts
const transport = await createMatrixMessaging(session, chat, {
  disableVoip: true,
});
// or, in React:
useMatrixTransport({ getViewer, namespace: chat, disableVoip: true });
```

The client is then created with the SDK's own `disableVoip: true`. That stops
two things: the TURN polling, and the SDK's legacy WebRTC call handling (its
1:1 and group call event handlers; `supportsVoip()` returns false). It does not change
MatrixRTC: the SDK's MatrixRTC session manager starts after the first sync
either way. Only `true` turns calls off; leave it out to keep call support as
before. In `useMatrixTransport` the option is read when the transport
connects, like the hook's other options, so a change takes effect on the next
connect.

### Encryption keys and devices

Four opt-in options let an app manage end-to-end encryption keys and devices.
Each is off by default, and with none set the client is created and started
exactly as before.

```ts
const transport = await createMatrixMessaging(session, chat, {
  // Pass matrix-js-sdk CryptoCallbacks to createClient, for example to supply the secret-storage (recovery) key.
  cryptoCallbacks: {
    getSecretStorageKey: async ({ keys }) => {
      const { keyId, key } = await fetchRecoveryKey(); // the app's own route
      return keys[keyId] ? [keyId, key] : null;
    },
  },
  // One IndexedDB crypto store per person and device, not one per browser.
  cryptoDatabasePrefix: ({ mxid, deviceId }) => `app-chat-${mxid}|${deviceId}`,
  // Called once with the crypto API after the first sync.
  onCrypto: async (crypto, { signal, mxid }) => {
    // Never save one person's key under another's session: stop if this
    // transport was stopped (sign-out, or another person signed in) or the
    // signed-in account is no longer this one.
    const stillMine = () => !signal.aborted && currentMxid() === mxid;
    const { defaultKeyId } = await crypto.getSecretStorageStatus();
    if (!defaultKeyId) {
      await crypto.bootstrapCrossSigning({});
      await crypto.bootstrapSecretStorage({
        // Save the new key where the person can fetch it again, before it is used.
        createSecretStorageKey: async () => {
          const key = await crypto.createRecoveryKeyFromPassphrase();
          if (!stillMine()) throw new Error('signed-in account changed');
          await saveRecoveryKey(mxid, key, { signal }); // the app's own route, bound to this account
          return key;
        },
        setupNewKeyBackup: true,
      });
    } else {
      await crypto.bootstrapCrossSigning({});
      await crypto.loadSessionBackupPrivateKeyFromSecretStorage();
      await crypto.checkKeyBackupAndEnable();
      if (stillMine()) void crypto.restoreKeyBackup();
    }
  },
  // Leave rooms the viewer has left or been banned from out of spaces and threads.
  hideLeftRooms: true,
});
```

The browser check is not enough on its own: the session cookie the save
request carries may already be another person's. The app's save route must
take the account from the verified session and refuse a body naming any other
account:

```ts
// server: POST /api/chat/recovery-key { mxid, keyId, key }
const own = await matrixMxidFor(verifiedSession.webId, bridgeConfig); // the session's own account
if (body.mxid !== own) return res.status(403).json({ error: 'not your account' });
await storeRecoveryKey(verifiedSession.person, body.keyId, body.key); // keyed by the session, never the body
```

- `cryptoCallbacks` goes to `createClient` as given, so the SDK calls it
  whenever it needs the key (for example `getSecretStorageKey`). Without it,
  `createClient` gets no `cryptoCallbacks` key. A stopped client's work still
  in flight may still call it, so answer only for the account that is signed
  in now.
- `cryptoDatabasePrefix` goes to `initRustCrypto({ cryptoDatabasePrefix })`.
  It can be a string, or a function of `{ mxid, deviceId }`. Without it, the
  SDK keeps one store per browser (`matrix-js-sdk`). Then a second account or
  device on that browser fails with "the account in the store doesn't match".
  Name the store from both the MXID and the device id. A Matrix device id is
  unique only within one account, so two people on one browser can have the
  same one. `|` is a safe separator because an MXID cannot contain it, so no
  two accounts produce the same name.
  A prefix that is not a non-empty string rejects `createMatrixMessaging`.
  Without the option, `initRustCrypto()` is called with no arguments.
- `onCrypto` gets the SDK's crypto API (`client.getCrypto()`) once, after the
  first completed sync (`PREPARED`). That is the time to call
  `bootstrapCrossSigning`, `bootstrapSecretStorage`,
  `loadSessionBackupPrivateKeyFromSecretStorage`, `checkKeyBackupAndEnable`
  and `restoreKeyBackup`.
  - Its second argument is `{ signal, mxid, deviceId }`. `stop()` aborts
    `signal`, and the React hook stops the transport on sign-out or when
    another person signs in. A run already under way keeps going until it
    checks the signal, so check `signal.aborted` and the account before saving
    anything.
  - It is not called when encryption failed to start, or after `stop()`.
  - The transport does not wait for it. If it throws or rejects, the error is
    logged and chat carries on.
  - Messages that decrypt once keys arrive show up without a reload.
- `hideLeftRooms` (only `true`) leaves out a room when its state holds the
  viewer's own `m.room.member` event with membership `leave` or `ban`. It
  applies at every projection, so a room disappears once that event arrives,
  and shows again on a new invite or join. Invites, knocks and joined rooms
  still show, and so does a room with no own membership event. The SDK's
  `getMyMembership()` answers `leave` for an unknown membership, but that
  answer is not used.

`useMatrixTransport` takes the same four options and reads them when it
connects. Use the function form of `cryptoDatabasePrefix` there, because the
device is known only once the session route answers.

The crypto types (`MatrixCryptoApi`, `MatrixCryptoCallbacks`,
`MatrixCryptoContext`) are this package's own. They describe the part of the
SDK's API listed above, so the package's type files never import
matrix-js-sdk, which stays an optional peer. The objects at run time are the
SDK's own. For the rest of its API, cast:
`crypto as unknown as CryptoApi` (from `matrix-js-sdk/lib/crypto-api`).

### Messages for every current device

With some homeservers, a message in an encrypted room can be unreadable on a
person's new device. A client learns about other people's new devices from
the homeserver's `device_lists.changed`, and Continuwuity (at least 26.7.1 to
26.11.1) leaves it out when two people come to share an encrypted room again:
only the person who joins last hears about the other. If one of them signed in
on a new device while they shared no room, the other keeps encrypting for the
old device list. The new device then shows "The sender's device has not sent
us the keys", for every message, not just the first. Separately, the SDK
doesn't wait for a device query already in flight, so a message sent just as a
change arrives can miss the new device even on a homeserver that follows the
spec.

`refreshDevicesBeforeSend` makes sure the room key reaches every current
device first:

```ts
const transport = await createMatrixMessaging(session, chat, {
  refreshDevicesBeforeSend: {
    onPending: ({ threadId, pending }) => setSecuring(threadId, pending), // "Securing chat…"
    onSendRefused: ({ threadId, reason, retry }) => showComposerError(threadId, reason, retry),
    onDevicesNotRefreshed: ({ threadId, userIds }) => noteUnreachable(threadId, userIds), // optional
    timeoutMs: 15_000, // the default
  },
});
```

- The first send into an encrypted room in a session, and the first after
  anyone joins or is invited to it, waits while the room is checked. The
  transport asks the homeserver for the members' devices (`/keys/query`) and
  compares them with the devices the SDK's crypto knows. If one is missing,
  it marks the SDK's device lists out of date
  (`CryptoApi.markAllTrackedUsersAsDirty`), has the SDK query them, and waits
  until the SDK knows every listed device. Only then is the message encrypted
  and sent.
- A device the SDK rejects never holds a room up. Examples are a device key
  with a bad self-signature, which one `/keys/upload` can create, or a device
  a hostile homeserver made up. Once the SDK's own refreshed query for those
  people has come back, any device it still lacks is one it rejected. The
  message goes to the devices the SDK accepted, and the rejected one gets
  nothing. The transport never adds or trusts a device itself: its own
  `/keys/query` is used only for the comparison. To tell its queries apart,
  the SDK client is given a `fetchFn` that notes which people each of the
  SDK's `/keys/query` requests covered. That happens only with this option.
  An SDK answer counts only once its whole body has arrived, and the devices
  are then read through the SDK, which waits for it to store them.
- A member whose homeserver can't be reached over federation (listed under
  `failures`) never holds the room up. Nothing about them is waited for. The
  message goes to everyone, and to the devices the SDK already knows for that
  member, as it would without the option. This holds whether the
  transport's own query or the SDK's refreshed answer lists the failure. Each
  such check calls `onDevicesNotRefreshed({ threadId, userIds })`, for
  information only.
- Sends into a room already checked don't wait. Sends made while a room is
  checked wait too, and go out in order.
- While sends wait, `onPending({ threadId, pending: true })` is called, then
  `pending: false` when they go out or are refused. Nothing shows as sent
  before then: the SDK's own pending echo starts only when the message is
  encrypted.
- If the devices aren't confirmed within `timeoutMs` (at most 2^31 − 1 ms;
  larger values are clamped), nothing is sent. The timeout covers only a
  slow or hung answer from the person's own homeserver: its answer counts
  only once its whole body has arrived. A member's unreachable server never
  uses it up.
  `onSendRefused` gets `{ threadId, code: 'unavailable', reason, retry }`,
  once per refused send, and `retry()` checks again and sends. Photos sent
  with `encryptedMedia` are refused through `encryptedMedia.onSendRefused`,
  with the same code and a retry. Without `onSendRefused`, the refusal is
  logged.
- A message is never sent unencrypted. With a relay policy that allows
  direct encrypted sends, the room's encryption and the person's power level
  are checked again after the wait. Rooms without encryption are unchanged,
  and so is everything after `stop()`: a waiting send is dropped without a
  refusal.

`true` turns it on with the defaults. Off (the default), sends are encrypted
for the devices the SDK already knows, as in 3.6.0. `onPending` and
`onSendRefused`, when given, must be functions; anything else rejects
`createMatrixMessaging`. `useMatrixTransport` takes the same option.

### Photos in encrypted rooms

Without options, `sendMedia` into an encrypted room drops the photo, and a
received encrypted photo shows only its file name. With `encryptedMedia`, the
transport sends and shows photos as Matrix encrypted attachments: `m.image`
with an encrypted `file` (AES-256-CTR, `v2`), per the client-server spec. The
app routes every upload through its own server, which can scan it before
anything reaches the homeserver. Only photos (JPEG, PNG, GIF and WebP) go
through the hooks. Message text never does.

```ts
const transport = await createMatrixMessaging(session, chat, {
  encryptedMedia: {
    // The photo is already encrypted on the device. Send the ciphertext, and its key
    // sealed for the scanner, to the app's own route; that server checks it and uploads it.
    // Nothing else goes in: no file name, no person or room ids.
    upload: async ({ ciphertext, file }, { signal }) => {
      const res = await fetch('/api/chat/media/encrypted', {
        method: 'POST',
        body: await sealForScanner(ciphertext, file.key, file.iv), // the app's own envelope
        signal,
      });
      if (!res.ok) return { ok: false, reason: 'This photo was not sent.' };
      const { mxc, receipt } = await res.json();
      return { ok: true, url: mxc, content: { 'org.example.scan_receipt': receipt } };
    },
    // Before a received photo is shown.
    verify: async ({ content, file, ciphertextSha256 }) =>
      (await checkReceipt(content['org.example.scan_receipt'], file, ciphertextSha256))
        ? { ok: true }
        : { ok: false, reason: "This photo couldn't be checked, so it isn't shown." },
    onSendRefused: ({ threadId, reason, retry }) => showComposerError(threadId, reason, retry),
    placeholderText: (status) =>
      status.state === 'loading' ? 'Loading photo…' : status.refusal.reason,
    // status.refusal.retry, when set, is the "Try again" for a received photo.
  },
});
```

**Sending.**

- Photos are sent only end to end encrypted: by this client, with Megolm,
  never through the relay route. With a relay policy (`session.enforcement`),
  that needs `allowDirectEncryptedRooms: true` and the person at the room's
  post level; the SDK must also see the room as encrypted. Otherwise nothing
  is encrypted or uploaded, and `onSendRefused` gets `unsupported`. The check
  runs again after the upload, before the send.
- The photo's dimensions are read from its own header. For a GIF, every
  frame counts, because browsers grow the canvas to fit a frame larger than
  the logical screen. A photo whose header can't be read (for a GIF: an
  unknown or truncated block, no frame, or more than 10 000 frames), or with
  more than `maxPixels` (default 4096 × 4096), is refused as `unsupported`.
- The photo is encrypted on the device with a fresh key and iv.
- `upload` gets the ciphertext, the `file` draft (`key`, `iv`, `hashes.sha256`
  and `v`, with no `url`), and the app's upload object as passed to
  `sendMedia`. Extra fields the app put on that object pass through, for
  example digests of the original file.
- What leaves the device is the app's choice. The upload object holds the
  file name, and the hook's second argument holds the person's ids: keep
  them out of anything sent to a scanner, as in the example, and have the
  app's server drop the request's IP and session before scanning.
- The package doesn't strip EXIF or other metadata (camera, time, GPS) from
  the photo: it encrypts the bytes it is given. To strip it, re-encode the
  photo on the device (for example through a canvas) before `sendMedia`.
- It answers `{ ok: true, url, content? }` with the mxc URL it uploaded the
  ciphertext to. The transport then sends `m.image` with
  `file: { ...draft, url }` and `info`. `content` adds fields to the event,
  for example a scan receipt. It never replaces `msgtype`, `body`, `url`,
  `file`, `info` or relations.
- Every other outcome sends nothing (fail closed) and calls `onSendRefused`
  with `{ threadId, code, reason }`. The outcomes and their codes:
  - `{ ok: false, reason }` from the hook: `refused`, and `reason` is passed
    on.
  - A throw, a rejection, no answer within `timeoutMs` (default 60 s), or
    encryption not ready: `unavailable`.
  - A malformed answer, or an answer without an mxc URL: `invalid`.
  - Not a photo of an allowed type, larger than `maxBytes` (default
    16 MiB) or `maxPixels`, or a room that can't send it end to end:
    `unsupported`.
  - A failed send after the upload: `send-failed`.
- `unavailable` and `send-failed` refusals carry `retry()`, which sends the
  same photo again with a fresh key. The others need a person, not a retry,
  so the app offers its own help path for them.
- The second argument is `{ signal, mxid, deviceId }`. `signal` aborts on
  timeout and on `stop()`. A stopped transport sends nothing and calls no
  hook, including `retry()` after `stop()`.

**Showing.**

- In an encrypted room, only an `m.image` with an encrypted `file` and no
  `url` is shown. An `m.image` or `m.file` with a plain `url` (with or
  without a `file`), or any other attachment, is never shown or downloaded,
  and gets the placeholder with `unsupported`.
- A photo whose `info` declares more than `maxBytes` or `maxPixels` is
  refused before downloading.
- The ciphertext is downloaded with the session's access token, from the
  authenticated media path, falling back to the legacy one. The download
  stops once it passes `maxBytes`, whatever the server's `Content-Length`.
- Its SHA-256 must equal the event's `hashes.sha256`.
- `verify` (optional) is then asked with the event's content, the file and
  the ciphertext's hash. Only `{ ok: true }` lets the photo through.
- The photo is decrypted, and its own header must give no more than
  `maxPixels`, whatever `info` said. It is then shown as an object URL in
  `media.url`.
- Until then, and when any step fails, the message has no `media`. Its text
  is `placeholderText({ state: 'loading' })` or
  `placeholderText({ state: 'refused', refusal })`. Without `placeholderText`
  it is the file name, as before.
- An `unavailable` refusal (a failed or timed-out download, for example)
  carries `refusal.retry()`, which downloads and checks the photo again.
  The other codes have none.
- A redacted photo, or one no longer in the projection, has its object URL
  revoked, and so has every photo on `stop()`.
- `v1` attachments are refused as `invalid`. Their iv's counter half need not
  start at zero, so a file can cross the 64-bit counter wrap, where clients
  disagree on whether the counter carries into the nonce. `v2`, which every
  current client sends, starts at zero; like Element, the transport uses a
  64-bit counter that wraps without carrying.

`encryptedMedia.upload` must be a function, and `verify`, `onSendRefused` and
`placeholderText`, when given, must be functions too: anything else rejects
`createMatrixMessaging`, so a check is never skipped by mistake. Unencrypted
rooms are unchanged. Thumbnails, and files
other than photos, are not sent in encrypted rooms. The attachment helpers
(`encryptAttachment`, `decryptAttachment`) are exported from
`@linked.cm/matrix/attachment` for servers and tests.

## Identity

The Matrix localpart is a stable, opaque, non-PII derivation of the canonical
WebID (trailing slashes and surrounding whitespace removed):
`@p_<26 chars base32(digest)>:<server name>`. Both derivation modes use the same
`p_` prefix, alphabet, and length, so `isSubjectMxid` and the appservice
namespace `@p_.*` hold for both.

Because the derivation is one-way, reverse resolution (room member → subject,
which safety audits need) requires a graph record — that is what
`MatrixIdentityShape` is for. `MatrixRoomBindingShape` records which room
realizes which host entity, along with the tier, audience, and encryption
stamped at provisioning, so an audit can reconstruct a room's audience from
durable data rather than live room state.

A verified host session yields a Matrix session with no second credential: the
backend holds the appservice `as_token` and registers-or-logs-in the caller's
puppet. **The `as_token` never reaches a client** — callers receive only their
own user-scoped access token.

`ensureMatrixSession` is a **privileged server primitive**. It creates a
homeserver login for whatever WebID it is given. Call it only with a WebID the
host has authenticated, or a WebID the host is authorized to provision (for
example the other party of a direct conversation the session user may open).
Never pass a WebID taken from a request body. Do not log the access token it
returns.

```ts
// server-only — webId must already be authenticated or authorized
import { ensureMatrixSession } from '@linked.cm/matrix/backend';

const identity = await ensureMatrixSession(webId, {
  serverName: 'chat.example.org',
  registrationPath: 'infra/matrix/appservice.yaml',
  recordIdentity: (webId, mxid) => mirrorIntoGraph(webId, mxid),
});
```

### ID derivation

`idDerivation` on the backend bridge config chooses how the digest is computed:

- `idDerivation: 'public'` (default) — digest is SHA-256 of the canonical WebID.
  This is unchanged from earlier releases. Anyone who knows a WebID can compute
  its MXID, so the app, appservice, browser, and tests derive the same MXID with
  no lookup. Use it where people's chat ids may be derivable. The root exports
  `localpartForWebId` and `mxidForWebId` are this mode only.
- `idDerivation: 'keyed'` — digest is HMAC-SHA256 with a server-held key. Use it
  where the WebID to Matrix account link must not be computable. Only the server
  derives ids, using `matrixMxidFor(webId, config)` or
  `matrixLocalpartFor(webId, config)` from `@linked.cm/matrix/backend`. Clients
  get their own MXID from the session route (`fetchMatrixSession`). Other
  people's MXIDs come from scoped server routes, or from a mapping a person has
  chosen to publish, so findability becomes something the person chooses.

> **Warning — keyed mode is only as private as the mapping.** The
> `MatrixIdentityShape` mirror (`recordIdentity`) stores exactly the
> WebID → MXID link the key hides. In `keyed` mode:
>
> - the `MatrixIdentity` mirror must be readable only by the person themselves
>   and the server;
> - any server lookup from WebID to MXID (`matrixMxidFor` behind a route) must
>   be authorised and scoped, for example only to people the caller may already
>   contact.
>
> Otherwise anyone can turn the mirror or the route into a WebID → MXID oracle,
> and keyed mode is undone.

In `keyed` mode, supply the key as `idKey` in the backend bridge config or in
the `MATRIX_ID_KEY` environment variable. It must be at least 32 bytes (a string
counts its UTF-8 bytes) with at least 8 distinct byte values, so `'a'.repeat(32)`
or an all-spaces key is refused. A hex key needs at least 64 hex characters to
carry 32 bytes of randomness. A string key with leading or trailing whitespace, such
as a stray newline from a key file, is refused at startup rather than trimmed; a
valid key is used exactly as given. Generate one with
`openssl rand -base64 48` (recommended). Never put the key in client config or the browser
bundle.

Without a valid key in `keyed` mode, `createMatrixSessionHandler` refuses to
construct and `ensureMatrixSession` refuses to run. The handler checks whatever
derivation settings it is given even when `ensureSession` is injected; a host
whose injected wrapper closes over its own config also calls
`assertMatrixIdDerivation(config)` at startup. Set `idDerivation` and `idKey`
either inside `config` or flat on the handler options, never both: flat values
next to `config` are refused at construction. If `MATRIX_ID_KEY` (or `idKey`)
is set while `idDerivation` is not `'keyed'`, ids stay public and one warning
is logged at startup.

Changing the key changes every keyed id. Key rotation is not supported: a
deployment that changes the key must reseed or migrate its Matrix accounts.

```ts
// server-only — with MATRIX_ID_KEY set in the environment
import {
  createMatrixSessionHandler,
  matrixMxidFor,
  type MatrixBridgeConfig,
} from '@linked.cm/matrix/backend';

const config: MatrixBridgeConfig = {
  serverName: 'chat.example.org',
  idDerivation: 'keyed',
  registrationPath: 'infra/matrix/appservice.yaml',
  recordIdentity: (webId, mxid) => mirrorIntoGraph(webId, mxid),
};

const matrixSession = createMatrixSessionHandler({
  resolveWebId: (req) => readVerifiedWebId(req),
  config,
});

// Resolve another person's MXID on the server — only for someone the signed-in
// caller may already contact. Never expose an open WebID → MXID lookup.
async function mxidForContact(callerWebId: string, otherWebId: string) {
  if (!(await mayContact(callerWebId, otherWebId))) return null; // host policy
  return matrixMxidFor(otherWebId, config);
}
```

## Wiring sessions safely

The caller's own session goes through `createMatrixSessionHandler`.
`resolveWebId` is required: it reads the host's verified server session. A
request body that contains a `webId` key at all is `400`
`webid-from-session-only` and does not mint. No session WebID is `401`
`authentication-required`. Display name comes from `resolveDisplayName(req)`
when that option is set, otherwise from a string body `name` (cosmetic only).

```ts
import { createMatrixSessionHandler } from '@linked.cm/matrix/backend';

const matrixSession = createMatrixSessionHandler({
  resolveWebId: (req) => readVerifiedWebId(req),
  resolveDisplayName: (req) => readVerifiedName(req),
  config: {
    serverName: 'chat.example.org',
    registrationPath: 'infra/matrix/appservice.yaml',
    recordIdentity: (webId, mxid) => mirrorIntoGraph(webId, mxid),
  },
});

// Framework-agnostic: Serve registers (req, res) handlers this way.
registerRoute('post', '/api/matrix/session', matrixSession);
```

A host that already wraps the bridge (Serve's `ensureMatrixSession(webId, displayName)`)
passes that wrapper as `ensureSession` instead of `config`. On an Express-style
server, `registerMatrixRoutes(server, { resolveWebId, config, sessionPath })`
mounts `POST /api/matrix/session` by default.

On the client, the session cookie travels with `credentials: 'same-origin'` by
default. A host whose session is a bearer token (a native or Capacitor shell, or
a different API origin) passes it as headers; the body still carries only `name`:

```ts
useMatrixTransport({
  getViewer,
  namespace,
  sessionHeaders: async () => ({
    Authorization: `Bearer ${await getSessionToken()}`,
  }),
  sessionCredentials: 'include', // only when the route is on another origin
});
```

`fetchMatrixSession({ name, sessionRoute, headers, credentials })` takes the same
options directly.

## Ending sessions

Matrix access tokens do not expire. Every call to the session route mints a new
device and token, and each stays valid until it is revoked. The host ends them
with two server primitives from `@linked.cm/matrix/backend`:

| When | Call | What ends |
|---|---|---|
| Sign-out on one browser or app | `revokeMatrixDevice(webId, config, deviceId)` | That device's token. Other devices and their encryption keys are untouched. |
| Removal, freeze, deletion | `revokeMatrixSessions(webId, config)` | Every token, on every device. Their encryption keys go too. |

```ts
// server-only — same config as ensureMatrixSession
import {
  MatrixRevocationError,
  revokeMatrixDevice,
  revokeMatrixSessions,
} from '@linked.cm/matrix/backend';

// Sign-out: deviceId is the one the session route gave this browser.
await revokeMatrixDevice(webId, config, deviceId);

// Freeze: block new sessions first, then revoke.
await blockMatrixSessions(webId); // host: resolveWebId / ensureSession now refuse
await revokeMatrixSessions(webId, config);
```

`deviceId` is `MatrixSessionInfo.deviceId`, which the session route returned to
that browser. Both calls act as the person's own puppet, so a device id the
client reports can only end that person's own device.

**Order for a freeze, removal or deletion.** First make the host refuse new
sessions for the person (its `resolveWebId` or its `ensureSession`). Then
call `revokeMatrixSessions`. Revoking first leaves a gap in which the next
session request mints a fresh token. Within one server process the package
also closes the race with a mint already under way: a mint for the person
that starts during the revocation is refused, and one already in flight is
awaited and revoked again. Other processes are not covered, which is why the
host-side block comes first.

Neither call deactivates the Matrix account or removes the person from rooms.

Failures throw `MatrixRevocationError`, never fail silently, and carry `kind`,
plus `status` and `errcode` when the homeserver answered:

- `not-configured`: no `as_token`;
- `unreachable`: the homeserver could not be reached (`cause` is set);
- `not-found`: the homeserver has no such device or user (`404`, `M_NOT_FOUND`,
  `M_UNKNOWN_DEVICE`), so there is nothing to end;
- `refused`: any other refusal.

Continuwuity answers success when a puppet has no sessions. Other homeservers
may refuse an appservice user that was never registered (`refused`, with
`errcode`).

## Ignores

`setMatrixIgnore(fromWebId, toWebId, on, config)` makes `from` stop (or resume)
seeing `to`'s events, acting as `from` through the appservice on `from`'s
`m.ignored_user_list`; it leaves nothing in `to`'s account data.
`reconcileMatrixIgnores(webId, ignoredWebIds, config)` makes the package's entries
in one person's list exactly the given WebIDs. The host decides whose lists name whom.

```ts
// server-only
import { reconcileMatrixIgnores, type MatrixBridgeConfig } from '@linked.cm/matrix/backend';
import { selectSafetySets } from '@linked.cm/safety';

const config: MatrixBridgeConfig = {
  ...bridgeConfig,
  ignoredWebIdsFor: async (webId) => (await selectSafetySets(webId)).blocked,
};
// On block and unblock, for each person whose list should change:
await reconcileMatrixIgnores(webId, (await selectSafetySets(webId)).blocked, config);
```

- A person's own ignores are kept: an entry already in the list when the package first wants it is theirs. The record keeps the host's target apart from the entries the package added, and an added entry stays the package's until it is seen gone, so any failed call is repaired by the next one and an unblock always lands.
- `no-account` when the person has no Matrix account yet; with `ignoredWebIdsFor`, every `ensureMatrixSession` applies the list before returning the session, or refuses it.
- Relay-locked rooms need `hideIgnoredActors: true` on the client, which hides relayed events by their stamped author; it is client-side.

The homeserver (Continuwuity 26.7.1) then leaves the ignored person's events out of sync, history, `/context` and `/event`, drops their typing and invites, and still sends state events.

Limits:

- Not a secrecy control: the list and the package's record are the person's own account data, which their client can read and edit (at worst they lose their own ignores, never someone else's).
- Server-computed unread counts still include relayed events from an ignored person, unless they were sent as relay identities ([Relay identities](#relay-identities)).
- An ignore the person sets of a counterpart while a package change for that counterpart is unconfirmed may be removed when the block lifts.
- Run these calls from one process, or serialize them per person yourself: the package serializes within a process only. A client write landing in the one round trip between the package's last read and its write can still be lost.
- The record is the person's own account data. Editing it can leave the package unable to lift an entry, in that person's own list only (they can remove it themselves); an unreadable record is rebuilt with a warning.

## Relay identities

Opt-in server-only identities (`@p_r_<26 base32>:<server>`) let homeserver ignore lists hide relayed messages and unread counts in moderated rooms:

- **Backend (`@linked.cm/matrix/backend`):** `sendAsRelayIdentity`, `removeRelayIdentityFromRoom`, `relayMxidFor`, `isRelayIdentityMxid`, `MatrixRelayIdentityError`, and `MatrixBridgeConfig` options `relayIdentities`, `recordRelayIdentity` (required whenever `relayIdentities` is enabled or calling `sendAsRelayIdentity`), and `homeserverTimeoutMs` (default 10 s for relay calls and ignores when `relayIdentities` is on, capped at `2,147,483,647` ms).
- **Client / React / root:** `isRelayIdentityMxid` (root entry), `relayIdentityServer` on `createMatrixMessaging` (`@linked.cm/matrix/client`), `useMatrixTransport` (`@linked.cm/matrix/react`), and `matrixEventActorOf` (`/backend`).
- **Moderated rooms:** `createModeratedRoomPowerLevels` rejects relay identities in `memberUserIds`, `relayUserId`, and `administratorUserIds`, and sets `notifications.room` to `relayLevel`.

See [docs/relay-identities.md](docs/relay-identities.md) for retries, limits, and timeout behavior.

## Non-bypassable controls

A client-side `beforeSend` callback is useful UX, but it is not enforcement: a
modified client can call the homeserver directly. When safety, account
restrictions, or other mandatory controls are active, use the relay enforcement
seam. It has three required layers:

1. Ordinary members have a power level below `events_default`; only the trusted
   relay may create visible timeline events.
2. Every visible event goes through `createMatrixEnforcedSendHandler`, which
   derives identity from the verified host session, runs every control, and
   fails closed before relay dispatch.
3. The session handler attests the active policy. Clients set
   `requireEnforcement`; they refuse to connect if the server cannot prove that
   the relay and room-locking infrastructure are healthy.

```ts
import {
  createMatrixEnforcedSendHandler,
  createMatrixSessionHandler,
  createModeratedRoomPowerLevels,
  matrixEventActorOf,
} from '@linked.cm/matrix/backend';

const policyId = 'community-safety-v1';
const sendRoute = '/api/matrix/send';

registerRoute(
  'post',
  '/api/matrix/session',
  createMatrixSessionHandler({
    resolveWebId: readVerifiedWebId,
    ensureSession,
    enforcement: {
      mode: 'relay',
      policyId,
      sendRoute,
      // Check the relay, mandatory controls, and protected-room provisioning.
      assertActive: () => enforcementHealth.isActive(policyId),
    },
  })
);

registerRoute(
  'post',
  sendRoute,
  createMatrixEnforcedSendHandler({
    resolveWebId: readVerifiedWebId,
    resolveActor: (webId) => verifiedMatrixActorFor(webId),
    // This must also verify that room power levels still lock direct member sends.
    authorize: ({ callerId, roomId }) =>
      authorizeProtectedRoom(callerId, roomId),
    controls: [accountRestrictionControl, messageSafetyControl],
    // Who wrote an existing event, so members can redact or edit only their own.
    resolveEventActor: async ({ roomId, eventId }) =>
      matrixEventActorOf(await relay.fetchEvent(roomId, eventId), {
        relayUserIds: ['@relay:chat.example.org'],
      }),
    dispatch: (event) => relay.send(event),
    onDenied: (event, decision, controlId) =>
      auditDeniedEvent(event, decision, controlId),
  })
);

const powerLevels = createModeratedRoomPowerLevels({
  relayUserId: '@relay:chat.example.org',
  memberUserIds: ['@alice:chat.example.org', '@bob:chat.example.org'],
});
```

```tsx
useMatrixTransport({
  getViewer,
  namespace,
  sessionHeaders,
  requireEnforcement: { policyId: 'community-safety-v1' },
});
```

The enforced route rejects all body identity fields, and any content that
carries the actor field at any depth (for example inside an edit's
`m.new_content`), and stamps its own trusted logical actor. A silent denial returns the same `{ event_id }` response shape as
a dispatched event and never calls the relay. A missing or throwing control is
an explicit failure, never an unscanned send.

The relay redacts and edits with its own power, so the route must also know
who wrote the event being changed. `resolveEventActor` is required (and
`createMatrixEnforcedSendHandler` throws at construction if omitted): it
returns the logical author of an existing event (`matrixEventActorOf` reads it
from the raw event, honouring the stamp only when a relay sent it).
`authorize(event)` runs before `resolveEventActor` so unauthorized callers
receive `403` without probing target event existence or ownership. After
authorization, a redaction or an `m.replace` edit is dispatched only when the
target's author is the caller's own actor; another person's event, an unknown
event, or a redaction without `redacts` is refused (`403 not-event-owner`, or
`400`), and a lookup failure is `503`. Moderators redact other people's events
through `createMatrixModerationHandler`, whose `authorize` is the host's
decision.

The client applies the same rule when it renders: an `m.replace` edit counts
only when it comes from the sender of the event it replaces.

The room power levels are essential. Using only the route or only
`requireEnforcement` is not non-bypassable. Hosts must also keep the relay token
server-side and prevent provisioning of unprotected rooms in a moderated
namespace.

Power levels do not cover everything a member's own token can do, and this
package does not block the rest:

- **Profile changes.** A member can change their own display name and avatar
  at any time. The change is an `m.room.member` event in every room they are
  in, and power levels never stop it. It reaches the room without passing the
  relay's controls. The session route's body `name` sets the display name too,
  unless the host sets `resolveDisplayName`. Hosts that screen what members
  show to each other must screen or replace profile data themselves.
- **Room creation and invites.** The token the session route returns can
  create rooms and invite other puppets. Nothing in the package or the shipped
  `infra/` configuration restricts that, so a host's appservice or homeserver
  configuration must refuse or leave rooms it did not provision. The client
  does not join invites on its own.

For true device-to-device E2EE, the homeserver and relay see only ciphertext and
cannot enforce plaintext content policy. Metadata controls, account freezes,
blocking, rate limits, and user reports still work. A plaintext scanner can be
mandatory only when the moderated room is server-readable or the scanner/relay
is an explicitly disclosed encryption endpoint.

## Homeserver

`infra/` carries a Continuwuity configuration, an appservice registration
template, and the bootstrap scripts. Continuwuity is a Rust homeserver with
embedded RocksDB; it runs as a sibling container to the app and shares only the
identity spine, never a database.

Unlike the code, these files are one deployment's configuration, kept as a
worked example: they name its server (`serve.create.now`), its bot users and
its room aliases. Replace those names before using them.
`infra/gen-registration.sh` writes the registration from
`appservice.example.yaml` with fresh tokens.

## Ontology

The package owns the ontology namespace `https://linked.cm/ont/matrix/` (suggested prefix
`matrix`), declared in `src/data/matrix.ttl`, the only source of terms. `linked generate-ontology`
writes the terms module and `src/ontologies/index.ts` from it (`package.json` `"linkedOntologies"`),
and `linked build` fails when they are stale. The package entry imports the index, which registers
the ontology and its data with `registerOntologies`. Import the terms as a namespace:

```ts
import * as matrix from '@linked.cm/matrix/ontologies/matrix';
import { createNameSpace } from '@_linked/core/utils/NameSpace';

matrix.roomId; // {id: 'https://linked.cm/ont/matrix/roomId'}
const ns = createNameSpace('https://linked.cm/ont/matrix/'); // ns('roomId') — any term, listed or not
```

The package registers no prefix. An app that writes `matrix:` names lists the prefix in its
`linked.app.json` (`linked prefixes` adds the suggested one).

Data stored under any other namespace (an app's own Matrix predicates, or this package's
`https://id.linked.cm/matrix/` before 1.0) is invisible until the app rewrites it to this one;
every term keeps its local name.
