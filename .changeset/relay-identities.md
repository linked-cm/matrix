---
'@linked.cm/matrix': minor
---

Relay identities, opt-in: `sendAsRelayIdentity` and `removeRelayIdentityFromRoom` send in relay-locked rooms as the author's server-only `@p_r_…` account, so ignore lists (`relayIdentities` on the bridge config) hide those events on the homeserver. Clients and `matrixEventActorOf` trust its stamp with `relayIdentityServer`. One change reaches existing calls: every homeserver request now times out (`homeserverTimeoutMs`, default 10 s) as `unreachable`, and ignore and revocation error messages name the failed step; kinds are unchanged. See `docs/relay-identities.md`.
