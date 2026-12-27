---
'@linked.cm/matrix': minor
---

Add an opt-in `encryptedMedia` option to `createMatrixMessaging` and `useMatrixTransport` for photos in encrypted rooms. The transport sends and shows Matrix encrypted attachments (`m.image` with an encrypted `file`, AES-256-CTR `v2`, per the spec):

- **Send.** The photo is encrypted on the device, and the app's `upload` hook gets only the ciphertext. The hook routes it through the app's own server (for example to scan it) and answers with the mxc URL it uploaded to. Any other outcome sends nothing (fail closed) and calls `onSendRefused` with a code and a reason the app can show.
- **Show.** The ciphertext is downloaded with the session's token, checked against the event's hash and the app's optional `verify` hook, and decrypted into an object URL. Until then, or on any failure, `placeholderText` is shown.

Only photos go through the hooks, never message text. The attachment helpers are exported from `@linked.cm/matrix/attachment`. Without the option, encrypted rooms drop photos and show received ones by file name, exactly as in 3.5.0.
