---
'@linked.cm/matrix': minor
---

Add a `keyed` MXID derivation option. `idDerivation: 'public'` stays the default and derives byte-identical ids to earlier releases. `idDerivation: 'keyed'` derives the localpart with HMAC-SHA256 under a server-held key (`idKey` in the bridge config or `MATRIX_ID_KEY`, at least 32 bytes; a string key with leading or trailing whitespace is refused, never trimmed), keeping the `p_` prefix, alphabet and length, so `isSubjectMxid` and the `@p_.*` namespace are unchanged. In keyed mode only the server derives ids (`matrixMxidFor` / `matrixLocalpartFor` from `@linked.cm/matrix/backend`); the session handler and `ensureMatrixSession` refuse to run without a valid key, and `assertMatrixIdDerivation` validates config at startup. Changing the key changes every keyed id; rotation is not supported.
