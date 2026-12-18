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
Session, revoke and ignore paths take WebIDs and derive main ids only; the
session route also refuses a relay identity returned by an injected bridge.

## Sending

On a person's first post in a room, `sendAsRelayIdentity`:

1. registers the relay identity, writes the WebID account data on it
   (`webIdAccountDataType`, as on main accounts) and calls
   `config.recordIdentity(webId, relayMxid)`, so the host can map it back. A
   failure here stops everything.
2. reads its membership. A ban is `forbidden`. Unless it is joined, the host's
   `mayJoin` is asked, once.
3. gives it the send level by read-modify-write of the current power levels.
   Levels are never rebuilt (room v12 refuses a levels event that lists the
   creator), one write per room at a time in this process. Each write is read
   back through `unsigned.prev_content`: a write from elsewhere that landed in
   between, such as a moderator's mute, is put back, with the entry added only
   if it still allows one (three writes at most, then `refused`).
4. has the bot invite it and joins it by masquerade, then sends as it.

Later posts make one call. If one is refused (403), the cached state is
dropped, `mayJoin` is asked again, and only then is anything re-joined or
resent, so a person removed while their post is in flight stays out.

Levels: an entry at or below `users_default` is a mute and is never raised.
An entry above it but below a risen send level is raised. A send level at or
above `state_default` is refused. Per-type state levels in `events` are not
checked: the package never sends state as a relay identity, and nothing else
can act as one.

Edits and redactions go as the original's sender: the person's relay identity,
or the bot for older bot-sent events (`bot-original`). Any other sender is
`not-own-event`. Who may edit what stays the host's check (`resolveEventActor`).

The author stamp must name the caller: their WebID or their main id.

## Retries

The sender is fixed before the send and remembered per `txnId` (the process's
last 10,000 sends), so a retry never switches between the relay identity and
the bot. Continuwuity deduplicates masqueraded send txnIds per sender, even
concurrent ones, so a retried send lands once. The bot's txnIds are scoped to
the author. Redactions are not deduplicated by the homeserver. A redaction
therefore reads its target first and returns a redaction by the same sender
that already landed, and concurrent calls with one txnId share one attempt.

## Leaving a room

`removeRelayIdentityFromRoom` kicks the relay identity (a ban stays) and drops
its levels entry, with the same serialization and read-back. It is
idempotent, and it waits for a send that is joining the relay identity to that
room. Call it when the person leaves or is removed.

## Ignores and authorship

With `relayIdentities: true` on the bridge config, `setMatrixIgnore`,
`reconcileMatrixIgnores` and `ignoredWebIdsFor` name each counterpart's main id
and relay identity, with every guarantee of the ignore paths. An unblock always
lifts both, so turning the option off and reconciling leaves nothing behind.

Clients and the backend trust the stamp on a relay identity's event only when
given `relayIdentityServer` (`createMatrixMessaging`, `useMatrixTransport`,
`matrixEventActorOf`), and only for the exact shape on that server.

## Limits

- Membership is state, which the homeserver does not filter. A person still
  holds the relay identity's join and display name in shared rooms.
- About 600 posters per room. A power-levels event must stay under 65,535 bytes
  including the previous content. Past 30,000 bytes of `users`, or within 4 KB
  of the event limit, a new post goes from the bot, stamped (`bot-room-full`,
  with a warning), and is hidden on the client only (`hideIgnoredActors`).
- Older bot-sent history stays hidden on the client only.
- Continuwuity still delivers an ignored relay identity's redaction events. They
  have no content and name events the person never received, and they are not
  unread.
- Caches, ordering and retry memory are per process; run the relay from one
  process. After a restart, or 10,000 sends later, a retry of a post whose
  answer was lost may go by the other sender and land twice. A levels write
  that lands between the package's write and its read-back is not seen.
- In `keyed` mode only the server knows relay identities, so a person's own
  client-side `ignoreAuthor` names the main id only.
