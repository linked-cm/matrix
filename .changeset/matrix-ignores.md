---
'@linked.cm/matrix': minor
---

Add `setMatrixIgnore` and `reconcileMatrixIgnores` (backend), the bridge option `ignoredWebIdsFor` and the client option `hideIgnoredActors`. They manage `m.ignored_user_list` and keep a person's own ignores. Existing calls behave as before.
