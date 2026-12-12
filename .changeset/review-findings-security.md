---
'@linked.cm/matrix': minor
---

Security fixes from the access-packages review. Existing hosts keep working unchanged; the new protections on the relay route and token revocation are opt-in.

- **Edits count only from the original sender.** `toMessages` ignores an `m.replace` whose (actor-resolved) sender is not the sender of the event it replaces, so a member can no longer rewrite another member's message. The author's own edits work as before.
- **Relay route ownership check.** `createMatrixEnforcedSendHandler` accepts `resolveEventActor`. When set, a relayed redaction or `m.replace` edit is dispatched only when the target's author is the caller's actor (`403 not-event-owner` otherwise, `503` when the lookup fails). The new `matrixEventActorOf` computes an event's logical author the way the client does. Without the option the route behaves as before, and the README now requires `authorize` to check ownership.
- **Token revocation.** New `revokeMatrixSessions(webId, config)` in `@linked.cm/matrix/backend` signs a person's puppet out on every device. Hosts call it on sign-out, removal, freeze and deletion.
- **Docs.** The README names what moderated-room power levels do not cover (profile changes, room creation and invites) and that `infra/` is a deployment example.
- **Infra.** `infra/gen-registration.sh` reads the template that ships (`appservice.example.yaml`).
