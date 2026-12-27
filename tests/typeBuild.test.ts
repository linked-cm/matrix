import { execFileSync } from 'node:child_process';
import {
  cpSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

// The published type files must compile in a consumer that checks them, with
// TypeScript's default `skipLibCheck: false`, whether or not the optional
// matrix-js-sdk peer is installed. 3.4.0 compiled clean in both setups. A type
// file that imports matrix-js-sdk breaks both: TS2307 without the peer, and
// errors inside the SDK's own types (its WebAssembly crypto types need
// `lib: esnext`) with it.
//
// The test emits the package's type files the way the build does
// (tsconfig-esm.json), installs them in two throwaway consumers, and runs tsc
// in each.

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const TSC = join(ROOT, 'node_modules', 'typescript', 'bin', 'tsc');
const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'));
const LINKED_DEPS = [...Object.keys(pkg.dependencies ?? {}), 'react', '@types/react'];

const CONSUMER_TSCONFIG = {
  compilerOptions: {
    strict: true,
    target: 'es2022',
    lib: ['es2022', 'dom'],
    module: 'nodenext',
    moduleResolution: 'nodenext',
    jsx: 'react-jsx',
    types: [],
    skipLibCheck: false,
    noEmit: true,
  },
  files: ['index.ts'],
};

const CONSUMER_SOURCE = `
import { resolveMatrixNamespace } from '@linked.cm/matrix';
import {
  createMatrixMessaging,
  fetchMatrixSession,
  type MatrixCryptoApi,
  type MatrixCryptoContext,
  type MatrixEncryptedMediaCheck,
  type MatrixEncryptedMediaOptions,
  type MatrixMediaRefusal,
  type MatrixMessagingOptions,
  type MatrixDeviceRefreshOptions,
  type MatrixDevicesNotRefreshed,
  type MatrixSecuringState,
  type MatrixSendRefusal,
} from '@linked.cm/matrix/client';
import { decryptAttachment, encryptAttachment } from '@linked.cm/matrix/attachment';
import { useMatrixTransport, type MatrixTransportOptions } from '@linked.cm/matrix/react';

const options: MatrixMessagingOptions = {
  disableVoip: true,
  hideLeftRooms: true,
  cryptoDatabasePrefix: ({ mxid, deviceId }) => \`app-chat-\${mxid}|\${deviceId}\`,
  cryptoCallbacks: { getSecretStorageKey: async () => null },
  onCrypto: async (crypto: MatrixCryptoApi, { signal, mxid }: MatrixCryptoContext) => {
    const status = await crypto.getSecretStorageStatus();
    if (signal.aborted || !mxid || status.ready) return;
    const key = await crypto.createRecoveryKeyFromPassphrase();
    await crypto.bootstrapSecretStorage({ createSecretStorageKey: async () => key, setupNewKeyBackup: true });
  },
};
const media: MatrixEncryptedMediaOptions = {
  upload: async ({ ciphertext, file }, { signal }) =>
    signal.aborted || ciphertext.size === 0 ? { ok: false, reason: 'stopped' } : { ok: true, url: 'mxc://hs/' + file.hashes.sha256 },
  verify: (check: MatrixEncryptedMediaCheck) => (check.file.v === 'v2' ? { ok: true } : { ok: false, reason: 'old' }),
  onSendRefused: (refusal: MatrixMediaRefusal) => void (refusal.retry ? refusal.retry() : refusal.code),
  placeholderText: (status) => (status.state === 'loading' ? 'Loading' : status.refusal.reason),
  maxBytes: 1024,
  maxPixels: 640 * 480,
};
const refresh: MatrixDeviceRefreshOptions = {
  timeoutMs: 5000,
  onPending: (state: MatrixSecuringState) => void (state.pending ? state.threadId : null),
  onSendRefused: (refusal: MatrixSendRefusal) => (refusal.code === 'unavailable' ? refusal.retry() : void refusal.reason),
  onDevicesNotRefreshed: (info: MatrixDevicesNotRefreshed) => void info.userIds.concat(info.threadId),
};
const refreshing: MatrixMessagingOptions = { refreshDevicesBeforeSend: refresh };
const refreshingToo: MatrixMessagingOptions = { refreshDevicesBeforeSend: true };
const hook: Partial<MatrixTransportOptions> = {
  onCrypto: options.onCrypto,
  encryptedMedia: media,
  refreshDevicesBeforeSend: refreshing.refreshDevicesBeforeSend ?? refreshingToo.refreshDevicesBeforeSend,
};

export { createMatrixMessaging, decryptAttachment, encryptAttachment, fetchMatrixSession, hook, media, options, resolveMatrixNamespace, useMatrixTransport };
`;

let work: string;
let emitted: string;

beforeAll(() => {
  work = mkdtempSync(join(tmpdir(), 'linked-matrix-types-'));
  emitted = join(work, 'emitted');
  execFileSync(
    process.execPath,
    [TSC, '-p', join(ROOT, 'tsconfig-esm.json'), '--outDir', join(emitted, 'lib', 'esm'), '--sourceMap', 'false'],
    { cwd: ROOT, stdio: 'pipe' }
  );
}, 180_000);

afterAll(() => {
  if (work) rmSync(work, { recursive: true, force: true });
});

function consumer(name: string, withSdk: boolean): string {
  const dir = join(work, name);
  const modules = join(dir, 'node_modules');
  const self = join(modules, '@linked.cm', 'matrix');
  mkdirSync(self, { recursive: true });
  cpSync(join(emitted, 'lib'), join(self, 'lib'), { recursive: true });
  writeFileSync(join(self, 'package.json'), JSON.stringify(pkg));
  const deps = withSdk ? [...LINKED_DEPS, 'matrix-js-sdk'] : LINKED_DEPS;
  for (const dep of deps) {
    const target = join(modules, dep);
    mkdirSync(dirname(target), { recursive: true });
    symlinkSync(join(ROOT, 'node_modules', dep), target, 'dir');
  }
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ name, private: true, type: 'module' }));
  writeFileSync(join(dir, 'tsconfig.json'), JSON.stringify(CONSUMER_TSCONFIG));
  writeFileSync(join(dir, 'index.ts'), CONSUMER_SOURCE);
  return dir;
}

function typeCheck(dir: string): { ok: boolean; output: string } {
  try {
    const output = execFileSync(process.execPath, [TSC, '-p', join(dir, 'tsconfig.json')], {
      cwd: dir,
      stdio: 'pipe',
      encoding: 'utf8',
    });
    return { ok: true, output };
  } catch (error: any) {
    return { ok: false, output: `${error.stdout ?? ''}${error.stderr ?? ''}` };
  }
}

describe('published type files', () => {
  it('never import matrix-js-sdk', () => {
    for (const file of ['client.d.ts', 'react.d.ts', 'index.d.ts', 'attachment.d.ts', 'encryptedMedia.d.ts', 'imageSize.d.ts', 'deviceRefresh.d.ts']) {
      const text = readFileSync(join(emitted, 'lib', 'esm', file), 'utf8');
      expect(text, file).not.toMatch(/from ['"]matrix-js-sdk/);
    }
  });

  it('compile with skipLibCheck: false when matrix-js-sdk is not installed', () => {
    const result = typeCheck(consumer('without-sdk', false));
    expect(result.output).toBe('');
    expect(result.ok).toBe(true);
  }, 180_000);

  it('compile with skipLibCheck: false and lib es2022 when matrix-js-sdk is installed', () => {
    const result = typeCheck(consumer('with-sdk', true));
    expect(result.output).toBe('');
    expect(result.ok).toBe(true);
  }, 180_000);

  it('control: the consumer setup catches a type error', () => {
    const dir = consumer('broken', false);
    writeFileSync(join(dir, 'index.ts'), `${CONSUMER_SOURCE}\nconst wrong: MatrixMessagingOptions = { hideLeftRooms: 'yes' };\nexport { wrong };\n`);
    const result = typeCheck(dir);
    expect(result.ok).toBe(false);
    expect(result.output).toMatch(/TS2322/);
  }, 180_000);
});
