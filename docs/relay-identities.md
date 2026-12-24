# Relay identities

In a relay-locked room the relay bot sends every visible event, so a person's
`m.ignored_user_list` cannot name the people they blocked: those events still
reach them and count as unread. A relay identity is a second, server-only
Matrix account per person. The relay sends as it, so ignore lists that name it
let the homeserver drop those events. On Continuwuity 26.7.1 they leave sync,
initial sync and `/messages` (retroactively) and `notification_count`.

## The id

`@p_r_<26 base32>:<server>`, from the same derivation as the main id
(`public` SHA-256 or `keyed` HMAC, same key) over `relay:` + the canonical
WebID. A canonical WebID starts with `http`, so no main-id input equals a
relay input, and base32 has no `_`, so no main id has the relay shape. It sits
in the appservice's exclusive `@p_.*` namespace. Changing the label, the
prefix or the key re-keys every relay identity (see AGENTS.md).

It is registered with `inhibit_login`. If the homeserver issued a login anyway,
or the account already exists, its devices are signed out before it is used.
Session and revoke paths take WebIDs and derive main ids only. If an injected
bridge hands the session route a relay identity, the route ends that login
(`/logout` with its token) before refusing it.

## Sending

```ts
// In createMatrixEnforcedSendHandler's dispatch (the event already carries the stamp):
dispatch: async (event) => {
  const { eventId } = await sendAsRelayIdentity(
    {
      webId: event.callerId,
      roomId: event.roomId,
      eventType: event.eventType,
      content: event.content,
      txnId: event.transactionId!, // required by sendAsRelayIdentity (`transactionId` is optional on enforced send unless your host requires or mints it)
      displayName: event.actor.name,
    },
    { ...bridgeConfig, relayIdentities: true, recordRelayIdentity: host.recordRelayIdentity },
    { mayJoin: ({ webId, roomId }) => host.mayPostIn(webId, roomId) },
  );
  return { eventId };
},
```

On a person's first post in a room, `sendAsRelayIdentity`:

1. registers the relay identity, writes the WebID account data on it
   (`webIdAccountDataType`, as on main accounts) and calls
   `config.recordRelayIdentity(webId, relayMxid)`, so the host can map it back.
   That recorder is separate from `recordIdentity`, so a host keeping one
   Matrix id per WebID never has its main id replaced. It is required (by
   `sendAsRelayIdentity`, the ignore paths, and `createMatrixSessionHandler`
   when `relayIdentities` is on, including when `ensureSession` is injected) and
   fatal: a relay identity the host cannot resolve would be an unknown member
   of its rooms, outside its membership and age rules. `recordIdentity` stays
   non-fatal for main ids, where a mirror hiccup must not block a login.
2. reads its membership. A ban is `forbidden`. Unless it is joined, the host's
   `mayJoin` is asked, once.
3. gives it the send level by read-modify-write of the current power levels,
   never rebuilt (room v12 refuses levels that list the creator), one write
   per room at a time in this process. A write from elsewhere that landed in
   between is merged back, key by key (see Limits).
4. has the bot invite it and joins it by masquerade, then sends as it.

Later posts make one call. If one is refused (403), the cached state is
dropped, `mayJoin` is asked again, and only then is anything re-joined or
resent, so a person removed while their post is in flight stays out.

Levels: an entry at or below `users_default` is a mute and is never raised.
An entry above it but below a risen send level is raised. A send level at or
above the lowest of `state_default`, `redact`, `kick`, `ban`, explicit
`events` levels for sensitive state events (including `m.room.power_levels`,
`m.room.join_rules`, `m.room.member`, `m.room.encryption`, `m.room.tombstone`,
`m.room.history_visibility`, `m.room.server_acl`, `m.room.guest_access`,
`m.room.name`, `m.room.topic`, `m.room.avatar`, `m.room.canonical_alias`,
`m.room.pinned_events`, `m.room.third_party_invite`, `m.space.child`,
`m.policy.rule.user`, `m.policy.rule.room`, `m.policy.rule.server`), explicit
`invite` above `max(0, users_default)`, or explicit `notifications.room` is
refused.

Edits and redactions go as the original's sender: the person's relay identity,
or the bot for older bot-sent events whose stamp names the caller
(`bot-original`). Anything else is `not-own-event`. Who may edit what stays the host's check (`resolveEventActor`).

The author stamp must name the caller: their WebID or their main id.

## Retries

A `txnId` is bound to its event (`eventType`, edit/redaction target, and
canonicalized `content`): reusing it for another event is `invalid`. A
retry keeps the sender chosen first, and the homeserver deduplicates
masqueraded sends per sender, so it lands once. Redactions are not
deduplicated, so a redaction first checks whether its target is already
redacted. Relay-identity requests, the host's `mayJoin`, `recordRelayIdentity`, and
`ignoredWebIdsFor`, the session route's logout of a refused relay identity, and
ignore calls (plus session cleanup) with `relayIdentities` on time out after
`homeserverTimeoutMs` (default 10 s; values above 2,147,483,647 ms are capped
at 2,147,483,647 ms; non-positive, fractional, or non-finite values fall back
to 10 s); non-timeout errors thrown or rejected by `ignoredWebIdsFor` propagate
unchanged; other main-account calls time out only when it is set.

## Leaving a room

`removeRelayIdentityFromRoom` kicks the relay identity (a ban stays) and drops
its levels entry, with the same serialization and read-back. A mute (an entry
at or below `users_default`) is kept, so a later join cannot lift it. It is
idempotent, and it waits for a send that is joining the relay identity to that
room. Call it when the person leaves or is removed, once `mayJoin` returns false
for them, so a send in flight cannot re-join.

## Ignores and authorship

With `relayIdentities: true` on the bridge config, `setMatrixIgnore`,
`reconcileMatrixIgnores`, and `ensureMatrixSession` (with `ignoredWebIdsFor`)
name each counterpart's main id and relay identity, with every guarantee of the
ignore paths. An unblock always lifts both. With the option off, a relay id
already named for someone still blocked stays named.

Clients and the backend trust the stamp on a relay identity's event only when
given `relayIdentityServer` (`createMatrixMessaging`, `useMatrixTransport`,
`matrixEventActorOf`), and only for the exact shape on that server.
`createModeratedRoomPowerLevels` rejects relay identities in `memberUserIds`,
`relayUserId`, and `administratorUserIds`, and sets `notifications.room` to the
relay level. `isRelayIdentityMxid` is exported from both the root entry and
`@linked.cm/matrix/backend`.

## Limits

- Membership is state, which the homeserver does not filter. A person still
  holds the relay identity's join and display name in shared rooms.
- About 550–600 posters per room (depends on `serverName` length; 555 on a
  16-char domain; longer domains lower the 30,000-byte `users` cap). A
  power-levels event must stay under 65,535 bytes including the previous
  content. Past 30,000 bytes of `users`, or within 4 KB of the event limit, a
  new post goes from the bot, stamped (`bot-room-full`, with a warning), and is
  hidden on the client only (`hideIgnoredActors`). Hosts running `keyed` mode
  should stamp main MXIDs (not raw WebIDs) on `cm.linked.actor` so
  `hideIgnoredActors` can match bot-fallback and older history client-side
  without the HMAC key.
- Older bot-sent history stays hidden on the client only.
- Continuwuity still delivers an ignored relay identity's redaction events. They
  have no content and name events the person never received, and they are not
  unread.
- Caches, ordering and retry memory are per process; run the relay from one
  process. After a restart, or 10,000 distinct `txnId` keys later, a retry of a
  post whose answer was lost may go by the other sender and land twice, and a
  retried redaction of an older bot-sent post that already landed is
  `not-own-event` (the redacted content no longer shows its author).
- After three colliding writes, a fourth write restores the last replaced
  levels without this change and the call fails `refused`; if that restore
  also collides, the levels that could not be written back are logged.
- A person's own client-side `ignoreAuthor` names the main id only (in both
  `public` and `keyed` modes); use server-side `setMatrixIgnore` /
  `reconcileMatrixIgnores` with `relayIdentities: true` to ignore both.
- `relayIdentityServer` is safe only while the appservice namespace `@p_.*` is
  `exclusive: true`, so nobody else can register a relay-shaped id.
