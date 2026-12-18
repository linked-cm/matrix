---
'@linked.cm/matrix': minor
---

Relay identities, opt-in: `sendAsRelayIdentity` sends a relayed event as the author's server-only Matrix account (`relayMxidFor`, `@p_r_…`), so ignore lists hide it on the homeserver, unread counts included. It requires a `mayJoin` host check before any invite or join of a relay identity, and records the relay identity for the host (`recordIdentity`, WebID account data). `removeRelayIdentityFromRoom` takes it out of a room. `relayIdentities` on the bridge config makes ignore lists name both ids; `relayIdentityServer` on `matrixEventActorOf`, `createMatrixMessaging` and `useMatrixTransport` trusts the stamp from a relay identity. `isRelayIdentityMxid` is exported from both entries. Existing calls are unchanged. See `docs/relay-identities.md`.
