import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  ensureMatrixSession,
  matrixMxidFor,
  reconcileMatrixIgnores,
  relayMxidFor,
  setMatrixIgnore,
  type MatrixBridgeConfig,
} from '../src/backend/index.js';
import { baseHomeserver } from './fakeHomeserver.js';

const SERVER_NAME = 'chat.example.org';
const AS_TOKEN = 'as-token';
const ALICE = 'https://alice.example.org/profile/card#me';
const BOB = 'https://bob.example.org/profile/card#me';
const CAROL = 'https://carol.example.org/profile/card#me';
const LIST = 'm.ignored_user_list';
const RECORD = 'cm.linked.managed_ignores';

const base: MatrixBridgeConfig = { serverName: SERVER_NAME, registrationPath: 'tests/nonexistent-registration-relay-ignores.yaml' };
const on: MatrixBridgeConfig = { ...base, relayIdentities: true, recordRelayIdentity: async () => undefined };

const accountDataHomeserver = (registered: string[]) => baseHomeserver({ registered, delay: false });

let A: string, B: string, RB: string, C: string, RC: string, RA: string;
beforeEach(async () => {
  vi.stubEnv('MATRIX_AS_TOKEN', AS_TOKEN);
  vi.stubEnv('MATRIX_HS_URL', 'http://hs.test');
  [A, RA, B, RB, C, RC] = await Promise.all([
    matrixMxidFor(ALICE, base),
    relayMxidFor(ALICE, base),
    matrixMxidFor(BOB, base),
    relayMxidFor(BOB, base),
    matrixMxidFor(CAROL, base),
    relayMxidFor(CAROL, base),
  ]);
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const sorted = (...ids: string[]) => [...ids].sort();

describe('relayIdentities: ignore lists name the main id and the relay identity', () => {
  it('setMatrixIgnore on/off adds and removes both, and keeps the person\'s own entries', async () => {
    const hs = accountDataHomeserver([A]);
    vi.stubGlobal('fetch', hs.fetchMock);
    hs.set(A, LIST, { ignored_users: { [C]: { note: 'mine' } }, other: 1 });
    expect((await setMatrixIgnore(ALICE, BOB, true, on)).status).toBe('updated');
    expect(hs.ignored(A)).toEqual(sorted(B, RB, C));
    expect(hs.get(A, RECORD).users).toEqual(sorted(B, RB));
    expect((await setMatrixIgnore(ALICE, BOB, true, on)).status).toBe('unchanged');
    await setMatrixIgnore(ALICE, BOB, false, on);
    expect(hs.get(A)).toEqual({ ignored_users: { [C]: { note: 'mine' } }, other: 1 });
  });

  it('reconcile names both for every counterpart, and removes both when the block ends', async () => {
    const hs = accountDataHomeserver([A]);
    vi.stubGlobal('fetch', hs.fetchMock);
    hs.set(A, LIST, { ignored_users: { [RC]: {} } }); // the person's own entry, even a relay identity, stays theirs
    await reconcileMatrixIgnores(ALICE, [BOB, CAROL], on);
    expect(hs.ignored(A)).toEqual(sorted(B, RB, C, RC));
    expect(hs.get(A, RECORD).users).toEqual(sorted(B, RB, C));
    await reconcileMatrixIgnores(ALICE, [], on);
    expect(hs.ignored(A)).toEqual([RC]);
  });

  it('the mint path (ignoredWebIdsFor) names both before the session is returned', async () => {
    const hs = accountDataHomeserver([]);
    vi.stubGlobal('fetch', hs.fetchMock);
    await ensureMatrixSession(ALICE, { ...on, ignoredWebIdsFor: () => [BOB] });
    expect(hs.ignored(A)).toEqual(sorted(B, RB));
  });

  it("never names the person's own main id or relay identity", async () => {
    const hs = accountDataHomeserver([A]);
    vi.stubGlobal('fetch', hs.fetchMock);
    await reconcileMatrixIgnores(ALICE, [ALICE, BOB], on);
    expect(hs.ignored(A)).toEqual(sorted(B, RB));
    expect(hs.ignored(A)).not.toContain(RA);
  });

  it('keyed mode: both ids are keyed', async () => {
    const keyed: MatrixBridgeConfig = { ...on, idDerivation: 'keyed', idKey: 'test-key-A-0123456789abcdef0123456789' };
    const [kA, kB, kRB] = await Promise.all([matrixMxidFor(ALICE, keyed), matrixMxidFor(BOB, keyed), relayMxidFor(BOB, keyed)]);
    expect(kRB).not.toBe(RB);
    const hs = accountDataHomeserver([kA]);
    vi.stubGlobal('fetch', hs.fetchMock);
    await setMatrixIgnore(ALICE, BOB, true, keyed);
    expect(hs.ignored(kA)).toEqual(sorted(kB, kRB));
  });
});

describe('control: without relayIdentities nothing changes', () => {
  it('setMatrixIgnore and reconcile name main ids only, with the same calls as before', async () => {
    const hs = accountDataHomeserver([A]);
    vi.stubGlobal('fetch', hs.fetchMock);
    await setMatrixIgnore(ALICE, BOB, true, base);
    await reconcileMatrixIgnores(ALICE, [BOB, CAROL], base);
    expect(hs.ignored(A)).toEqual(sorted(B, C));
    expect(hs.get(A, RECORD).target).toEqual(sorted(B, C));
  });

  it('turning the option off later keeps the relay identities of people still blocked; an unblock lifts both', async () => {
    const hs = accountDataHomeserver([A]);
    vi.stubGlobal('fetch', hs.fetchMock);
    await reconcileMatrixIgnores(ALICE, [BOB, CAROL], on);
    await reconcileMatrixIgnores(ALICE, [BOB, CAROL], base);
    expect(hs.ignored(A)).toEqual(sorted(B, RB, C, RC));
    await setMatrixIgnore(ALICE, CAROL, false, base);
    expect(hs.ignored(A)).toEqual(sorted(B, RB));
    await reconcileMatrixIgnores(ALICE, [], base);
    expect(hs.ignored(A)).toEqual([]);
  });

  it('control: a block added with the option off names the main id only', async () => {
    const hs = accountDataHomeserver([A]);
    vi.stubGlobal('fetch', hs.fetchMock);
    await reconcileMatrixIgnores(ALICE, [BOB], on);
    await reconcileMatrixIgnores(ALICE, [BOB, CAROL], base);
    expect(hs.ignored(A)).toEqual(sorted(B, RB, C));
  });
});

describe('relayIdentities needs recordRelayIdentity', () => {
  it('setMatrixIgnore and reconcile refuse not-configured before any call (control: with it, and with the option off)', async () => {
    const hs = accountDataHomeserver([A]);
    vi.stubGlobal('fetch', hs.fetchMock);
    const bare: MatrixBridgeConfig = { ...base, relayIdentities: true };
    await expect(setMatrixIgnore(ALICE, BOB, true, bare)).rejects.toMatchObject({ kind: 'not-configured' });
    await expect(reconcileMatrixIgnores(ALICE, [BOB], bare)).rejects.toMatchObject({ kind: 'not-configured' });
    expect(hs.fetchMock).not.toHaveBeenCalled();
    expect((await setMatrixIgnore(ALICE, BOB, true, on)).status).toBe('updated');
    expect((await setMatrixIgnore(ALICE, CAROL, true, base)).status).toBe('updated');
  });

  it('ensureMatrixSession with relayIdentities and no recordRelayIdentity refuses before any call', async () => {
    const { ensureMatrixSession } = await import('../src/backend/index.js');
    const hs = accountDataHomeserver([]);
    vi.stubGlobal('fetch', hs.fetchMock);
    await expect(ensureMatrixSession(ALICE, { ...base, relayIdentities: true })).rejects.toThrow(/recordRelayIdentity/);
    expect(hs.fetchMock).not.toHaveBeenCalled();
  });

  it('a hung request is unreachable after homeserverTimeoutMs, and the person’s queue moves on', async () => {
    const hs = accountDataHomeserver([A]);
    vi.stubGlobal('fetch', hs.fetchMock);
    let hang = true;
    hs.hang((r) => hang && r.path.startsWith('/profile/'));
    await expect(setMatrixIgnore(ALICE, BOB, true, { ...base, homeserverTimeoutMs: 50 })).rejects.toMatchObject({ kind: 'unreachable' });
    hang = false;
    expect((await setMatrixIgnore(ALICE, BOB, true, base)).status).toBe('updated');
  });

  it('corrupted managed_ignores target or users falls back to owned and preserves existing blocks', async () => {
    const hs = accountDataHomeserver([A]);
    vi.stubGlobal('fetch', hs.fetchMock);
    await setMatrixIgnore(ALICE, BOB, true, on);
    const { matrixMxidFor, relayMxidFor } = await import('../src/backend/index.js');
    const [b, br, c, cr] = await Promise.all([
      matrixMxidFor(BOB, on),
      relayMxidFor(BOB, on),
      matrixMxidFor(CAROL, on),
      relayMxidFor(CAROL, on),
    ]);
    hs.set(A, 'cm.linked.managed_ignores', { target: 'bad', users: [b, br], own: [] });
    await setMatrixIgnore(ALICE, CAROL, true, on);
    expect(Object.keys(hs.get(A, 'm.ignored_user_list')?.ignored_users ?? {}).sort()).toEqual([b, br, c, cr].sort());
  });

  it('ignored_users: null is refused as unparseable, and managedIgnoresAccountDataType cannot collide with m.ignored_user_list', async () => {
    const hs = accountDataHomeserver([A]);
    vi.stubGlobal('fetch', hs.fetchMock);
    hs.set(A, 'm.ignored_user_list', { ignored_users: null });
    await expect(reconcileMatrixIgnores(ALICE, [], on)).rejects.toMatchObject({ kind: 'refused' });
    await expect(
      setMatrixIgnore(ALICE, BOB, true, { ...on, managedIgnoresAccountDataType: 'm.ignored_user_list' }),
    ).rejects.toThrow(/m\.ignored_user_list/);
  });

  it('ensureMatrixSession times out hanging ignoredWebIdsFor and defaults cleanup DELETE timeout with relayIdentities', async () => {
    const { ensureMatrixSession } = await import('../src/backend/index.js');
    const hs = accountDataHomeserver([]);
    let deleteHasSignal = false;
    vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
      if (init?.method === 'DELETE' && url.includes('/devices/')) deleteHasSignal = Boolean(init.signal);
      return hs.fetchMock(url, init);
    });
    await expect(
      ensureMatrixSession(ALICE, {
        ...on,
        homeserverTimeoutMs: 40,
        ignoredWebIdsFor: () => new Promise<string[]>(() => undefined),
      }),
    ).rejects.toThrow(/ignore list could not be applied/);
    expect(deleteHasSignal).toBe(true);
    // Queue must not stay deadlocked after ignoredWebIdsFor timed out.
    expect((await setMatrixIgnore(ALICE, BOB, true, on)).status).toBe('updated');
  });

  it('rethrows non-timeout ignoredWebIdsFor errors unchanged, wraps real timeouts, treats omitted users as corrupted when own/target exist, and validates recordType before source()', async () => {
    const { ensureMatrixSession } = await import('../src/backend/index.js');
    const { reconcileMatrixIgnoresForMint } = await import('../src/backend/ignores.js');
    const hs = accountDataHomeserver([A]);
    vi.stubGlobal('fetch', hs.fetchMock);

    // Non-timeout sync throw and async rejection are NOT mislabeled as timed out.
    const syncErr = new Error('db offline sync');
    await expect(
      reconcileMatrixIgnoresForMint(
        ALICE,
        () => {
          throw syncErr;
        },
        { ...on, homeserverTimeoutMs: 50 },
      ),
    ).rejects.toBe(syncErr);
    const asyncErr = new Error('db offline async');
    await expect(
      ensureMatrixSession(ALICE, {
        ...on,
        homeserverTimeoutMs: 50,
        ignoredWebIdsFor: async () => {
          throw asyncErr;
        },
      }),
    ).rejects.toHaveProperty('cause', asyncErr);

    // Real timeout still wraps as MatrixIgnoreError('unreachable', '... timed out').
    await expect(
      reconcileMatrixIgnoresForMint(ALICE, () => new Promise<string[]>(() => undefined), { ...on, homeserverTimeoutMs: 25 }),
    ).rejects.toMatchObject({ kind: 'unreachable', message: 'Matrix ignore failed: ignoredWebIdsFor timed out' });

    // Omitted `users` when `own`/`target` exist is treated as corrupted (preserves manual ignores).
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const manual = '@p_manual000000000000000000:chat.example.org';
    const { matrixMxidFor, relayMxidFor } = await import('../src/backend/index.js');
    const [b, br] = await Promise.all([matrixMxidFor(BOB, on), relayMxidFor(BOB, on)]);
    hs.set(A, 'm.ignored_user_list', { ignored_users: { [b]: {}, [br]: {}, [manual]: {} } });
    hs.set(A, 'cm.linked.managed_ignores', { own: [manual], target: [b, br] });
    await reconcileMatrixIgnores(ALICE, [], on);
    expect(warn).toHaveBeenCalled();
    expect(Object.keys(hs.get(A, 'm.ignored_user_list')?.ignored_users ?? {}).sort()).toEqual([manual]);
    warn.mockRestore();

    // Whitespace managedIgnoresAccountDataType rejected BEFORE source() runs.
    let sourceCalled = false;
    await expect(
      reconcileMatrixIgnoresForMint(
        ALICE,
        () => {
          sourceCalled = true;
          return [];
        },
        { ...on, managedIgnoresAccountDataType: ' m.ignored_user_list ' },
      ),
    ).rejects.toThrow(TypeError);
    expect(sourceCalled).toBe(false);
  });
});
