import { createHmac } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';

import * as root from '../src/index.js';
import {
  assertMatrixIdDerivation,
  matrixLocalpartFor,
  matrixMxidFor,
} from '../src/backend/mxid.js';
import { ensureMatrixSession } from '../src/backend/identity.js';
import {
  createMatrixSessionHandler,
  type MatrixSessionHandlerOptions,
  type MatrixSessionResponse,
} from '../src/backend/routes.js';
import {
  isSubjectMxid,
  keyedLocalpartForWebId,
  localpartForWebId,
  mxidForWebId,
} from '../src/mxid.js';
import { resolveMatrixNamespace } from '../src/config.js';

const KEY_A = 'test-key-A-0123456789abcdef0123456789';
const KEY_B = 'test-key-B-0123456789abcdef0123456789';
const SERVER_NAME = 'chat.example.org';
// A real `openssl rand -base64 48` output: a test fixture, not a deployment key.
const OPENSSL_KEY = 'P/L+sZY4H/visb71HfqKEiuI7gosoUsuD9z0Q75bhwNS9fVo1njwS+s74aAgCCJC';
const ALICE = 'https://alice.example.org/profile/card#me';
const ALICE_PUBLIC = 'p_i7sz23zoultabt5xg2mb7t64k4';

const PUBLIC_CASES = [
  [
    'https://alice.example.org/profile/card#me',
    'p_i7sz23zoultabt5xg2mb7t64k4',
  ],
  ['https://bob.example.net/', 'p_tdxxykrhksm3iprvaohhniwwpv'],
  ['http://localhost:4010/person/carol', 'p_jpnk6pvmgvcbs742a42vcf4cmu'],
  [
    'https://pod.example/people/d%C3%A9sir%C3%A9e#i',
    'p_mrtz3lbm3zx6fkjhj3zlkcuspi',
  ],
] as const;

const RFC4648_LOWER = 'abcdefghijklmnopqrstuvwxyz234567';

function base32(bytes: Uint8Array): string {
  let bits = 0;
  let value = 0;
  let output = '';
  for (const byte of bytes) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      output += RFC4648_LOWER[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) output += RFC4648_LOWER[(value << (5 - bits)) & 31];
  return output;
}

function mockRes(): MatrixSessionResponse & {
  statusCode: number;
  body: unknown;
} {
  const res = {
    statusCode: 200,
    body: undefined as unknown,
    status(code: number) {
      this.statusCode = code;
      return this;
    },
    json(payload: unknown) {
      this.body = payload;
      return this;
    },
  };
  return res;
}

function successfulFetchMock() {
  return vi.fn(
    async (_url: unknown, _init?: { body?: unknown }) =>
      new Response(
        JSON.stringify({ access_token: 'tok', device_id: 'DEV' }),
        { status: 200 },
      ),
  );
}

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe('public derivation is unchanged', () => {
  for (const [webId, localpart] of PUBLIC_CASES) {
    it(`keeps the pinned id for ${webId}`, async () => {
      const mxid = `@${localpart}:${SERVER_NAME}`;

      expect(await localpartForWebId(webId)).toBe(localpart);
      expect(await mxidForWebId(webId, SERVER_NAME)).toBe(mxid);
      expect(await matrixLocalpartFor(webId, {})).toBe(localpart);
      expect(
        await matrixLocalpartFor(webId, { idDerivation: 'public' }),
      ).toBe(localpart);
      expect(await matrixMxidFor(webId, { serverName: SERVER_NAME })).toBe(
        mxid,
      );
      expect(
        await matrixLocalpartFor(webId, {
          idDerivation: 'public',
          idKey: KEY_A,
        }),
      ).toBe(localpart);
      // A key in the environment does not change the public default.
      vi.stubEnv('MATRIX_ID_KEY', KEY_A);
      expect(await matrixLocalpartFor(webId, {})).toBe(localpart);
    });
  }
});

describe('keyed derivation', () => {
  for (const [webId, publicLocalpart] of PUBLIC_CASES) {
    it(`is stable and key-dependent for ${webId}`, async () => {
      const keyedA = await matrixLocalpartFor(webId, {
        idDerivation: 'keyed',
        idKey: KEY_A,
      });
      const keyedAAgain = await matrixLocalpartFor(webId, {
        idDerivation: 'keyed',
        idKey: KEY_A,
      });
      const keyedB = await matrixLocalpartFor(webId, {
        idDerivation: 'keyed',
        idKey: KEY_B,
      });

      expect(keyedA).not.toBe(publicLocalpart);
      expect(keyedAAgain).toBe(keyedA);
      expect(keyedB).not.toBe(keyedA);
      expect(keyedA).toMatch(/^p_[a-z2-7]{26}$/);
      expect(keyedB).toMatch(/^p_[a-z2-7]{26}$/);
      expect(
        await matrixLocalpartFor(webId, {
          idDerivation: 'keyed',
          idKey: new TextEncoder().encode(KEY_A),
        }),
      ).toBe(keyedA);

      vi.stubEnv('MATRIX_ID_KEY', KEY_A);
      expect(
        await matrixLocalpartFor(webId, { idDerivation: 'keyed' }),
      ).toBe(keyedA);
      expect(
        await matrixLocalpartFor(webId, {
          idDerivation: 'keyed',
          idKey: KEY_B,
        }),
      ).toBe(keyedB);
      expect(
        await keyedLocalpartForWebId(
          webId,
          new TextEncoder().encode(KEY_A),
        ),
      ).toBe(keyedA);
    });
  }

  it('matches an independent HMAC-SHA256 and RFC4648 base32 calculation', async () => {
    const webId = 'https://alice.example.org/profile/card#me';
    const digest = createHmac('sha256', KEY_A).update(webId).digest();
    const independentlyDerived = `p_${base32(digest).slice(0, 26)}`;

    expect(
      await matrixLocalpartFor(webId, {
        idDerivation: 'keyed',
        idKey: KEY_A,
      }),
    ).toBe(independentlyDerived);
  });
});

describe('isSubjectMxid', () => {
  it('accepts a keyed subject on the configured server only', async () => {
    for (const [webId] of PUBLIC_CASES) {
      const mxid = await matrixMxidFor(webId, {
        serverName: SERVER_NAME,
        idDerivation: 'keyed',
        idKey: KEY_A,
      });
      expect(isSubjectMxid(mxid, SERVER_NAME)).toBe(true);
      expect(isSubjectMxid(mxid, 'other.example.org')).toBe(false);
    }
  });
});

describe('keyed mode refuses to start without a valid key', () => {
  it('rejects missing, short, and unknown derivation configuration', async () => {
    const webId = 'https://alice.example.org/profile/card#me';
    vi.stubEnv('MATRIX_ID_KEY', '');

    expect(() =>
      assertMatrixIdDerivation({ idDerivation: 'keyed' }),
    ).toThrow(/MATRIX_ID_KEY/);
    expect(() =>
      assertMatrixIdDerivation({
        idDerivation: 'keyed',
        idKey: 'x'.repeat(31),
      }),
    ).toThrow(/at least 32 bytes/);
    expect(() =>
      assertMatrixIdDerivation({
        idDerivation: 'keyed',
        idKey: 'abcdefgh'.repeat(4),
      }),
    ).not.toThrow();

    vi.stubEnv('MATRIX_ID_KEY', 'x'.repeat(31));
    expect(() =>
      assertMatrixIdDerivation({ idDerivation: 'keyed' }),
    ).toThrow(/at least 32 bytes/);

    vi.stubEnv('MATRIX_ID_KEY', '');
    await expect(
      matrixLocalpartFor(webId, { idDerivation: 'keyed' }),
    ).rejects.toThrow(/MATRIX_ID_KEY/);
    await expect(
      matrixLocalpartFor(webId, {
        idDerivation: 'keyed',
        idKey: 'short',
      }),
    ).rejects.toThrow(/at least 32 bytes/);
    await expect(
      keyedLocalpartForWebId(webId, new Uint8Array(31)),
    ).rejects.toThrow(/at least 32 bytes/);
    expect(() =>
      assertMatrixIdDerivation({ idDerivation: 'secret' as never }),
    ).toThrow(/idDerivation/);
  });

  it('refuses a string key with leading or trailing whitespace, and uses a clean key as is', async () => {
    const webId = 'https://alice.example.org/profile/card#me';
    // Pinned on 10cb949, before the whitespace check existed.
    const before = 'p_hlx7vhgqvtrzpjny6er5w4dicr';
    vi.stubEnv('MATRIX_ID_KEY', '');

    for (const bad of [`${KEY_A}\n`, `${KEY_A}\r\n`, ` ${KEY_A}`, `${KEY_A}\t`, `${KEY_A}  `]) {
      expect(() =>
        assertMatrixIdDerivation({ idDerivation: 'keyed', idKey: bad }),
      ).toThrow(/stray newline/);
      await expect(
        matrixLocalpartFor(webId, { idDerivation: 'keyed', idKey: bad }),
      ).rejects.toThrow(/whitespace/);
    }
    expect(() =>
      createMatrixSessionHandler({
        resolveWebId: () => webId,
        serverName: SERVER_NAME,
        idDerivation: 'keyed',
        idKey: `${KEY_A}\n`,
      }),
    ).toThrow(/stray newline/);
    vi.stubEnv('MATRIX_ID_KEY', `${KEY_A}\n`);
    expect(() => assertMatrixIdDerivation({ idDerivation: 'keyed' })).toThrow(
      /stray newline/,
    );

    // Paired control: the same key without the newline works, unchanged.
    vi.stubEnv('MATRIX_ID_KEY', KEY_A);
    expect(() => assertMatrixIdDerivation({ idDerivation: 'keyed' })).not.toThrow();
    expect(await matrixLocalpartFor(webId, { idDerivation: 'keyed' })).toBe(before);
    expect(
      await matrixLocalpartFor(webId, { idDerivation: 'keyed', idKey: KEY_A }),
    ).toBe(before);
    // Inner whitespace is part of a valid key, and raw-byte keys are not inspected.
    expect(() =>
      assertMatrixIdDerivation({ idDerivation: 'keyed', idKey: `${KEY_A} inner` }),
    ).not.toThrow();
    const bytes = new TextEncoder().encode(`${KEY_A}\n`);
    expect(() =>
      assertMatrixIdDerivation({ idDerivation: 'keyed', idKey: bytes }),
    ).not.toThrow();
    // Public mode never reads the key.
    expect(
      await matrixLocalpartFor(webId, { idDerivation: 'public', idKey: `${KEY_A}\n` }),
    ).toBe('p_i7sz23zoultabt5xg2mb7t64k4');
  });

  it('validates handler configuration at construction', () => {
    vi.stubEnv('MATRIX_ID_KEY', '');
    const resolveWebId = () => 'https://a.example/me';

    expect(() =>
      createMatrixSessionHandler({
        resolveWebId,
        config: { serverName: SERVER_NAME, idDerivation: 'keyed' },
      }),
    ).toThrow(/MATRIX_ID_KEY/);
    expect(() =>
      createMatrixSessionHandler({
        resolveWebId,
        serverName: SERVER_NAME,
        idDerivation: 'keyed',
        idKey: 'short',
      }),
    ).toThrow(/at least 32 bytes/);
    expect(() =>
      createMatrixSessionHandler({
        resolveWebId,
        serverName: SERVER_NAME,
        idDerivation: 'keyed',
        idKey: KEY_A,
      }),
    ).not.toThrow();
  });

  it('rejects before contacting the homeserver', async () => {
    const webId = 'https://alice.example.org/profile/card#me';
    const fetchMock = vi.fn();
    vi.stubEnv('MATRIX_ID_KEY', '');
    vi.stubEnv('MATRIX_AS_TOKEN', 'as-token');
    vi.stubGlobal('fetch', fetchMock);

    await expect(
      ensureMatrixSession(webId, {
        serverName: SERVER_NAME,
        idDerivation: 'keyed',
        registrationPath: 'tests/nonexistent-registration-1.yaml',
      }),
    ).rejects.toThrow(/MATRIX_ID_KEY/);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe('the key never reaches client-visible output', () => {
  it('keeps the key out of identity output and homeserver requests', async () => {
    const webId = 'https://alice.example.org/profile/card#me';
    const fetchMock = successfulFetchMock();
    const recordIdentity = vi.fn(async () => {});
    vi.stubEnv('MATRIX_AS_TOKEN', 'as-token');
    vi.stubGlobal('fetch', fetchMock);

    const expectedMxid = await matrixMxidFor(webId, {
      serverName: SERVER_NAME,
      idDerivation: 'keyed',
      idKey: KEY_A,
    });
    const identity = await ensureMatrixSession(webId, {
      serverName: SERVER_NAME,
      idDerivation: 'keyed',
      idKey: KEY_A,
      registrationPath: 'tests/nonexistent-registration-2.yaml',
      recordIdentity,
    });

    expect(identity.mxid).toBe(expectedMxid);
    expect(recordIdentity).toHaveBeenCalledWith(webId, expectedMxid);
    expect(JSON.stringify(identity)).not.toContain(KEY_A);
    for (const [url, init] of fetchMock.mock.calls) {
      expect(String(url)).not.toContain(KEY_A);
      expect(JSON.stringify(init?.body ?? '')).not.toContain(KEY_A);
    }
  });

  it('keeps the key out of the session handler response', async () => {
    const webId = 'https://alice.example.org/profile/card#me';
    const fetchMock = successfulFetchMock();
    vi.stubEnv('MATRIX_AS_TOKEN', 'as-token');
    vi.stubGlobal('fetch', fetchMock);
    const handler = createMatrixSessionHandler({
      resolveWebId: () => webId,
      config: {
        serverName: SERVER_NAME,
        idDerivation: 'keyed',
        idKey: KEY_A,
        registrationPath: 'tests/nonexistent-registration-3.yaml',
      },
    });
    const res = mockRes();

    await handler({ body: {} }, res);

    expect(res.statusCode).toBe(200);
    expect(JSON.stringify(res.body)).not.toContain(KEY_A);
  });

  it('keeps derivation secrets out of the client namespace', () => {
    const serialized = JSON.stringify(
      resolveMatrixNamespace({ serverName: SERVER_NAME }),
    );
    expect(serialized).not.toContain('idKey');
    expect(serialized).not.toContain(KEY_A);
  });

  it('keeps backend and environment access out of client entry graphs', () => {
    const srcDirectory = fileURLToPath(new URL('../src/', import.meta.url));
    const pending = ['index.ts', 'client.ts', 'react.tsx'].map((entry) =>
      resolve(srcDirectory, entry),
    );
    const reached = new Set<string>();

    while (pending.length > 0) {
      const file = pending.pop()!;
      if (reached.has(file)) continue;
      reached.add(file);

      const source = readFileSync(file, 'utf8');
      const sourceRelative = relative(srcDirectory, file);
      expect(
        sourceRelative === 'backend' ||
          sourceRelative.startsWith(`backend${sep}`),
      ).toBe(false);
      expect(source).not.toContain('MATRIX_ID_KEY');
      expect(source).not.toContain('process.env');
      expect(source).not.toMatch(/from\s+['"]node:/);

      const imports = /(?:\bfrom\s*|\bimport\s*)['"](\.[^'"]+)['"]/g;
      for (let match = imports.exec(source); match; match = imports.exec(source)) {
        const specifier = match[1];
        const imported = resolve(dirname(file), specifier);
        const candidates = specifier.endsWith('.js')
          ? [
              imported.replace(/\.js$/, '.ts'),
              imported.replace(/\.js$/, '.tsx'),
            ]
          : [
              imported,
              `${imported}.ts`,
              `${imported}.tsx`,
              resolve(imported, 'index.ts'),
              resolve(imported, 'index.tsx'),
            ];
        const resolvedImport = candidates.find((candidate) =>
          existsSync(candidate),
        );
        if (resolvedImport && !reached.has(resolvedImport)) {
          pending.push(resolvedImport);
        }
      }
    }

    // Positive controls: the walk really followed imports, and the same scan
    // flags the backend module that does read the key.
    const reachedRelative = [...reached].map((file) => relative(srcDirectory, file));
    expect(reachedRelative).toEqual(
      expect.arrayContaining(['mxid.ts', 'config.ts', 'mapping.ts']),
    );
    expect(readFileSync(resolve(srcDirectory, 'backend/mxid.ts'), 'utf8')).toContain(
      'MATRIX_ID_KEY',
    );
  });

  it('does not export server-only derivation APIs from the root module', () => {
    for (const exportName of [
      'matrixLocalpartFor',
      'matrixMxidFor',
      'assertMatrixIdDerivation',
      'MATRIX_ID_KEY_ENV',
      'keyedLocalpartForWebId',
      'relayMxidFor',
      'relayLocalpartFor',
      'relayLocalpartForWebId',
      'keyedRelayLocalpartForWebId',
      'isRelayIdentityLocalpart',
    ]) {
      expect(exportName in root).toBe(false);
    }
  });
});

describe('canonicalization', () => {
  it('normalizes equivalent WebIDs in public and keyed modes', async () => {
    const variants = [
      'https://bob.example.net/',
      'https://bob.example.net',
      'https://bob.example.net//',
      '  https://bob.example.net/  ',
    ];
    const publicLocalparts = await Promise.all(
      variants.map((webId) => matrixLocalpartFor(webId, {})),
    );
    const keyedLocalparts = await Promise.all(
      variants.map((webId) =>
        matrixLocalpartFor(webId, {
          idDerivation: 'keyed',
          idKey: KEY_A,
        }),
      ),
    );

    expect(
      publicLocalparts.every(
        (localpart) => localpart === publicLocalparts[0],
      ),
    ).toBe(true);
    expect(
      keyedLocalparts.every((localpart) => localpart === keyedLocalparts[0]),
    ).toBe(true);
  });
});

describe('review fixes', () => {
  it('refuses flat idDerivation/idKey next to config; flat-only and config-only still derive keyed ids', async () => {
    vi.stubEnv('MATRIX_ID_KEY', '');
    const resolveWebId = () => ALICE;
    for (const flat of [
      { idDerivation: 'keyed' as const, idKey: KEY_A },
      { idDerivation: 'keyed' as const },
      { idKey: KEY_A },
    ]) {
      expect(() =>
        createMatrixSessionHandler({
          resolveWebId,
          config: { serverName: SERVER_NAME },
          ...flat,
        }),
      ).toThrow(/inside `config`/);
    }

    // Controls: each setup registers the keyed localpart, not the public one.
    const keyed = await matrixLocalpartFor(ALICE, { idDerivation: 'keyed', idKey: KEY_A });
    vi.stubEnv('MATRIX_AS_TOKEN', 'as-token');
    const setups: MatrixSessionHandlerOptions[] = [
      {
        resolveWebId,
        serverName: SERVER_NAME,
        idDerivation: 'keyed',
        idKey: KEY_A,
        registrationPath: 'tests/nonexistent-registration-review-flat.yaml',
      },
      {
        resolveWebId,
        config: {
          serverName: SERVER_NAME,
          idDerivation: 'keyed',
          idKey: KEY_A,
          registrationPath: 'tests/nonexistent-registration-review-config.yaml',
        },
      },
    ];
    for (const setup of setups) {
      const fetchMock = successfulFetchMock();
      vi.stubGlobal('fetch', fetchMock);
      const handler = createMatrixSessionHandler(setup);
      const res = mockRes();
      await handler({ body: {} }, res);
      expect(res.statusCode).toBe(200);
      const registerBody = JSON.parse(String(fetchMock.mock.calls[0]![1]!.body));
      expect(registerBody.username).toBe(keyed);
      expect(registerBody.username).not.toBe(ALICE_PUBLIC);
    }
  });

  it('warns once when a key is set but the mode is not keyed, without throwing', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      vi.resetModules();
      vi.stubEnv('MATRIX_ID_KEY', KEY_A);
      const fresh = await import('../src/backend/mxid.js');
      expect(() => fresh.assertMatrixIdDerivation({})).not.toThrow();
      expect(await fresh.matrixLocalpartFor(ALICE, {})).toBe(ALICE_PUBLIC);
      expect(await fresh.matrixLocalpartFor(ALICE, { idDerivation: 'public' })).toBe(ALICE_PUBLIC);
      expect(warn).toHaveBeenCalledTimes(1);
      expect(String(warn.mock.calls[0]![0])).toMatch(/idDerivation is not 'keyed'/);
      expect(String(warn.mock.calls[0]![0])).not.toContain(KEY_A);

      // Controls: no key in public mode, and a key in keyed mode, stay silent.
      warn.mockClear();
      vi.resetModules();
      vi.stubEnv('MATRIX_ID_KEY', '');
      const quiet = await import('../src/backend/mxid.js');
      quiet.assertMatrixIdDerivation({});
      quiet.assertMatrixIdDerivation({ idDerivation: 'keyed', idKey: KEY_A });
      vi.stubEnv('MATRIX_ID_KEY', KEY_A);
      quiet.assertMatrixIdDerivation({ idDerivation: 'keyed' });
      expect(warn).not.toHaveBeenCalled();
    } finally {
      warn.mockRestore();
      vi.resetModules();
    }
  });

  it('refuses keys with fewer than 8 distinct byte values; a real openssl key is accepted', async () => {
    vi.stubEnv('MATRIX_ID_KEY', '');
    for (const weak of [
      'a'.repeat(32),
      'abcdefg'.repeat(5), // 35 bytes, 7 distinct
      new Uint8Array(32),
      new Uint8Array(32).fill(0x20),
    ]) {
      expect(() =>
        assertMatrixIdDerivation({ idDerivation: 'keyed', idKey: weak }),
      ).toThrow(/too weak/);
    }
    // All spaces as a string is refused too (the whitespace rule fires first).
    expect(() =>
      assertMatrixIdDerivation({ idDerivation: 'keyed', idKey: ' '.repeat(32) }),
    ).toThrow();
    vi.stubEnv('MATRIX_ID_KEY', 'a'.repeat(32));
    expect(() => assertMatrixIdDerivation({ idDerivation: 'keyed' })).toThrow(/too weak/);

    // Controls: exactly 8 distinct values, and a real openssl key.
    vi.stubEnv('MATRIX_ID_KEY', '');
    expect(() =>
      assertMatrixIdDerivation({ idDerivation: 'keyed', idKey: 'abcdefgh'.repeat(4) }),
    ).not.toThrow();
    expect(() =>
      assertMatrixIdDerivation({ idDerivation: 'keyed', idKey: OPENSSL_KEY }),
    ).not.toThrow();
    expect(
      await matrixLocalpartFor(ALICE, { idDerivation: 'keyed', idKey: OPENSSL_KEY }),
    ).toMatch(/^p_[a-z2-7]{26}$/);
  });

  it('validates the derivation at construction even with an injected ensureSession', () => {
    vi.stubEnv('MATRIX_ID_KEY', '');
    const resolveWebId = () => ALICE;
    const ensureSession = vi.fn();
    expect(() =>
      createMatrixSessionHandler({
        resolveWebId,
        ensureSession,
        config: { serverName: SERVER_NAME, idDerivation: 'keyed' },
      }),
    ).toThrow(/MATRIX_ID_KEY/);
    expect(() =>
      createMatrixSessionHandler({ resolveWebId, ensureSession, idDerivation: 'keyed' }),
    ).toThrow(/MATRIX_ID_KEY/);
    expect(() =>
      createMatrixSessionHandler({ resolveWebId, ensureSession, idDerivation: 'keyed', idKey: 'short' }),
    ).toThrow(/at least 32 bytes/);

    // Controls.
    expect(() => createMatrixSessionHandler({ resolveWebId, ensureSession })).not.toThrow();
    expect(() =>
      createMatrixSessionHandler({
        resolveWebId,
        ensureSession,
        config: { serverName: SERVER_NAME, idDerivation: 'keyed', idKey: KEY_A },
      }),
    ).not.toThrow();
    expect(() =>
      createMatrixSessionHandler({ resolveWebId, ensureSession, idDerivation: 'keyed', idKey: KEY_A }),
    ).not.toThrow();
  });

  it('normalizes uppercase http/https schemes and validates serverName delimiters consistently', async () => {
    const { canonicalWebId, isValidServerName } = await import('../src/mxid.js');
    expect(canonicalWebId('HTTPS://alice.example.org/profile/')).toBe('https://alice.example.org/profile');
    expect(canonicalWebId('HTTP://alice.example.org/profile/')).toBe('http://alice.example.org/profile');
    expect(canonicalWebId(' https://alice.example.org/profile/ ')).toBe('https://alice.example.org/profile');
    expect(isValidServerName('localhost:8448')).toBe(true);
    expect(isValidServerName('[::1]:8448')).toBe(true);
    for (const bad of ['', ':8448', 'a/b', 'a?b', 'a#b', 'a@b', 'a\\b', 'a b', 'a\nb']) {
      expect(isValidServerName(bad)).toBe(false);
      await expect(mxidForWebId(ALICE, bad)).rejects.toThrow(/serverName/);
      await expect(matrixMxidFor(ALICE, { serverName: bad })).rejects.toThrow(/serverName/);
    }
  });
});
