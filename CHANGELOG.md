# @linked.cm/matrix

## 3.7.0

### Minor Changes

- [#35](https://github.com/linked-cm/matrix/pull/35) [`51be260`](https://github.com/linked-cm/matrix/commit/51be260fd180a75c4fa1295e9b89a67a1d383494) Thanks [@carlenmy](https://github.com/carlenmy)! - Add an opt-in `refreshDevicesBeforeSend` option to `createMatrixMessaging` and `useMatrixTransport`, so a message in an encrypted room reaches every current device of its members.
  
  Some homeservers (Continuwuity, at least 26.7.1 to 26.11.1) don't tell a client about a person's new device when the two come to share an encrypted room again, and the SDK can encrypt before a device query in flight returns. Messages are then unreadable on the new device. With the option, the first send into an encrypted room in a session, and the first after any join or invite in it, waits until the SDK knows every device the homeserver lists for the room's members, refreshing them with `CryptoApi.markAllTrackedUsersAsDirty` when one is missing. A device the SDK rejects (a bad self-signature, or one a hostile homeserver made up) never holds a room up: once the SDK's own refreshed query has come back, the message goes to the devices it accepted. A member whose server can't be reached over federation never holds it up either: the message goes to the devices already known for them, as without the option, and `onDevicesNotRefreshed` reports it. `onPending` reports the wait ("securing chat…"). After `timeoutMs` (default 15 s, for a slow or hung answer from the person's own homeserver) nothing is sent, and `onSendRefused` gets code `unavailable`, a reason and `retry()` (photos go through `encryptedMedia.onSendRefused`). Messages are never sent unencrypted, and sends into a room already checked don't wait. Without the option, sends are unchanged from 3.6.0.

## 3.6.0

### Minor Changes

- [#33](https://github.com/linked-cm/matrix/pull/33) [`8600614`](https://github.com/linked-cm/matrix/commit/860061474b5a0e7501ac263453dc1af6a05c289a) Thanks [@carlenmy](https://github.com/carlenmy)! - Add an opt-in `encryptedMedia` option to `createMatrixMessaging` and `useMatrixTransport` for photos in encrypted rooms. The transport sends and shows Matrix encrypted attachments (`m.image` with an encrypted `file`, AES-256-CTR `v2`, per the spec):
  
  - **Send.** The photo is encrypted on the device, and the app's `upload` hook gets only the ciphertext. The hook routes it through the app's own server (for example to scan it) and answers with the mxc URL it uploaded to. Any other outcome sends nothing (fail closed) and calls `onSendRefused` with a code and a reason the app can show.
  - **Send end to end only.** Photos go out only through this client's Megolm encryption, never the relay route; a room that can't send them that way refuses with `unsupported`.
  - **Show.** In an encrypted room, only an `m.image` with an encrypted `file` and no `url` is shown. The ciphertext is downloaded with the session's token (capped at `maxBytes` while streaming), checked against the event's hash and the app's optional `verify` hook, decrypted, size-checked against `maxPixels`, and shown as an object URL, revoked on redaction and `stop()`. Until then, or on any failure, `placeholderText` is shown.
  - **Retry.** `unavailable` and `send-failed` refusals carry `retry()`.
  
  Only photos go through the hooks, never message text. The attachment helpers are exported from `@linked.cm/matrix/attachment`. Without the option, encrypted rooms drop photos and show received ones by file name, exactly as in 3.5.0.

## 3.5.0

### Minor Changes

- [#31](https://github.com/linked-cm/matrix/pull/31) [`149ef38`](https://github.com/linked-cm/matrix/commit/149ef38d39d9d9a81b3a1aa46465a0b16fd4527c) Thanks [@carlenmy](https://github.com/carlenmy)! - Add four opt-in options to `createMatrixMessaging` and `useMatrixTransport` for apps that manage encryption keys and devices:
  
  - `cryptoCallbacks`: passed to `createClient`, for example `getSecretStorageKey`.
  - `cryptoDatabasePrefix`: a crypto store per person and device, passed to `initRustCrypto`.
  - `onCrypto`: called once with the SDK's crypto API and `{ signal, mxid, deviceId }` after the first sync, to bootstrap cross-signing, secret storage and key backup. `signal` aborts when the transport stops.
  - `hideLeftRooms`: leaves rooms out of spaces and threads when their own membership event is `leave` or `ban`.
  
  The crypto types are the package's own structural types, so its type files still never import matrix-js-sdk. With none of the options set, the client is created, started and projected exactly as in 3.4.0.

## 3.4.0

### Minor Changes

- [#29](https://github.com/linked-cm/matrix/pull/29) [`88945df`](https://github.com/linked-cm/matrix/commit/88945dfe0c0b22da25d7c510cfad454c2970c803) Thanks [@carlenmy](https://github.com/carlenmy)! - Add an opt-in `disableVoip` option to `createMatrixMessaging` and `useMatrixTransport` for apps without voice or video calls. It passes matrix-js-sdk's `disableVoip: true` to `createClient`, so the client never polls `/voip/turnServer` (a homeserver without TURN answers 404 and the SDK logs "Failed to get TURN URIs" every 10 minutes). Left out, the client is created exactly as before.

## 3.3.1

### Patch Changes

- [#27](https://github.com/linked-cm/matrix/pull/27) [`4e67019`](https://github.com/linked-cm/matrix/commit/4e6701903cd9cb6b05ccf4325d504cbcd8d284d8) Thanks [@carlenmy](https://github.com/carlenmy)! - Harden relay identities, ignore handling, session checks, and client authorship:
  
  - Propagate body-read timeouts and network failures from `hs()`, fail closed on non-JSON responses in `membershipOf` and `/register`, and clamp `homeserverTimeoutMs` above `2,147,483,647` ms instead of resetting it.
  - Snapshot `input.content` once via JSON round-trip in `sendAsRelayIdentity` and preserve own `__proto__` keys in `canonicalJson()`, preventing `toJSON()` and post-await mutation bypasses.
  - Serialize `ensureRegistered()` per `(serverName, ra)`, log out unconditionally when `/register` returns an `access_token`, and move `ensureDisplayName()` after `askMayJoin()`.
  - Enforce ban, mute, lock, and `mayJoin` on `bot-original` edits/redactions, reject state events and cross-room targets on edit/redaction lookups, expand `levelNeed` ceiling checks for explicit state/invite/notifications levels, and handle concurrent `parseLevels` errors and `413 M_TOO_LARGE` cleanly.
  - Fall back to `owned` when `cm.linked.managed_ignores` has corrupted `target`/`users`, reject `ignored_users: null`, time out `ignoredWebIdsFor` and `ensureMatrixSession` cleanup calls (falling back to `/logout` if `device_id` is absent), and guard `managedIgnoresAccountDataType` against colliding with `m.ignored_user_list`.
  - Validate `missingRelayRecorder` and reject mixed flat relay options in `createMatrixSessionHandler` even when `ensureSession` is injected, normalize RA MXID checks, and skip `/logout` on blank tokens.
  - Fix `hideIgnoredActors` for RA-only ignores and WebID-stamped bot-fallback events, honor `session.enforcement.actorContentField` in `createMatrixMessaging`, tighten `createModeratedRoomPowerLevels` (`notifications.room`, safe integers, RA refusal in all roles), validate `actorContentField`/`transactionId`/`roomId` in `createMatrixEnforcedSendHandler`, and harden `actorStampOf`, `isTrustedRelaySender`, `canonicalWebId`, `isSubjectMxid`, and `serverName` checks.
  - Include `docs/relay-identities.md` in the published package tarball and update README/AGENTS/docs to match behavior.
  - Fix follow-up red-team findings: JSON-snapshot and re-validate enforced send payloads (removing `structuredClone` and browser `node:` transitive import), harden `canonicalWebId` / `isValidServerName` / `hideIgnoredActors`, make `canonicalJson` iterative, domain-separate `botTxnId`, tighten `inFlight` coalescing, restore-write `413` handling, `parseLevels` race guard, `levelNeed` ceilings and in-place raises, `needsLogout` tracking on `M_USER_IN_USE` + non-2xx leaks, `HostTimeoutError` discrimination in `ignores.ts`, corrupted omitted-`users` detection, flat ignore options rejection and log sanitization in `routes.ts`, and `createModeratedRoomPowerLevels` `stateLevel > memberLevel`.

## 3.3.0

### Minor Changes

- [#25](https://github.com/linked-cm/matrix/pull/25) [`0a2fa42`](https://github.com/linked-cm/matrix/commit/0a2fa42de6c1bb97a7c050741cdc40c3d5073c0c) Thanks [@carlenmy](https://github.com/carlenmy)! - Relay identities, opt-in: `sendAsRelayIdentity` sends in relay-locked rooms as the author's server-only `@p_r_…` account (`removeRelayIdentityFromRoom` takes it out of a room), so ignore lists (`relayIdentities` on the bridge config) hide those events on the homeserver. Clients and `matrixEventActorOf` trust its stamp with `relayIdentityServer`. `createModeratedRoomPowerLevels` rejects relay identities in `memberUserIds`. Existing calls time out only when `homeserverTimeoutMs` is set; ignore and revocation error messages now name the failed step; error kinds are unchanged. See `docs/relay-identities.md`.

## 3.2.0

### Minor Changes

- [#23](https://github.com/linked-cm/matrix/pull/23) [`8fbeda1`](https://github.com/linked-cm/matrix/commit/8fbeda1aaa8aa628b192f68cdd29780de1b2c525) Thanks [@carlenmy](https://github.com/carlenmy)! - Add `setMatrixIgnore` and `reconcileMatrixIgnores` (backend), the bridge option `ignoredWebIdsFor` and the client option `hideIgnoredActors`. They manage `m.ignored_user_list` and keep a person's own ignores. Existing calls behave as before.

## 3.1.0

### Minor Changes

- [#21](https://github.com/linked-cm/matrix/pull/21) [`d579582`](https://github.com/linked-cm/matrix/commit/d579582548e738bf3fdc83c87c8291ca9b463c33) Thanks [@carlenmy](https://github.com/carlenmy)! - Add `allowDirectEncryptedRooms` flag to `MatrixEnforcementSession` so encrypted rooms send and redact directly via E2EE while unencrypted rooms remain strictly relay-locked.

## 3.0.0

### Major Changes

- [#19](https://github.com/linked-cm/matrix/pull/19) [`a783532`](https://github.com/linked-cm/matrix/commit/a7835328058ed447cc6135ef9c79465ef299143a) Thanks [@carlenmy](https://github.com/carlenmy)! - Security review fixes (breaking: `resolveEventActor` is now required):
  
  - **Breaking:** `createMatrixEnforcedSendHandler` now requires `resolveEventActor` and throws at construction if omitted, preventing unverified relayed redactions and `m.replace` edits.
  - **Authorization ordering:** `authorize(event)` now runs before `resolveEventActor` so unauthorized callers receive `403` without probing target event existence or ownership.
  - **Session revocation race:** `revokeMatrixSessions` no longer skips revoking a raced `/register` when the initial `/devices` lookup returns `404`.
  - **Bundled edits:** `toMessages` now applies server-bundled `m.replace` edits outside the live timeline when the bundled edit's actor-resolved sender matches the target event's actor.

## 2.2.0

### Minor Changes

- [#17](https://github.com/linked-cm/matrix/pull/17) [`34b1360`](https://github.com/linked-cm/matrix/commit/34b1360451e9c2717f3ca7b4db7396c009683300) Thanks [@carlenmy](https://github.com/carlenmy)! - Security fixes from the access-packages review. Existing hosts keep working unchanged; the new protections on the relay route and token revocation are opt-in.
  
  - **Edits count only from the original sender.** The client projects each event's own content (`getOriginalContent`), not matrix-js-sdk's replacement, and `toMessages` ignores an `m.replace` whose actor-resolved sender is not the sender of the event it replaces. A member can no longer rewrite another member's message, including in relay-locked rooms. The author's own edits still apply and are marked edited.
  - **Actor stamps.** The relay route refuses content that carries the actor field at any depth (for example inside `m.new_content`), so nobody can post as someone else.
  - **Relay route ownership check.** `createMatrixEnforcedSendHandler` accepts `resolveEventActor`. When set, a relayed redaction or `m.replace` edit is dispatched only when the target's author is the caller's actor (`403 not-event-owner` otherwise, `503` when the lookup fails). The new `matrixEventActorOf` computes an event's logical author the way the client does. Without the option the route behaves as before, and the README now requires `authorize` to check ownership.
  - **Token revocation.** New in `@linked.cm/matrix/backend`: `revokeMatrixDevice(webId, config, deviceId)` ends one device (sign-out), and `revokeMatrixSessions(webId, config)` ends every device (removal, freeze, deletion). Both throw a typed `MatrixRevocationError` (`kind`, `status`, `errcode`). Within a process, a session mint racing `revokeMatrixSessions` is refused or revoked again. The README gives the order: block new sessions first, then revoke.
  - **Docs.** The README names what moderated-room power levels do not cover (profile changes, room creation and invites) and that `infra/` is a deployment example.
  - **Infra.** `infra/gen-registration.sh` reads the template that ships (`appservice.example.yaml`).

## 2.1.0

### Minor Changes

- [#15](https://github.com/linked-cm/matrix/pull/15) [`2e44747`](https://github.com/linked-cm/matrix/commit/2e4474732307ca278660abdb25eeef8f974039c9) Thanks [@carlenmy](https://github.com/carlenmy)! - Add a `keyed` MXID derivation option. `idDerivation: 'public'` stays the default and derives byte-identical ids to earlier releases. `idDerivation: 'keyed'` derives the localpart with HMAC-SHA256 under a server-held key (`idKey` in the bridge config or `MATRIX_ID_KEY`, at least 32 bytes; a string key with leading or trailing whitespace is refused, never trimmed), keeping the `p_` prefix, alphabet and length, so `isSubjectMxid` and the `@p_.*` namespace are unchanged. In keyed mode only the server derives ids (`matrixMxidFor` / `matrixLocalpartFor` from `@linked.cm/matrix/backend`); the session handler and `ensureMatrixSession` refuse to run without a valid key, and `assertMatrixIdDerivation` validates config at startup. Changing the key changes every keyed id; rotation is not supported. Keys with fewer than 8 distinct byte values are refused; flat `idDerivation`/`idKey` next to `config` is refused at construction; the session handler validates the derivation even when `ensureSession` is injected; and a key set while the mode is not keyed logs one startup warning. In keyed mode the `MatrixIdentity` mirror and any WebID→MXID lookup must be private to the person and the server, or scoped by the host, or keyed mode is undone.

## 2.0.0

### Major Changes

- [#13](https://github.com/linked-cm/matrix/pull/13) [`6da505e`](https://github.com/linked-cm/matrix/commit/6da505ee08294cff3f65b109dd3254c78219697a) Thanks [@carlenmy](https://github.com/carlenmy)! - Support Linked Core 3. Requires `@_linked/core` ^3.0.0, `@_linked/xsd` ^2.0.0 and
  `@linked.cm/messaging` ^0.4.0. 1.x remains for core 2.
  
  Removed:
  
  - `ontologies/matrix.data` (`ns`, `dataFiles`, `loadData`, `_ontologyResource`). Use the terms, or
    `createNameSpace('https://linked.cm/ont/matrix/')` from `@_linked/core/utils/NameSpace`; the data
    is read through `getRegisteredOntologies()`.
  - `ontologies/matrix.register`. `ontologies/index` registers the ontology; the package entry and
    `shapes/index` import it.
  - `linkedOntology` from the root and `./package` (now `registerOntologies`).
  - The package no longer registers the `matrix` prefix. The app's `linked.app.json` lists it;
    `linked prefixes` adds it from the ontology's vann data.
  
  Terms, namespace, term and shape IRIs, the MXID derivation and every other export are unchanged.
  Terms are plain `{id}` objects with the same IRIs.

## 1.0.0

### Major Changes

- [#11](https://github.com/linked-cm/matrix/pull/11) [`f678b40`](https://github.com/linked-cm/matrix/commit/f678b407fe77d21aea104d389da0aa2d25d75bc3) Thanks [@flyon](https://github.com/flyon)! - The ontology moves to `https://linked.cm/ont/matrix/` and ships as Turtle with generated
  accessor modules.
  
  - **New namespace.** Terms move from `https://id.linked.cm/matrix/` to
    `https://linked.cm/ont/matrix/` (prefix `matrix`); every term keeps its local name. Stored
    identities and room bindings are invisible to this release until the app rewrites that
    namespace (predicates and `rdf:type` objects) to the new one.
  - **Generated accessor modules.** `src/data/matrix.ttl` is the only source of terms;
    `linked generate-ontology` writes `ontologies/matrix` (one named export per term),
    `ontologies/matrix.data` (`ns`, `dataFiles`, `loadData`, `_ontologyResource`) and
    `ontologies/matrix.register`. Import the terms as a namespace:
    `import * as matrix from '@linked.cm/matrix/ontologies/matrix'`.
  - **Property groups are terms.** The shapes' `sh:group` values were bare strings (`'identity'`,
    `'binding'`, `'policy'`), which the shapes Turtle wrote as relative IRIs and shape sync refused.
    They are now `sh:PropertyGroup` terms of the ontology (`matrix:identityGroup`,
    `matrix:bindingGroup`, `matrix:policyGroup`, each with a label, comment and `sh:order`),
    exported from `ontologies/matrix`.
  - **Removed:** the root's `mx` namespace object (import `ontologies/matrix` instead), `_self`
    (now `_ontologyResource` in `ontologies/matrix.data`), `legacyNs`, `ns`/`dataFiles`/`loadData`
    from `ontologies/matrix` (now in `ontologies/matrix.data`), and
    `scripts/migrate-namespace.mjs` (the package no longer ships `scripts/`).
  - The build ships `lib/esm/data/matrix.ttl` and `shapes.ttl`.
  - Requires `@_linked/core` ^2.46.0 and `@_linked/xsd` ^1.4.4; built with `@_linked/cli` ^1.61.0.

## 0.3.1

### Patch Changes

- [#8](https://github.com/linked-cm/matrix/pull/8) [`dbd3b6d`](https://github.com/linked-cm/matrix/commit/dbd3b6de97253394850e024db6938a9100a0f493) Thanks [@flyon](https://github.com/flyon)! - Depend on `@linked.cm/messaging` ^0.3.0. Under 0.x, `^0.2.0` excluded 0.3.0, so matrix was held on the older messaging.

## 0.3.0

### Minor Changes

- [#1](https://github.com/linked-cm/matrix/pull/1) [`1a4ac2c`](https://github.com/linked-cm/matrix/commit/1a4ac2c9193500fba0273caa61a5ecab79ddabfa) Thanks [@carlenmy](https://github.com/carlenmy)! - Add a fail-closed relay enforcement seam for hosts with mandatory safety or
  policy controls. Server-issued sessions can attest an active policy, clients can
  require it, moderated room power levels prevent direct member events, and a
  framework-neutral controlled-send handler derives identity from the verified
  session before authorization, control evaluation, logical-author stamping, and
  relay dispatch.

- [#1](https://github.com/linked-cm/matrix/pull/1) [`f5a52c2`](https://github.com/linked-cm/matrix/commit/f5a52c2cc44fc8ea8ad238ce55ee2ef6e0ecb167) Thanks [@carlenmy](https://github.com/carlenmy)! - Add Matrix-native event reporting and one-way ignore actions plus a verified-session,
  host-authorized appservice moderation handler.

## 0.2.0

### Minor Changes

- [`a33e7b1`](https://github.com/linked-cm/matrix/commit/a33e7b169f1f6ab35c72c0d6c2186b4f360c2754) Thanks [@carlenmy](https://github.com/carlenmy)! - Break the session API so a caller-supplied WebID can no longer mint a Matrix login.
  
  `fetchMatrixSession` now takes `{ name?, sessionRoute?, headers?, credentials? }` and posts `{ name }` only; `headers` (or `useMatrixTransport`'s `sessionHeaders`) carries a host session token when cookies are not available. Mount `createMatrixSessionHandler({ resolveWebId, config | ensureSession })` (or `registerMatrixRoutes`) so the WebID comes from the host's verified server session. A body `webId` is `400 webid-from-session-only`; a missing session is `401 authentication-required`. `ensureMatrixSession` stays a privileged server primitive: call it only with a WebID the host has authenticated or is authorized to provision.
  
  Room projection now carries a host audience key verbatim instead of keeping only `18+`.
