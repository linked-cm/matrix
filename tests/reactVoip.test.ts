import { afterEach, describe, expect, it, vi } from 'vitest';

// `useMatrixTransport` passes `disableVoip` through to `createMatrixMessaging`
// only when the host sets it, so a host that leaves it out gets the same
// options as before. React is replaced by a stand-in that runs effects at once.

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

async function connectOnce(extra: Record<string, unknown>, webId: string) {
  const { useMatrixTransport } = await import('../src/react.js');
  calls.length = 0;
  useMatrixTransport({ getViewer: () => ({ webId }), namespace: NS, ...extra });
  await vi.waitFor(() => expect(calls.length).toBe(1));
  return calls[0];
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('useMatrixTransport disableVoip', () => {
  it('passes disableVoip: true through', async () => {
    const options = await connectOnce({ disableVoip: true }, 'https://id.example/a');
    expect(options.disableVoip).toBe(true);
  });

  it('control: left out, or any value but true, the options carry no disableVoip key', async () => {
    const left = await connectOnce({}, 'https://id.example/b');
    expect(Object.keys(left)).not.toContain('disableVoip');
    // A truthy check instead of `=== true` would pass "true", "false" and 1 on.
    const values: unknown[] = [false, undefined, null, 'true', 'false', 1, 0];
    for (const [i, value] of values.entries()) {
      const off = await connectOnce({ disableVoip: value }, `https://id.example/c${i}`);
      expect(Object.keys(off), String(value)).not.toContain('disableVoip');
      expect(Object.keys(off).sort(), String(value)).toEqual(Object.keys(left).sort());
    }
  });
});
