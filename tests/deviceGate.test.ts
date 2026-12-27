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
  /** People the SDK's answer listed under `failures`. */
  sdkUnreachable?: Set<string>;
  onDevicesNotRefreshed?: (info: { threadId: string; userIds: string[] }) => void;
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
    options: { timeoutMs: 400, onDevicesNotRefreshed: opts.onDevicesNotRefreshed },
    isEncrypted: () => true,
    changed: () => {},
    // The homeserver lists no devices for a member whose server it couldn't reach.
    listDevices: async () => {
      const failed = opts.failed ?? [];
      const devices: Record<string, Record<string, unknown>> = { '@a:x': { A1: {} }, '@b:x': { B1: {} } };
      for (const user of failed) delete devices[user];
      return { devices, failed };
    },
    queries: {
      fetchFn: fetch,
      mark: () => 7,
      answeredSince: (user: string, since: number) => since === 7 && opts.answered.has(user),
      unreachable: (user: string) => opts.sdkUnreachable?.has(user) ?? false,
    },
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

  it("a member whose server the homeserver couldn't reach never holds the send: their known devices are used", async () => {
    const aKnown = new Map<string, Map<string, unknown>>([['@a:x', new Map([['A1', {}]])]]);
    const reports: Array<{ threadId: string; userIds: string[] }> = [];
    // a's devices known, b's server unreachable and no SDK answer for b at all: goes at once, no refresh.
    const down = setup({ answered: new Set(), failed: ['@b:x'], known: aKnown, onDevicesNotRefreshed: (r) => reports.push(r) });
    await expect(down.gate.wait('!r:x')).resolves.toBeUndefined();
    expect(down.crypto.markAllTrackedUsersAsDirty).not.toHaveBeenCalled();
    expect(reports).toEqual([{ threadId: '!r:x', userIds: ['@b:x'] }]);
    down.gate.stop();
    // Control: nobody unreachable and every device known: no refresh, nothing reported.
    reports.length = 0;
    const everyone = new Map([...aKnown, ['@b:x', new Map([['B1', {}]])]]);
    const settled = setup({ answered: new Set(), known: everyone, onDevicesNotRefreshed: (r) => reports.push(r) });
    await expect(settled.gate.wait('!r:x')).resolves.toBeUndefined();
    expect(settled.crypto.markAllTrackedUsersAsDirty).not.toHaveBeenCalled();
    expect(reports).toEqual([]);
    settled.gate.stop();
  });

  it("a missing device whose owner's server the SDK's own answer lists under failures: settled by that answer, and reported", async () => {
    const reports: Array<{ threadId: string; userIds: string[] }> = [];
    const { gate, crypto } = setup({
      answered: new Set(['@a:x', '@b:x']),
      sdkUnreachable: new Set(['@b:x']),
      onDevicesNotRefreshed: (r) => reports.push(r),
    });
    await expect(gate.wait('!r:x')).resolves.toBeUndefined();
    expect(crypto.markAllTrackedUsersAsDirty).toHaveBeenCalled();
    expect(reports).toEqual([{ threadId: '!r:x', userIds: ['@b:x'] }]);
    gate.stop();
  });

  it('a throwing onDevicesNotRefreshed never holds the send', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { gate } = setup({
      answered: new Set(),
      failed: ['@b:x'],
      known: new Map([['@a:x', new Map([['A1', {}]])]]),
      onDevicesNotRefreshed: () => {
        throw new Error('app bug');
      },
    });
    await expect(gate.wait('!r:x')).resolves.toBeUndefined();
    expect(warn).toHaveBeenCalled();
    gate.stop();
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

  it("a person whose server is under failures counts as answered, noted as unreachable; an answer that isn't JSON doesn't count", async () => {
    const answers = [
      new Response(JSON.stringify({ device_keys: { '@a:x': {} }, failures: { 'remote.example': {} } }), { status: 200 }),
      new Response('not json', { status: 200 }),
      new Response(JSON.stringify({ device_keys: { '@far:remote.example': {} }, failures: {} }), { status: 200 }),
    ];
    vi.stubGlobal('fetch', vi.fn(async () => answers.shift()!));
    const watch = createKeyQueryWatch();
    const since = watch.mark();
    await watch.fetchFn('http://hs/_matrix/client/v3/keys/query', {
      method: 'POST',
      body: JSON.stringify({ device_keys: { '@a:x': [], '@far:remote.example': [] } }),
    });
    expect(watch.answeredSince('@a:x', since)).toBe(true);
    expect(watch.unreachable('@a:x')).toBe(false);
    expect(watch.answeredSince('@far:remote.example', since)).toBe(true);
    expect(watch.unreachable('@far:remote.example')).toBe(true);
    await watch.fetchFn('http://hs/_matrix/client/v3/keys/query', { method: 'POST', body: JSON.stringify({ device_keys: { '@b:x': [] } }) });
    expect(watch.answeredSince('@b:x', since)).toBe(false);
    // A later answer that reaches them clears it.
    await watch.fetchFn('http://hs/_matrix/client/v3/keys/query', { method: 'POST', body: JSON.stringify({ device_keys: { '@far:remote.example': [] } }) });
    expect(watch.unreachable('@far:remote.example')).toBe(false);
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
