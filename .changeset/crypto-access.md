---
'@linked.cm/matrix': minor
---

Add four opt-in options to `createMatrixMessaging` and `useMatrixTransport` for apps that manage encryption keys and devices: `cryptoCallbacks` (passed to `createClient`, for example `getSecretStorageKey`), `cryptoDatabasePrefix` (a crypto store per person and device, passed to `initRustCrypto`), `onCrypto` (called once with the SDK's `CryptoApi` after the first sync, to bootstrap cross-signing, secret storage and key backup), and `hideLeftRooms` (leaves rooms the viewer has left or been banned from out of spaces and threads). With none of them set, the client is created, started and projected exactly as in 3.4.0.
