---
'@linked.cm/matrix': minor
---

Add mutual ignores. `setMatrixMutualIgnore(a, b, on, config)` and `reconcileMatrixIgnores(webId, ignoredWebIds, config)` (from `@linked.cm/matrix/backend`) put two people in each other's `m.ignored_user_list` through the appservice, keeping each person's own ignores. The new optional bridge setting `ignoredWebIdsFor` applies them whenever a session is minted, and the new client option `hideIgnoredActors` also hides relay-carried events from ignored people. Existing calls behave as before.
