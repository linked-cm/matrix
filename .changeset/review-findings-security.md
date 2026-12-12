---
'@linked.cm/matrix': minor
---

Security fixes from the access-packages review. Existing hosts keep working unchanged; the new protections on the relay route and token revocation are opt-in.

- **Edits count only from the original sender.** The client projects each event's own content (`getOriginalContent`), not matrix-js-sdk's replacement, and `toMessages` ignores an `m.replace` whose actor-resolved sender is not the sender of the event it replaces. A member can no longer rewrite another member's message, including in relay-locked rooms. The author's own edits still apply and are marked edited.
- **Actor stamps.** The relay route refuses content that carries the actor field at any depth (for example inside `m.new_content`), so nobody can post as someone else.
- **Relay route ownership check.** `createMatrixEnforcedSendHandler` accepts `resolveEventActor`. When set, a relayed redaction or `m.replace` edit is dispatched only when the target's author is the caller's actor (`403 not-event-owner` otherwise, `503` when the lookup fails). The new `matrixEventActorOf` computes an event's logical author the way the client does. Without the option the route behaves as before, and the README now requires `authorize` to check ownership.
- **Token revocation.** New in `@linked.cm/matrix/backend`: `revokeMatrixDevice(webId, config, deviceId)` ends one device (sign-out), and `revokeMatrixSessions(webId, config)` ends every device (removal, freeze, deletion). Both throw a typed `MatrixRevocationError` (`kind`, `status`, `errcode`). Within a process, a session mint racing `revokeMatrixSessions` is refused or revoked again. The README gives the order: block new sessions first, then revoke.
- **Docs.** The README names what moderated-room power levels do not cover (profile changes, room creation and invites) and that `infra/` is a deployment example.
- **Infra.** `infra/gen-registration.sh` reads the template that ships (`appservice.example.yaml`).
