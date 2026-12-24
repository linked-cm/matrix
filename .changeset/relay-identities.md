---
'@linked.cm/matrix': minor
---

Relay identities, opt-in: `sendAsRelayIdentity` sends in relay-locked rooms as the author's server-only `@p_r_…` account (`removeRelayIdentityFromRoom` takes it out of a room), so ignore lists (`relayIdentities` on the bridge config) hide those events on the homeserver. Clients and `matrixEventActorOf` trust its stamp with `relayIdentityServer`. `createModeratedRoomPowerLevels` rejects relay identities in `memberUserIds`. Existing calls time out only when `homeserverTimeoutMs` is set; ignore and revocation error messages now name the failed step; error kinds are unchanged. See `docs/relay-identities.md`.
