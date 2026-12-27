import { afterEach, describe, expect, it, vi } from 'vitest';
import { createDeviceGate, createKeyQueryWatch, DevicesNotSecured } from '../src/deviceRefresh.js';

// The device gate and the SDK query watch on their own, with a stand-in client.

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function setup(opts: {
  answered: Set<string>;
  read?: (users: string[]) => Promise<Map<string, Map<string, unknown>>>;
  failed?: string[];
  known?: Map<string, Map<string, unknown>>;
}) {
  const crypto = {
    markAllTrackedUsersAsDirty: vi.fn(async () => {}),
    prepareToEncrypt: vi.fn(),
    getUserDeviceInfo: vi.fn(opts.read ?? (async () => opts.known ?? new Map<string, Map<string, unknown>>())),
  };
  const room = { getEncryptionTargetMembers: async () => [{ userId: '@a:x' }, { userId: '@b:x' }] };
  const client = { on: vi.fn(), getCrypto: () => crypto, getRoom: () => room };
  const gate = createDeviceGate({
    client,
    mxid: '@me:x',
    options: { timeoutMs: 400 },
    isEncrypted: () => true,
    changed: () => {},
    listDevices: async () => ({ devices: { '@a:x': { A1: {} }, '@b:x': { B1: {} } }, failed: opts.failed ?? [] }),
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

  it("a member whose server the homeserver couldn't reach is settled only by an SDK answer for them", async () => {
    const everyone = new Map<string, Map<string, unknown>>([
      ['@a:x', new Map([['A1', {}]])],
      ['@b:x', new Map([['B1', {}]])],
    ]);
    // All listed devices known, but b's server unreachable: no answer for b, refused at the timeout.
    const waiting = setup({ answered: new Set(), failed: ['@b:x'], known: everyone });
    await expect(waiting.gate.wait('!r:x')).rejects.toBeInstanceOf(DevicesNotSecured);
    expect(waiting.crypto.markAllTrackedUsersAsDirty).toHaveBeenCalled();
    waiting.gate.stop();
    const answered = setup({ answered: new Set(['@b:x']), failed: ['@b:x'], known: everyone });
    await expect(answered.gate.wait('!r:x')).resolves.toBeUndefined();
    answered.gate.stop();
    // Control: nobody unreachable and every device known: no refresh at all.
    const settled = setup({ answered: new Set(), known: everyone });
    await expect(settled.gate.wait('!r:x')).resolves.toBeUndefined();
    expect(settled.crypto.markAllTrackedUsersAsDirty).not.toHaveBeenCalled();
    settled.gate.stop();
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

  it('counts an answer only once its whole body has arrived, and hands the SDK the same answer', async () => {
    let send!: () => void;
    const text = JSON.stringify({ device_keys: { '@a:x': { A1: { device_id: 'A1' } } }, failures: {} });
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        new Response(
          new ReadableStream({
            start(controller) {
              send = () => {
                controller.enqueue(new TextEncoder().encode(text));
                controller.close();
              };
            },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json', 'X-Test': '1' } }
        )
      )
    );
    const watch = createKeyQueryWatch();
    const since = watch.mark();
    let response: Response | undefined;
    const pending = watch.fetchFn('http://hs/_matrix/client/v3/keys/query', { method: 'POST', body }).then((r) => (response = r));
    await new Promise((r) => setTimeout(r, 30));
    // The headers are in, the body is not: no answer yet.
    expect(watch.answeredSince('@a:x', since)).toBe(false);
    expect(response).toBeUndefined();
    send();
    await pending;
    expect(watch.answeredSince('@a:x', since)).toBe(true);
    expect(response!.status).toBe(200);
    expect(response!.headers.get('X-Test')).toBe('1');
    expect(await response!.text()).toBe(text);
  });

  it("a person whose server is under failures, or an answer that isn't JSON, doesn't count", async () => {
    const answers = [
      new Response(JSON.stringify({ device_keys: { '@a:x': {} }, failures: { 'remote.example': {} } }), { status: 200 }),
      new Response('not json', { status: 200 }),
    ];
    vi.stubGlobal('fetch', vi.fn(async () => answers.shift()!));
    const watch = createKeyQueryWatch();
    const since = watch.mark();
    await watch.fetchFn('http://hs/_matrix/client/v3/keys/query', {
      method: 'POST',
      body: JSON.stringify({ device_keys: { '@a:x': [], '@far:remote.example': [] } }),
    });
    expect(watch.answeredSince('@a:x', since)).toBe(true);
    expect(watch.answeredSince('@far:remote.example', since)).toBe(false);
    await watch.fetchFn('http://hs/_matrix/client/v3/keys/query', { method: 'POST', body: JSON.stringify({ device_keys: { '@b:x': [] } }) });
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
