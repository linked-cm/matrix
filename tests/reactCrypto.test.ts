import { afterEach, describe, expect, it, vi } from 'vitest';

// `useMatrixTransport` passes `cryptoCallbacks`, `cryptoDatabasePrefix`,
// `onCrypto` and `hideLeftRooms` through to `createMatrixMessaging` only when
// the host sets them, so a host that leaves them out gets the same options as
// in 3.4.0. React is replaced by a stand-in that runs effects at once.

const calls = vi.hoisted(() => [] as Record<string, unknown>[]);
vi.mock('react', () => ({
  default: {
    useReducer: () => [0, () => {}],
    useEffect: (fn: () => void) => {
      fn();
    },
  },
}));
vi.mock('../src/client.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../src/client.js')>();
  return {
    ...real,
    fetchMatrixSession: async () => ({
      webId: 'https://id.example/me',
      mxid: '@p_me:chat.example.org',
      accessToken: 't',
      deviceId: 'D',
      homeserverUrl: 'http://hs.test',
    }),
    createMatrixMessaging: async (_session: unknown, _ns: unknown, options: Record<string, unknown>) => {
      calls.push({ ...options });
      return { stop() {} };
    },
  };
});

const NS = { serverName: 'chat.example.org' };
const NEW_KEYS = ['cryptoCallbacks', 'cryptoDatabasePrefix', 'onCrypto', 'hideLeftRooms'];
let viewer = 0;

async function connectOnce(extra: Record<string, unknown>) {
  const { useMatrixTransport } = await import('../src/react.js');
  calls.length = 0;
  const webId = `https://id.example/v${viewer++}`;
  useMatrixTransport({ getViewer: () => ({ webId }), namespace: NS, ...extra });
  await vi.waitFor(() => expect(calls.length).toBe(1));
  return calls[0];
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('useMatrixTransport crypto and room options', () => {
  it('passes each option through as given', async () => {
    const cryptoCallbacks = { getSecretStorageKey: async () => null };
    const cryptoDatabasePrefix = ({ deviceId }: { deviceId: string }) => `app-${deviceId}`;
    const onCrypto = () => {};
    const options = await connectOnce({ cryptoCallbacks, cryptoDatabasePrefix, onCrypto, hideLeftRooms: true });
    expect(options.cryptoCallbacks).toBe(cryptoCallbacks);
    expect(options.cryptoDatabasePrefix).toBe(cryptoDatabasePrefix);
    expect(options.onCrypto).toBe(onCrypto);
    expect(options.hideLeftRooms).toBe(true);
    const named = await connectOnce({ cryptoDatabasePrefix: 'app-chat' });
    expect(named.cryptoDatabasePrefix).toBe('app-chat');
  });

  it('control: left out, the options carry none of the new keys', async () => {
    const left = await connectOnce({});
    for (const key of NEW_KEYS) expect(Object.keys(left)).not.toContain(key);
    const undef = await connectOnce(Object.fromEntries(NEW_KEYS.map((k) => [k, undefined])));
    expect(Object.keys(undef).sort()).toEqual(Object.keys(left).sort());
  });

  it('passes encryptedMedia through as given, and adds no key when it is left out', async () => {
    const encryptedMedia = { upload: async () => ({ ok: false as const, reason: 'no' }) };
    const given = await connectOnce({ encryptedMedia });
    expect(given.encryptedMedia).toBe(encryptedMedia);
    const left = await connectOnce({});
    expect(Object.keys(left)).not.toContain('encryptedMedia');
    const undef = await connectOnce({ encryptedMedia: undefined });
    expect(Object.keys(undef)).not.toContain('encryptedMedia');
  });

  it('passes refreshDevicesBeforeSend through as given, and adds no key when it is left out', async () => {
    for (const refreshDevicesBeforeSend of [true, false, { timeoutMs: 5000, onPending: () => {} }]) {
      const given = await connectOnce({ refreshDevicesBeforeSend });
      expect(given.refreshDevicesBeforeSend).toBe(refreshDevicesBeforeSend);
    }
    const left = await connectOnce({});
    expect(Object.keys(left)).not.toContain('refreshDevicesBeforeSend');
    const undef = await connectOnce({ refreshDevicesBeforeSend: undefined });
    expect(Object.keys(undef)).not.toContain('refreshDevicesBeforeSend');
  });

  it('control: hideLeftRooms other than true is not passed on', async () => {
    const left = await connectOnce({});
    for (const value of [false, null, 'true', 'false', 1, 0] as unknown[]) {
      const off = await connectOnce({ hideLeftRooms: value });
      expect(Object.keys(off), String(value)).not.toContain('hideLeftRooms');
      expect(Object.keys(off).sort(), String(value)).toEqual(Object.keys(left).sort());
    }
  });
});
