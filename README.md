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

In a relay-locked room every visible event is sent by the relay bot, so a
person's `m.ignored_user_list` cannot name the people they blocked, and their
events still reach the person and count as unread. Relay identities fix that on
the homeserver. Every part is opt-in; without it nothing changes.

Each person gets a second Matrix account, their relay identity,
`@p_r_<26 base32>:<server>`. Its digest is the same derivation as the main id
(`public` or `keyed`, same key) over `relay:` + the canonical WebID, so the two
can never coincide and the relay identity sits inside the appservice's
exclusive `@p_.*` namespace. It is registered with `inhibit_login` (no device,
no token) and is only ever used by the server, through appservice masquerade.

```ts
// server-only
import {
  isRelayIdentityMxid, // also exported from '@linked.cm/matrix'
  MatrixRelayIdentityError,
  relayMxidFor,
  sendAsRelayIdentity,
  type MatrixBridgeConfig,
} from '@linked.cm/matrix/backend';

const config: MatrixBridgeConfig = { ...bridgeConfig, relayIdentities: true };

// In createMatrixEnforcedSendHandler's dispatch (the event already carries the stamp):
dispatch: async (event) => {
  const { eventId, via } = await sendAsRelayIdentity(
    {
      webId: event.callerId,
      roomId: event.roomId,
      eventType: event.eventType,
      content: event.content,
      txnId: event.transactionId ?? crypto.randomUUID(),
      displayName: event.actor.name,
    },
    config,
    {
      sendLevel: 50, // optional; defaults to the room's events_default
      // Required for hosts with membership or safeguarding rules: asked before
      // the relay identity is ever invited or joined.
      mayJoin: ({ webId, roomId }) => host.mayPostIn(webId, roomId),
    },
  );
  return { eventId };
},

// When the person leaves a room or is removed from it:
await removeRelayIdentityFromRoom(webId, roomId, config, { reason: 'left' });
```

- `relayMxidFor(webId, config): Promise<string>`: the person's relay identity.
- `isRelayIdentityMxid(mxid, serverName): boolean`: the exact shape on that server.
- `mayJoin({ webId, roomId, relayMxid }) => boolean | Promise<boolean>` (option
  of `sendAsRelayIdentity`): the host's membership check. It is asked before
  the levels write and again immediately before the invite and join on a first
  post, and after a send refused (403) on a relay identity that was ready,
  before anything is re-joined or resent. Anything but `true`, or a throw, is
  `forbidden` at step `invite`: nothing is invited, joined or sent. Without
  it the package invites the relay identity whenever it needs to (a kicked
  one comes back on the next post), so a host whose rooms have membership,
  age or safeguarding rules must pass it.
- `removeRelayIdentityFromRoom(webId, roomId, config, { reason? })` returns
  `{ relayMxid, kicked, levelRemoved }`. Call it when the person leaves a room
  or is removed. It kicks the relay identity if it is joined or invited (a ban
  stays), then drops its power-levels entry by read-modify-write with the same
  per-room serialization and read-back as the add. Idempotent: not in the room
  and no entry is success. It waits for a send that is joining the same relay
  identity in that room.
- `sendAsRelayIdentity(input, config, options?)` returns
  `{ eventId, sender, via: 'relay-identity' | 'bot-room-full' | 'bot-original' }`.
  On a person's first post in a room it registers the relay identity (an
  existing account is checked for devices, which are signed out), sets its
  display name (cosmetic; a failure is logged), adds it to the room's power
  levels at the send level by read-modify-write of the current levels (never
  rebuilt: room v12 refuses levels that list the creator; one write per room at
  a time in this process), has the bot invite it and joins it, then sends as it.
  Later posts make one call.
- After its levels write it reads back what the write replaced
  (`unsigned.prev_content`). A levels write that landed in between, from
  another process or a moderator, is put back with the entry added, or put
  back alone when it mutes or locks out the relay identity (up to three
  writes, then `refused`).
- An entry at or below `users_default` is a mute and is never raised; an entry
  above it but below the send level (the send level rose) is raised. Without
  `mayJoin`, a kicked relay identity is invited again on its next post.
- Edits (`m.replace`) and redactions (`eventType: 'm.room.redaction'`,
  `content.redacts`) go as the original's sender: this person's relay identity,
  or the bot for older bot-sent history (`bot-original`). Any other original,
  or a missing one, is `not-own-event`. Who may edit or redact what stays the
  host's check (`resolveEventActor`).
- Every event but a redaction must carry the author stamp
  (`options.actorContentField`, default `cm.linked.actor`); a stamp that is a
  main MXID on this server must be this person's.
- Idempotent per `txnId`: a retry reuses the sender chosen first (remembered
  for the process's last 10,000 sends) and the same transaction id, so the
  homeserver keeps one event. The bot's transaction ids are scoped to the
  author, so two people's bot-sent posts never collapse into one. A redaction
  reads its target first and returns one by the same sender that already
  landed.
- `MatrixRelayIdentityError` (`kind`, `step`, `status`, `errcode`): `invalid`,
  `not-configured`, `unreachable`, `refused`, `forbidden` (banned, muted by an
  entry at or below `users_default`, a locked room, or a send level at or above
  `state_default`), `room-full` (an edit or retry that must stay with the relay
  identity), `not-own-event`. Nothing is sent unless every step before the send
  succeeded; a forbidden relay identity is never replaced by the bot.

With `relayIdentities: true` on the bridge config, `setMatrixIgnore`,
`reconcileMatrixIgnores` and the mint path (`ignoredWebIdsFor`) name each
counterpart's main id and relay identity, with every guarantee of
[Ignores](#ignores). Unblocking always lifts both, so turning the option off
and reconciling leaves no relay identity behind. Continuwuity 26.7.1 then
leaves the relay identity's events out of sync, initial sync and `/messages`
(retroactively) and out of `notification_count`.

Authorship: an event a relay identity sent is its stamped author's, as a bot
event is. Pass the server so the stamp is trusted:

```ts
matrixEventActorOf(event, { relayUserIds: [bot], relayIdentityServer: 'chat.example.org' });
createMatrixMessaging(session, chat, { relayIdentityServer: 'chat.example.org' });
useMatrixTransport({ ...opts, relayIdentityServer: 'chat.example.org' });
```

A stamp from any other sender, or from a relay-identity look-alike on another
server, is not trusted.

The session and revoke paths (`ensureMatrixSession`, `createMatrixSessionHandler`,
`revokeMatrixDevice`, `revokeMatrixSessions`) and the ignore paths never act on
a relay identity, and the session route refuses one returned by an injected
bridge.

Limits:

- Membership is state, which the homeserver does not filter: a person still
  holds the relay identity's join and display name in shared rooms.
- About 600 posters per room. A power-levels event must stay under 65,535 bytes
  including the previous content. Past `relayIdentityUsersLimitBytes` (default
  30000 bytes of `users`), or when the new and previous levels content together
  would come within 4 KB of that limit, a new post goes from the bot, stamped
  (`bot-room-full`, with a warning), and is hidden on the client only
  (`hideIgnoredActors`).
- Older bot-sent history stays hidden on the client only.
- Continuwuity 26.7.1 still delivers a redaction event an ignored relay
  identity sent. It carries no content and names an event the person never
  received; it does not count as unread.
- Idempotency, ordering and caches are per process. A retry of a post whose
  answer was lost, after a restart or more than 10,000 sends later, may go by
  another path (relay identity, then the bot) and land twice; run the relay
  from one process. A levels write that lands between the package's write and
  its read-back of it is not seen.
- `sendLevel` is checked against `state_default` only, not per-type state
  levels in `events`. The package never sends state as a relay identity, and
  nothing else can act as one.
- Continuwuity lets the appservice act as an unregistered namespaced user; the
  package always registers first and checks the id shape.
- In `keyed` mode only the server knows relay identities, so a person's own
  client-side `ignoreAuthor` names the main id only.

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
