---
'@linked.cm/matrix': minor
---

Relay identities, opt-in: `sendAsRelayIdentity` sends a relayed event as the author's own server-only Matrix account (`relayMxidFor`, `@p_r_…`), so ignore lists hide it on the homeserver, unread counts included. `relayIdentities` on the bridge config makes ignore lists name both ids; `relayIdentityServer` on `matrixEventActorOf`, `createMatrixMessaging` and `useMatrixTransport` trusts the stamp from a relay identity. `isRelayIdentityMxid` is exported from both entries. `sendAsRelayIdentity` takes a `mayJoin` host check, asked before every invite or join of a relay identity and before any resend after a refused send; `removeRelayIdentityFromRoom` kicks a relay identity and drops its power-levels entry when its person leaves a room. Session, revoke and ignore paths refuse a relay identity. Existing calls are unchanged.
