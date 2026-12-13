---
"@linked.cm/matrix": major
---

Security review fixes (breaking: `resolveEventActor` is now required):

- **Breaking:** `createMatrixEnforcedSendHandler` now requires `resolveEventActor` and throws at construction if omitted, preventing unverified relayed redactions and `m.replace` edits.
- **Authorization ordering:** `authorize(event)` now runs before `resolveEventActor` so unauthorized callers receive `403` without probing target event existence or ownership.
- **Session revocation race:** `revokeMatrixSessions` no longer skips revoking a raced `/register` when the initial `/devices` lookup returns `404`.
- **Bundled edits:** `toMessages` now applies server-bundled `m.replace` edits outside the live timeline when the bundled edit's actor-resolved sender matches the target event's actor.
