---
'@linked.cm/matrix': minor
---

Relay identities, opt-in: `sendAsRelayIdentity` sends a relayed event as the author's own server-only Matrix account (`relayMxidFor`, `@p_r_…`), so ignore lists hide it on the homeserver, unread counts included. `relayIdentities` on the bridge config makes ignore lists name both ids; `relayIdentityServer` on `matrixEventActorOf`, `createMatrixMessaging` and `useMatrixTransport` trusts the stamp from a relay identity. `isRelayIdentityMxid` is exported from both entries. Session, revoke and ignore paths refuse a relay identity. Existing calls are unchanged.
