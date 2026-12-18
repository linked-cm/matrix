---
'@linked.cm/matrix': minor
---

Relay identities, opt-in: `sendAsRelayIdentity` and `removeRelayIdentityFromRoom` send in relay-locked rooms as the author's server-only `@p_r_…` account, so ignore lists (`relayIdentities` on the bridge config) hide those events on the homeserver. Clients and `matrixEventActorOf` trust its stamp with `relayIdentityServer`, and homeserver requests now time out (`homeserverTimeoutMs`, default 10 s). Existing calls are otherwise unchanged; see `docs/relay-identities.md`.
