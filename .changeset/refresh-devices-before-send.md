---
'@linked.cm/matrix': minor
---

Add an opt-in `refreshDevicesBeforeSend` option to `createMatrixMessaging` and `useMatrixTransport`, so a message in an encrypted room reaches every current device of its members.

Some homeservers (Continuwuity, at least 26.7.1 to 26.11.1) don't tell a client about a person's new device when the two come to share an encrypted room again, and the SDK can encrypt before a device query in flight returns. Messages are then unreadable on the new device. With the option, the first send into an encrypted room in a session, and the first after any join or invite in it, waits until the SDK knows every device the homeserver lists for the room's members, refreshing them with `CryptoApi.markAllTrackedUsersAsDirty` when one is missing. A device the SDK rejects (a bad self-signature, or one a hostile homeserver made up) never holds a room up: once the SDK's own refreshed query has come back, the message goes to the devices it accepted. `onPending` reports the wait ("securing chat…"). After `timeoutMs` (default 15 s) nothing is sent, and `onSendRefused` gets code `unavailable`, a reason and `retry()` (photos go through `encryptedMedia.onSendRefused`). Messages are never sent unencrypted, and sends into a room already checked don't wait. Without the option, sends are unchanged from 3.6.0.
