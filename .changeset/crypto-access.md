---
'@linked.cm/matrix': minor
---

Add four opt-in options to `createMatrixMessaging` and `useMatrixTransport` for apps that manage encryption keys and devices:

- `cryptoCallbacks`: passed to `createClient`, for example `getSecretStorageKey`.
- `cryptoDatabasePrefix`: a crypto store per person and device, passed to `initRustCrypto`.
- `onCrypto`: called once with the SDK's crypto API and `{ signal, mxid, deviceId }` after the first sync, to bootstrap cross-signing, secret storage and key backup. `signal` aborts when the transport stops.
- `hideLeftRooms`: leaves rooms out of spaces and threads when their own membership event is `leave` or `ban`.

The crypto types are the package's own structural types, so its type files still never import matrix-js-sdk. With none of the options set, the client is created, started and projected exactly as in 3.4.0.
