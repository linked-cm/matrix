---
"@linked.cm/matrix": patch
---

Harden relay identities, ignore handling, session checks, and client authorship:

- Propagate body-read timeouts and network failures from `hs()`, fail closed on non-JSON responses in `membershipOf` and `/register`, and clamp `homeserverTimeoutMs` above `2,147,483,647` ms instead of resetting it.
- Snapshot `input.content` once via JSON round-trip in `sendAsRelayIdentity` and preserve own `__proto__` keys in `canonicalJson()`, preventing `toJSON()` and post-await mutation bypasses.
- Serialize `ensureRegistered()` per `(serverName, ra)`, log out unconditionally when `/register` returns an `access_token`, and move `ensureDisplayName()` after `askMayJoin()`.
- Enforce ban, mute, lock, and `mayJoin` on `bot-original` edits/redactions, reject state events and cross-room targets on edit/redaction lookups, expand `levelNeed` ceiling checks for explicit state/invite/notifications levels, and handle concurrent `parseLevels` errors and `413 M_TOO_LARGE` cleanly.
- Fall back to `owned` when `cm.linked.managed_ignores` has corrupted `target`/`users`, reject `ignored_users: null`, time out `ignoredWebIdsFor` and `ensureMatrixSession` cleanup calls (falling back to `/logout` if `device_id` is absent), and guard `managedIgnoresAccountDataType` against colliding with `m.ignored_user_list`.
- Validate `missingRelayRecorder` and reject mixed flat relay options in `createMatrixSessionHandler` even when `ensureSession` is injected, normalize RA MXID checks, and skip `/logout` on blank tokens.
- Fix `hideIgnoredActors` for RA-only ignores and WebID-stamped bot-fallback events, honor `session.enforcement.actorContentField` in `createMatrixMessaging`, tighten `createModeratedRoomPowerLevels` (`notifications.room`, safe integers, RA refusal in all roles), validate `actorContentField`/`transactionId`/`roomId` in `createMatrixEnforcedSendHandler`, and harden `actorStampOf`, `isTrustedRelaySender`, `canonicalWebId`, `isSubjectMxid`, and `serverName` checks.
- Include `docs/relay-identities.md` in the published package tarball and update README/AGENTS/docs to match behavior.
- Fix follow-up red-team findings: JSON-snapshot and re-validate enforced send payloads (removing `structuredClone` and browser `node:` transitive import), harden `canonicalWebId` / `isValidServerName` / `hideIgnoredActors`, make `canonicalJson` iterative, domain-separate `botTxnId`, tighten `inFlight` coalescing, restore-write `413` handling, `parseLevels` race guard, `levelNeed` ceilings and in-place raises, `needsLogout` tracking on `M_USER_IN_USE` + non-2xx leaks, `HostTimeoutError` discrimination in `ignores.ts`, corrupted omitted-`users` detection, flat ignore options rejection and log sanitization in `routes.ts`, and `createModeratedRoomPowerLevels` `stateLevel > memberLevel`.
