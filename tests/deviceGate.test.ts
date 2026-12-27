import { afterEach, describe, expect, it, vi } from 'vitest';
import { createDeviceGate, createKeyQueryWatch, DevicesNotSecured } from '../src/deviceRefresh.js';

// The device gate and the SDK query watch on their own, with a stand-in client.

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function setup(opts: { answered: Set<string>; read?: (users: string[]) => Promise<Map<string, Map<string, unknown>>> }) {
  const crypto = {
    markAllTrackedUsersAsDirty: vi.fn(async () => {}),
    prepareToEncrypt: vi.fn(),
    getUserDeviceInfo: vi.fn(opts.read ?? (async () => new Map<string, Map<string, unknown>>())),
  };
  const room = { getEncryptionTargetMembers: async () => [{ userId: '@a:x' }, { userId: '@b:x' }] };
  const client = { on: vi.fn(), getCrypto: () => crypto, getRoom: () => room };
  const gate = createDeviceGate({
    client,
    mxid: '@me:x',
    options: { timeoutMs: 400 },
    isEncrypted: () => true,
    changed: () => {},
    listDevices: async () => ({ '@a:x': { A1: {} }, '@b:x': { B1: {} } }),
    queries: { fetchFn: fetch, mark: () => 7, answeredSince: (user: string, since: number) => since === 7 && opts.answered.has(user) },
  });
  return { gate, crypto };
}

describe('createDeviceGate', () => {
  it('waits for the SDK to answer for everyone with a missing device, not just some', async () => {
    const one = setup({ answered: new Set(['@a:x']) });
    await expect(one.gate.wait('!r:x')).rejects.toBeInstanceOf(DevicesNotSecured);
    one.gate.stop();
    const both = setup({ answered: new Set(['@a:x', '@b:x']) });
    await expect(both.gate.wait('!r:x')).resolves.toBeUndefined();
    both.gate.stop();
  });

  it("after the SDK's answer, reads the devices again (so the SDK has stored it) before letting the send go", async () => {
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    let calls = 0;
    const { gate } = setup({
      answered: new Set(['@a:x', '@b:x']),
      read: async () => {
        calls += 1;
        if (calls === 3) await held; // the read after the answer
        return new Map();
      },
    });
    let done = false;
    const waiting = gate.wait('!r:x').then(() => (done = true));
    await vi.waitFor(() => expect(calls).toBe(3));
    await new Promise((r) => setTimeout(r, 30));
    expect(done).toBe(false);
    release();
    await waiting;
    expect(done).toBe(true);
    gate.stop();
  });
});

describe('createKeyQueryWatch', () => {
  const body = JSON.stringify({ device_keys: { '@a:x': [], '@b:x': [] } });
  it("counts the SDK's /keys/query answers per person, only those started after the mark", async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response('{}', { status: 200 })));
    const watch = createKeyQueryWatch();
    await watch.fetchFn('http://hs/_matrix/client/v3/keys/query', { method: 'POST', body });
    const since = watch.mark();
    expect(watch.answeredSince('@a:x', since)).toBe(false);
    await watch.fetchFn('http://hs/_matrix/client/v3/keys/query', { method: 'POST', body: JSON.stringify({ device_keys: { '@a:x': [] } }) });
    expect(watch.answeredSince('@a:x', since)).toBe(true);
    expect(watch.answeredSince('@b:x', since)).toBe(false);
  });

  it("a failed answer, another method or another path doesn't count, and is passed through unchanged", async () => {
    const answers = [new Response('{}', { status: 500 }), new Response('{}', { status: 200 }), new Response('{}', { status: 200 })];
    const fetchMock = vi.fn(async () => answers.shift()!);
    vi.stubGlobal('fetch', fetchMock);
    const watch = createKeyQueryWatch();
    const since = watch.mark();
    expect((await watch.fetchFn('http://hs/_matrix/client/v3/keys/query', { method: 'POST', body })).status).toBe(500);
    await watch.fetchFn('http://hs/_matrix/client/v3/keys/query', { method: 'GET' });
    await watch.fetchFn('http://hs/_matrix/client/v3/keys/claim', { method: 'POST', body });
    expect(watch.answeredSince('@a:x', since)).toBe(false);
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });
});
