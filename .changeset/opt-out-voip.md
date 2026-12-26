---
'@linked.cm/matrix': minor
---

Add an opt-in `disableVoip` option to `createMatrixMessaging` and `useMatrixTransport` for apps without voice or video calls. It passes matrix-js-sdk's `disableVoip: true` to `createClient`, so the client never polls `/voip/turnServer` (a homeserver without TURN answers 404 and the SDK logs "Failed to get TURN URIs" every 10 minutes). Left out, the client is created exactly as before.
