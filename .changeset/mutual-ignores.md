---
'@linked.cm/matrix': minor
---

Add ignores. `setMatrixIgnore(from, to, on, config)`, `setMatrixMutualIgnore(a, b, on, config)` and `reconcileMatrixIgnores(webId, ignoredWebIds, config)` (from `@linked.cm/matrix/backend`) write a person's `m.ignored_user_list` through the appservice, keeping the person's own ignores; the host chooses whose lists name whom. The new optional bridge setting `ignoredWebIdsFor` applies them whenever a session is minted, and the new client option `hideIgnoredActors` also hides relay-carried events from ignored people. Existing calls behave as before.
