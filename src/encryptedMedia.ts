/**
 * Photos in encrypted rooms, opt-in through `MatrixMessagingOptions.encryptedMedia`.
 *
 * Send: the client encrypts the photo as a Matrix `v2` attachment and hands the
 * ciphertext to the app's `upload` hook. The hook routes it through the app's
 * own server (for example to scan it) and uploads it there. Only an `ok` answer
 * with an mxc URL sends the `m.image` event; anything else sends nothing and
 * tells the app why (fail closed).
 *
 * Show: the client downloads the ciphertext, checks its SHA-256 against the
 * event, asks the app's `verify` hook (if any), decrypts, and shows the photo
 * from an object URL. Anything else shows no photo, with the reason.
 */
import type { MediaUpload } from '@linked.cm/messaging';
import {
  decryptAttachment,
  encryptAttachment,
  isEncryptedFile,
  sha256Base64,
  type MatrixEncryptedFile,
  type MatrixEncryptedFileDraft,
} from './attachment.js';
import { imageSize } from './imageSize.js';

export type { MatrixAttachmentKey, MatrixEncryptedFile, MatrixEncryptedFileDraft } from './attachment.js';

/** Why a photo was not sent or is not shown. */
export type MatrixMediaRefusalCode =
  /** The app's hook said no (its `reason` is passed on). */
  | 'refused'
  /** The hook threw, timed out or could not be reached, the download failed, or encryption is not ready. */
  | 'unavailable'
  /** The hook's answer, or the event's encrypted file, was malformed or did not match. */
  | 'invalid'
  /** Not a photo of an allowed type, or too large. */
  | 'unsupported'
  /** The event could not be sent after the upload. */
  | 'send-failed';

export interface MatrixMediaRefusal {
  threadId: string;
  /** The event, when the refusal is about a received photo. */
  eventId?: string;
  code: MatrixMediaRefusalCode;
  /** A short reason: the app's own when its hook refused, otherwise the package's. */
  reason: string;
  /**
   * Try again. Set for `unavailable` and `send-failed`, the outcomes a retry can
   * change; a send retry encrypts afresh. Does nothing once the transport has
   * stopped. Not set for `refused`, `invalid` or `unsupported`: those need a
   * person (the app's own help path).
   */
  retry?: () => void;
}

/** What the `upload` hook gets. */
export interface MatrixEncryptedUpload {
  threadId: string;
  /** The encrypted photo: upload exactly these bytes. */
  ciphertext: Blob;
  /** The attachment's key, iv and ciphertext hash (the event's `file`, without `url`). */
  file: MatrixEncryptedFileDraft;
  /** The upload as the app passed it to `sendMedia`, extra fields included. */
  upload: MediaUpload;
}

/** The second argument of the hooks: this transport's account, and a signal that aborts on `stop()` or timeout. */
export interface MatrixEncryptedMediaContext {
  signal: AbortSignal;
  mxid: string;
  deviceId: string;
}

export type MatrixEncryptedUploadResult =
  /**
   * Send the photo. `url` is the mxc URL the ciphertext was uploaded to.
   * `content` adds fields to the event (for example a scan receipt); it never
   * replaces `msgtype`, `body`, `url`, `file`, `info` or `m.relates_to`.
   */
  | { ok: true; url: string; content?: Record<string, unknown> }
  /** Do not send. `reason` reaches `onSendRefused`. */
  | { ok: false; reason: string };

/** What the `verify` hook gets for a received photo, after the ciphertext's hash matched. */
export interface MatrixEncryptedMediaCheck {
  threadId: string;
  eventId: string;
  sender: string;
  /** The event's whole decrypted content (for example a scan receipt the sender attached). */
  content: Record<string, unknown>;
  file: MatrixEncryptedFile;
  /** Unpadded base64 SHA-256 of the downloaded ciphertext (equal to `file.hashes.sha256`). */
  ciphertextSha256: string;
}

export type MatrixEncryptedMediaVerdict = { ok: true } | { ok: false; reason: string };

/** A received photo that is not shown (yet). */
export type MatrixEncryptedMediaStatus =
  | { state: 'loading' }
  | { state: 'refused'; refusal: MatrixMediaRefusal };

export interface MatrixEncryptedMediaOptions {
  /** Route the encrypted photo through the app's server and upload it there. */
  upload(
    item: MatrixEncryptedUpload,
    context: MatrixEncryptedMediaContext
  ): Promise<MatrixEncryptedUploadResult>;
  /** Check a received photo before it is shown. Without it, a photo whose hash matches is shown. */
  verify?(
    check: MatrixEncryptedMediaCheck,
    context: MatrixEncryptedMediaContext
  ): MatrixEncryptedMediaVerdict | Promise<MatrixEncryptedMediaVerdict>;
  /** Told when a photo is not sent, with the reason. */
  onSendRefused?(refusal: MatrixMediaRefusal): void;
  /**
   * The text a received photo shows while it loads or when it is not shown.
   * Return `undefined` to keep the event's body (the file name), as without
   * the option.
   */
  placeholderText?(status: MatrixEncryptedMediaStatus): string | undefined;
  /** Milliseconds each hook call may take before it counts as unavailable. Default 60000. */
  timeoutMs?: number;
  /** The largest photo sent or downloaded, in bytes. Default 16 MiB. */
  maxBytes?: number;
  /**
   * The most pixels (width × height) a photo may have, read from its header
   * before it is encrypted or shown, so a small file that decodes to a huge
   * bitmap is refused. Default 4096 × 4096.
   */
  maxPixels?: number;
}

/** Photo types sent and shown in encrypted rooms. */
export const ENCRYPTED_MEDIA_TYPES = new Set(['image/jpeg', 'image/png', 'image/gif', 'image/webp']);
export const DEFAULT_MEDIA_TIMEOUT_MS = 60_000;
export const DEFAULT_MEDIA_MAX_BYTES = 16 * 1024 * 1024;
export const DEFAULT_MEDIA_MAX_PIXELS = 4096 * 4096;

/** True when the photo's header gives dimensions within `maxPixels`. */
function sizeAllowed(bytes: Uint8Array, mimeType: string, maxPixels: number): boolean {
  const size = imageSize(bytes, mimeType);
  return !!size && size.width * size.height <= maxPixels;
}

/** Content keys the app's extra `content` can never replace. */
const CORE_KEYS = new Set(['msgtype', 'body', 'url', 'file', 'info', 'm.relates_to', 'm.new_content']);

export class MediaRefused extends Error {
  constructor(
    readonly code: MatrixMediaRefusalCode,
    readonly reason: string
  ) {
    super(reason);
  }
}

const REASONS: Record<Exclude<MatrixMediaRefusalCode, 'refused'>, string> = {
  unavailable: 'The photo could not be checked right now.',
  invalid: 'The photo could not be checked.',
  unsupported: 'This kind of file cannot be sent here.',
  'send-failed': 'The photo could not be sent.',
};

export const refused = (code: Exclude<MatrixMediaRefusalCode, 'refused'>) =>
  new MediaRefused(code, REASONS[code]);

/** Run a hook with a timeout and the transport's stop signal; any failure is `unavailable`. */
export async function callHook<T>(
  run: (signal: AbortSignal) => T | Promise<T>,
  stopSignal: AbortSignal,
  timeoutMs: number
): Promise<T> {
  // A stopped transport never runs a hook.
  if (stopSignal.aborted) throw refused('unavailable');
  const controller = new AbortController();
  const onStop = () => controller.abort();
  stopSignal.addEventListener('abort', onStop);
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      Promise.resolve().then(() => run(controller.signal)),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          controller.abort();
          reject(refused('unavailable'));
        }, timeoutMs);
        controller.signal.addEventListener('abort', () => reject(refused('unavailable')));
      }),
    ]);
  } catch (cause) {
    if (cause instanceof MediaRefused) throw cause;
    throw refused('unavailable');
  } finally {
    if (timer) clearTimeout(timer);
    stopSignal.removeEventListener('abort', onStop);
  }
}

export const optionNumber = (value: unknown, fallback: number) =>
  typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : fallback;

/**
 * Encrypt one photo, ask the app's hook to upload it, and build the event
 * content. Throws `MediaRefused` for every way it does not send.
 */
export async function prepareEncryptedPhoto(
  threadId: string,
  upload: MediaUpload,
  hooks: MatrixEncryptedMediaOptions,
  context: { mxid: string; deviceId: string; stopSignal: AbortSignal }
): Promise<Record<string, unknown>> {
  const maxBytes = optionNumber(hooks.maxBytes, DEFAULT_MEDIA_MAX_BYTES);
  const timeoutMs = optionNumber(hooks.timeoutMs, DEFAULT_MEDIA_TIMEOUT_MS);
  const maxPixels = optionNumber(hooks.maxPixels, DEFAULT_MEDIA_MAX_PIXELS);
  if (context.stopSignal.aborted) throw refused('unavailable');
  if (
    upload?.kind !== 'image' ||
    !(upload.blob instanceof Blob) ||
    !ENCRYPTED_MEDIA_TYPES.has(upload.mimeType) ||
    upload.blob.size > maxBytes
  ) {
    throw refused('unsupported');
  }
  let plaintext: ArrayBuffer;
  try {
    plaintext = await upload.blob.arrayBuffer();
  } catch {
    throw refused('unavailable');
  }
  if (!sizeAllowed(new Uint8Array(plaintext), upload.mimeType, maxPixels)) throw refused('unsupported');
  let encrypted: Awaited<ReturnType<typeof encryptAttachment>>;
  try {
    encrypted = await encryptAttachment(plaintext);
  } catch {
    throw refused('unavailable');
  }
  const ciphertext = new Blob([encrypted.ciphertext], { type: 'application/octet-stream' });
  const result = await callHook(
    (signal) =>
      hooks.upload(
        { threadId, ciphertext, file: { ...encrypted.file, key: { ...encrypted.file.key }, hashes: { ...encrypted.file.hashes } }, upload },
        { signal, mxid: context.mxid, deviceId: context.deviceId }
      ),
    context.stopSignal,
    timeoutMs
  );
  if (result && (result as { ok?: unknown }).ok === false) {
    const reason = (result as { reason?: unknown }).reason;
    throw new MediaRefused(
      'refused',
      typeof reason === 'string' && reason.trim() ? reason : 'The photo was not accepted.'
    );
  }
  if (
    !result ||
    (result as { ok?: unknown }).ok !== true ||
    typeof (result as { url?: unknown }).url !== 'string' ||
    !/^mxc:\/\/[^/]+\/[^/?#]+$/.test((result as { url: string }).url)
  ) {
    throw refused('invalid');
  }
  const extra = (result as { content?: unknown }).content;
  const added: Record<string, unknown> = {};
  if (extra && typeof extra === 'object' && !Array.isArray(extra)) {
    for (const [key, value] of Object.entries(extra)) {
      if (!CORE_KEYS.has(key)) added[key] = value;
    }
  }
  return {
    ...added,
    msgtype: 'm.image',
    body: upload.name,
    file: { ...encrypted.file, url: (result as { url: string }).url },
    info: {
      mimetype: upload.mimeType,
      size: upload.blob.size,
      ...(upload.width != null ? { w: upload.width } : {}),
      ...(upload.height != null ? { h: upload.height } : {}),
    },
  };
}

/** Read a response body, stopping (and cancelling the stream) once it passes `maxBytes`. */
async function readCapped(res: Response, maxBytes: number): Promise<ArrayBuffer> {
  const reader = res.body?.getReader();
  if (!reader) {
    const bytes = await res.arrayBuffer();
    if (bytes.byteLength > maxBytes) throw refused('unsupported');
    return bytes;
  }
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel().catch(() => {});
      throw refused('unsupported');
    }
    chunks.push(value);
  }
  const out = new Uint8Array(total);
  let at = 0;
  for (const chunk of chunks) {
    out.set(chunk, at);
    at += chunk.byteLength;
  }
  return out.buffer;
}

/** The download URLs for an mxc: authenticated media first, then the legacy path. */
export function downloadUrlsFor(mxc: string, homeserverUrl: string): string[] {
  const m = mxc.match(/^mxc:\/\/([^/]+)\/([^/?#]+)$/);
  if (!m) return [];
  const base = homeserverUrl.replace(/\/+$/, '');
  const path = `${encodeURIComponent(m[1]!)}/${encodeURIComponent(m[2]!)}`;
  return [`${base}/_matrix/client/v1/media/download/${path}`, `${base}/_matrix/media/v3/download/${path}`];
}

/**
 * Download, check and decrypt one received photo. Resolves to its plaintext
 * blob, or throws `MediaRefused`.
 */
export async function openEncryptedPhoto(
  item: { threadId: string; eventId: string; sender: string; content: Record<string, unknown> },
  hooks: MatrixEncryptedMediaOptions,
  context: {
    mxid: string;
    deviceId: string;
    accessToken: string;
    homeserverUrl: string;
    stopSignal: AbortSignal;
  }
): Promise<Blob> {
  const maxBytes = optionNumber(hooks.maxBytes, DEFAULT_MEDIA_MAX_BYTES);
  const timeoutMs = optionNumber(hooks.timeoutMs, DEFAULT_MEDIA_TIMEOUT_MS);
  const maxPixels = optionNumber(hooks.maxPixels, DEFAULT_MEDIA_MAX_PIXELS);
  const file = item.content.file;
  if (!isEncryptedFile(file)) throw refused('invalid');
  const info = (item.content.info && typeof item.content.info === 'object' ? item.content.info : {}) as Record<
    string,
    unknown
  >;
  const mimeType = info.mimetype;
  if (typeof mimeType !== 'string' || !ENCRYPTED_MEDIA_TYPES.has(mimeType)) throw refused('unsupported');
  if (typeof info.size === 'number' && info.size > maxBytes) throw refused('unsupported');
  if (typeof info.w === 'number' && typeof info.h === 'number' && info.w * info.h > maxPixels) {
    throw refused('unsupported');
  }

  const ciphertext = await callHook(
    async (signal) => {
      for (const url of downloadUrlsFor(file.url, context.homeserverUrl)) {
        const res = await fetch(url, {
          headers: { Authorization: `Bearer ${context.accessToken}` },
          signal,
        });
        if (res.status === 404 || res.status === 405) continue;
        if (!res.ok) throw new Error(`download failed: ${res.status}`);
        const length = Number(res.headers.get('content-length'));
        if (Number.isFinite(length) && length > maxBytes) throw refused('unsupported');
        return readCapped(res, maxBytes);
      }
      throw new Error('download not found');
    },
    context.stopSignal,
    timeoutMs
  ).catch((cause) => {
    throw cause instanceof MediaRefused ? cause : refused('unavailable');
  });

  const ciphertextSha256 = await sha256Base64(ciphertext);
  if (ciphertextSha256 !== file.hashes.sha256) throw refused('invalid');

  if (typeof hooks.verify === 'function') {
    const verdict = await callHook(
      (signal) =>
        hooks.verify!(
          {
            threadId: item.threadId,
            eventId: item.eventId,
            sender: item.sender,
            content: item.content,
            file,
            ciphertextSha256,
          },
          { signal, mxid: context.mxid, deviceId: context.deviceId }
        ),
      context.stopSignal,
      timeoutMs
    );
    if (verdict && (verdict as { ok?: unknown }).ok === false) {
      const reason = (verdict as { reason?: unknown }).reason;
      throw new MediaRefused(
        'refused',
        typeof reason === 'string' && reason.trim() ? reason : 'The photo could not be checked.'
      );
    }
    if (!verdict || (verdict as { ok?: unknown }).ok !== true) throw refused('invalid');
  }

  let plaintext: ArrayBuffer;
  try {
    plaintext = await decryptAttachment(ciphertext, file);
  } catch {
    throw refused('invalid');
  }
  // The decoded size comes from the photo's own header, not the sender's `info`.
  if (!sizeAllowed(new Uint8Array(plaintext), mimeType, maxPixels)) throw refused('unsupported');
  return new Blob([plaintext], { type: mimeType });
}
