import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as sdk from 'matrix-js-sdk';
import { createMatrixMessaging, type MatrixMessagingOptions, type MatrixMediaRefusal, type MatrixSendRefusal } from '../src/client.js';
import { DEVICES_NOT_SECURED } from '../src/deviceRefresh.js';
import { png } from './imageFixtures.js';
import { e2eeHomeserver, type DeviceListMode } from './e2eeHomeserver.js';

// `refreshDevicesBeforeSend`, with real matrix-js-sdk clients and Rust crypto
// against an in-memory homeserver (`e2eeHomeserver.ts`). The sender is the
// transport; the reader is a plain SDK client. The bug: when two people come
// to share an encrypted room again and one of them signed in on a new device
// while they shared no room, Continuwuity tells only the person who joins last
// (`last-joiner`), so the other encrypts for the old device and every message
// is unreadable on the new one. Ported from Serve's live repro, which showed
// it against Continuwuity 26.7.1.

const HS = 'http://hs.test';
const NS = { serverName: 'chat.example.org', roomMarkerType: 'org.example.room' };
type Session = { mxid: string; deviceId: string; accessToken: string };
type Transport = Awaited<ReturnType<typeof createMatrixMessaging>>;

let hs: ReturnType<typeof e2eeHomeserver>;
let clients: sdk.MatrixClient[] = [];
let transports: Transport[] = [];
let dirtyMarking = true;
let marks = 0;
let deviceAsks = 0;

const until = async (what: string, test: () => boolean | Promise<boolean>, ms = 15_000) => {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await test()) return;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error(`timed out waiting for ${what}`);
};

beforeEach(() => {
  dirtyMarking = true;
  marks = 0;
  deviceAsks = 0;
  for (const level of ['log', 'info', 'debug', 'warn', 'error'] as const) vi.spyOn(console, level).mockImplementation(() => {});
  // Node has no IndexedDB: the Rust crypto store stays in memory.
  const init = sdk.MatrixClient.prototype.initRustCrypto;
  vi.spyOn(sdk.MatrixClient.prototype, 'initRustCrypto').mockImplementation(function (this: sdk.MatrixClient, args?: any) {
    return init.call(this, { ...args, useIndexedDB: false });
  });
  // A switch to stand for a refresh that never lands (for the timeout tests).
  const getCrypto = sdk.MatrixClient.prototype.getCrypto;
  vi.spyOn(sdk.MatrixClient.prototype, 'getCrypto').mockImplementation(function (this: sdk.MatrixClient) {
    const crypto: any = getCrypto.call(this);
    if (crypto && !crypto.__wrapped) {
      const mark = crypto.markAllTrackedUsersAsDirty.bind(crypto);
      crypto.markAllTrackedUsersAsDirty = async () => {
        marks += 1;
        return dirtyMarking ? mark() : undefined;
      };
      const ask = crypto.getUserDeviceInfo.bind(crypto);
      crypto.getUserDeviceInfo = (...args: unknown[]) => {
        deviceAsks += 1;
        return ask(...args);
      };
      crypto.__wrapped = true;
    }
    return crypto;
  });
});

afterEach(() => {
  for (const t of transports) t.stop();
  for (const c of clients) c.stopClient();
  transports = [];
  clients = [];
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

async function reader(session: Session): Promise<sdk.MatrixClient> {
  const client = sdk.createClient({ baseUrl: HS, userId: session.mxid, deviceId: session.deviceId, accessToken: session.accessToken });
  await client.initRustCrypto({ useIndexedDB: false });
  clients.push(client);
  await client.startClient({ initialSyncLimit: 30 });
  await until('the reader\'s keys', () => hs.keysUploaded(session.accessToken));
  return client;
}

async function sender(session: Session, options?: MatrixMessagingOptions, directEncrypted = false): Promise<Transport> {
  const enforcement = directEncrypted
    ? { enforcement: { mode: 'relay' as const, policyId: 'p1', sendRoute: '/api/matrix/send', allowDirectEncryptedRooms: true } }
    : {};
  const transport = await createMatrixMessaging(
    { webId: `https://id.example/${session.mxid}`, ...session, homeserverUrl: HS, ...enforcement },
    NS,
    options
  );
  transports.push(transport);
  await until('the sender\'s keys', () => hs.keysUploaded(session.accessToken));
  return transport;
}

/** What `client` reads of `body` once it arrives in `roomId`: the text, or 'unreadable'. */
async function readBy(client: sdk.MatrixClient, roomId: string, body: string, ms = 6_000): Promise<string> {
  let out = 'unreadable';
  await until(`"${body}"`, async () => {
    for (const event of client.getRoom(roomId)?.getLiveTimeline().getEvents() ?? []) {
      if (event.getType() !== 'm.room.encrypted' && event.getType() !== 'm.room.message') continue;
      await client.decryptEventIfNeeded(event).catch(() => undefined);
      if (event.isDecryptionFailure() || event.getType() !== 'm.room.message') continue;
      if (event.getContent()?.body === body) {
        out = body;
        return true;
      }
    }
    return false;
  }, ms).catch(() => undefined);
  return out;
}

const sends = () => hs.requests.filter((r) => /^\/rooms\/[^/]+\/send\//.test(r.path));
const plaintextSends = () => sends().filter((r) => !r.path.includes('/send/m.room.encrypted/'));
const queriesBy = (deviceId: string) => hs.requests.filter((r) => r.path === '/keys/query' && r.device === deviceId).length;
/** To-device messages addressed to `deviceId`. */
const toDevice = (deviceId: string) =>
  hs.requests.filter(
    (r) => r.path.startsWith('/sendToDevice/') && Object.values(r.body?.messages ?? {}).some((byDevice: any) => deviceId in byDevice)
  ).length;
/** The transport's own device checks (not the SDK's queries). */
const gateChecks = () => hs.requests.filter((r) => r.path === '/keys/query' && !r.fromSdk).length;
const membership = (client: sdk.MatrixClient, roomId: string, of: string) => client.getRoom(roomId)?.getMember(of)?.membership;

/**
 * Ana and Sarah share an encrypted room, then both leave it (a block). The
 * reader signs in on a new device while they share no room, then both come
 * back, `first` before the other, and the sender sends at once.
 */
async function rejoin(opts: {
  mode: DeviceListMode;
  senderIs: 'ana' | 'sarah';
  first: 'ana' | 'sarah';
  options?: MatrixMessagingOptions;
  /** A relay policy that lets this client send into encrypted rooms itself. */
  directEncrypted?: boolean;
  /** The reader's homeserver, when not the sender's (federation). */
  readerServer?: string;
  /** A third member, on this homeserver, who stays in the room throughout and reads on one device. */
  thirdServer?: string;
}) {
  hs = e2eeHomeserver({ deviceLists: opts.mode });
  vi.stubGlobal('fetch', hs.fetch);
  const ANA = hs.register('ana');
  const SARAH = hs.register('sarah', opts.readerServer && opts.senderIs === 'ana' ? opts.readerServer : undefined);
  const room = hs.createRoom(ANA, [{ type: NS.roomMarkerType, content: { tier: 'personal' } }]);
  hs.join(room, SARAH);
  const CAROL = opts.thirdServer ? hs.register('carol', opts.thirdServer) : undefined;
  if (CAROL) hs.join(room, CAROL);
  const [S, R] = opts.senderIs === 'ana' ? [ANA, SARAH] : [SARAH, ANA];
  const senderSession = hs.login(S);
  const transport = await sender(senderSession, opts.options, opts.directEncrypted);
  let read = await reader(hs.login(R));
  const third = CAROL ? await reader(hs.login(CAROL)) : undefined;
  await until('both in', () => membership(read, room, S) === 'join');
  if (third) await until('the third in', () => membership(third, room, S) === 'join');
  transport.send(room, 'steady');
  expect(await readBy(read, room, 'steady')).toBe('steady');
  if (third) expect(await readBy(third, room, 'steady')).toBe('steady');

  hs.leave(room, ANA);
  hs.leave(room, SARAH);
  await until('the reader out', () => membership(read, room, R) === 'leave');
  read.stopClient();
  read = await reader(hs.login(R)); // the new device, made while they share no room
  const order = opts.first === 'ana' ? [ANA, SARAH] : [SARAH, ANA];
  // Device queries take a moment, as over a real network; the SDK doesn't wait for one in flight.
  hs.setQueryDelay(250);
  for (const who of order) hs.join(room, who);
  const joined = hs.position();
  await until('the sender synced both joins', () => hs.deliveredTo(senderSession.accessToken) >= joined);
  await new Promise((r) => setTimeout(r, 50)); // the SDK processes that sync
  return { transport, read, third, room, senderSession, S, R };
}

const ORDERS = [
  { senderIs: 'ana', first: 'ana' },
  { senderIs: 'ana', first: 'sarah' },
  { senderIs: 'sarah', first: 'sarah' },
  { senderIs: 'sarah', first: 'ana' },
] as const;

describe('refreshDevicesBeforeSend: the first message after two people share a room again', () => {
  for (const order of ORDERS) {
    it(`option on: ${order.senderIs} sends, ${order.first} back first: readable on the new device`, async () => {
      const events: Array<{ pending: boolean; at: number; room: boolean }> = [];
      const { transport, read, room, senderSession } = await rejoin({
        mode: 'last-joiner',
        ...order,
        options: { refreshDevicesBeforeSend: { onPending: ({ threadId, pending }) => events.push({ pending, at: performance.now(), room: threadId === room }) } },
      });
      events.length = 0; // the setup's own first send was checked too
      const sentBefore = sends().length;
      transport.send(room, 'first after');
      expect(await readBy(read, room, 'first after')).toBe('first after');
      // Waited visibly, and nothing went out before the wait ended.
      expect(events.map((e) => [e.pending, e.room])).toEqual([[true, true], [false, true]]);
      const sentAt = sends()[sentBefore]!.at;
      expect(sentAt).toBeGreaterThanOrEqual(events[1]!.at);
      // The steady state after it doesn't wait.
      const queries = queriesBy(senderSession.deviceId);
      transport.send(room, 'second after');
      expect(await readBy(read, room, 'second after')).toBe('second after');
      expect(queriesBy(senderSession.deviceId)).toBe(queries);
      expect(events).toHaveLength(2);
      expect(plaintextSends()).toEqual([]);
    }, 60_000);
  }

  for (const order of ORDERS) {
    const senderFirst = order.senderIs === order.first;
    it(`option off (as 3.6.0): ${order.senderIs} sends, ${order.first} back first: the first message is unreadable on the new device${senderFirst ? ', and the next' : ''}`, async () => {
      const { transport, read, room } = await rejoin({ mode: 'last-joiner', ...order });
      transport.send(room, 'first after');
      expect(await readBy(read, room, 'first after', 2_500)).toBe('unreadable');
      // Back first, the sender is never told of the new device: it stays unreadable. Back last, the sender's
      // own device query lands after the first message, so the next one is readable.
      transport.send(room, 'second after');
      expect(await readBy(read, room, 'second after', senderFirst ? 2_500 : 6_000)).toBe(senderFirst ? 'unreadable' : 'second after');
    }, 60_000);
  }

  it('with a relay policy that allows direct encrypted sends, option on: readable; off: unreadable', async () => {
    const on = await rejoin({ mode: 'last-joiner', senderIs: 'ana', first: 'ana', directEncrypted: true, options: { refreshDevicesBeforeSend: true } });
    on.transport.send(on.room, 'first after');
    expect(await readBy(on.read, on.room, 'first after')).toBe('first after');
    on.transport.stop();
    const off = await rejoin({ mode: 'last-joiner', senderIs: 'ana', first: 'ana', directEncrypted: true });
    off.transport.send(off.room, 'first after');
    expect(await readBy(off.read, off.room, 'first after', 2_500)).toBe('unreadable');
  }, 60_000);

  it('control: against a homeserver that follows the spec, option on, both messages are readable', async () => {
    const { transport, read, room } = await rejoin({ mode: 'spec', senderIs: 'ana', first: 'ana', options: { refreshDevicesBeforeSend: true } });
    transport.send(room, 'first after');
    expect(await readBy(read, room, 'first after')).toBe('first after');
    transport.send(room, 'second after');
    expect(await readBy(read, room, 'second after')).toBe('second after');
  }, 60_000);
});

describe('refreshDevicesBeforeSend: devices the SDK rejects never hold a room up', () => {
  /** Wait until the sender's client has synced everything so far. */
  const synced = async (session: Session) => {
    const at = hs.position();
    await until('the sender synced', () => hs.deliveredTo(session.accessToken) >= at);
    await new Promise((r) => setTimeout(r, 50));
  };

  it("a member's device with a garbage self-signature: the send goes out, readable on the valid device, nothing to the bad one", async () => {
    const refusals: MatrixSendRefusal[] = [];
    const pending: boolean[] = [];
    const { transport, read, room, senderSession, R } = await rejoin({
      mode: 'last-joiner',
      senderIs: 'ana',
      first: 'ana',
      options: { refreshDevicesBeforeSend: { timeoutMs: 5_000, onPending: (p) => pending.push(p.pending), onSendRefused: (r) => refusals.push(r) } },
    });
    // On top of the reader's new, valid device (missed by the homeserver), a device with a bad signature.
    hs.addBadDevice(R);
    await synced(senderSession);
    pending.length = 0;
    const started = Date.now();
    transport.send(room, 'first after');
    expect(await readBy(read, room, 'first after')).toBe('first after');
    expect(Date.now() - started).toBeLessThan(4_000);
    expect(refusals).toEqual([]);
    expect(pending).toEqual([true, false]);
    expect(toDevice('BAD')).toBe(0);
    transport.send(room, 'and the next');
    expect(await readBy(read, room, 'and the next')).toBe('and the next');
    expect(toDevice('BAD')).toBe(0);
    expect(plaintextSends()).toEqual([]);
  }, 60_000);

  it('a hostile homeserver adding a made-up device to every device list: the send goes out, readable, nothing to the made-up device', async () => {
    const refusals: MatrixSendRefusal[] = [];
    const { transport, read, room, R } = await rejoin({
      mode: 'last-joiner',
      senderIs: 'ana',
      first: 'ana',
      options: { refreshDevicesBeforeSend: { timeoutMs: 5_000, onSendRefused: (r) => refusals.push(r) } },
    });
    hs.forgeDevicesFor(R);
    transport.send(room, 'first after');
    expect(await readBy(read, room, 'first after')).toBe('first after');
    expect(refusals).toEqual([]);
    expect(toDevice('FORGED')).toBe(0);
    expect(plaintextSends()).toEqual([]);
  }, 60_000);

  it("negative: an answer from before the check doesn't count; a device is skipped only after the SDK's own refreshed query", async () => {
    const refusals: MatrixSendRefusal[] = [];
    const { transport, read, room, senderSession, R } = await rejoin({
      mode: 'spec',
      senderIs: 'ana',
      first: 'ana',
      options: { refreshDevicesBeforeSend: { timeoutMs: 3_000, onSendRefused: (r) => refusals.push(r) } },
    });
    transport.send(room, 'warm');
    expect(await readBy(read, room, 'warm')).toBe('warm');
    hs.addBadDevice(R); // the sender's SDK queries (and rejects) it on its own, before any check
    const zoe = hs.register('zoe');
    hs.join(room, zoe); // so the next send checks again
    await synced(senderSession);
    // The SDK's own queries after those changes have come back.
    await until('the SDK asked about zoe', () => hs.requests.some((r) => r.fromSdk && r.path === '/keys/query' && zoe in (r.body?.device_keys ?? {})));
    await new Promise((r) => setTimeout(r, 600));
    dirtyMarking = false; // the check's refresh never reaches the SDK
    const before = sends().length;
    transport.send(room, 'held');
    await until('the refusal', () => refusals.length === 1, 8_000);
    expect(sends().length).toBe(before);
    expect(toDevice('BAD')).toBe(0);
  }, 60_000);

  it("a slow answer: the send waits until the SDK has the whole answer and has stored it, and is readable", async () => {
    const pending: Array<{ pending: boolean; at: number }> = [];
    const { transport, read, room } = await rejoin({
      mode: 'last-joiner',
      senderIs: 'ana',
      first: 'ana',
      options: { refreshDevicesBeforeSend: { timeoutMs: 20_000, onPending: (p) => pending.push({ pending: p.pending, at: Date.now() }) } },
    });
    pending.length = 0;
    hs.setSdkQueryBodyDelay(7_000); // the SDK's device answers: headers at once, body 7 s later
    const before = sends().length;
    const started = Date.now();
    transport.send(room, 'first after');
    expect(await readBy(read, room, 'first after', 20_000)).toBe('first after');
    expect(pending.map((p) => p.pending)).toEqual([true, false]);
    expect(pending[1]!.at - started).toBeGreaterThanOrEqual(6_500);
    expect(sends().length).toBe(before + 1);
    expect(plaintextSends()).toEqual([]);
  }, 60_000);

  it('an answer whose body never comes: refused at the timeout with nothing sent; once the connection drops, the retry sends', async () => {
    const refusals: MatrixSendRefusal[] = [];
    const { transport, read, room } = await rejoin({
      mode: 'last-joiner',
      senderIs: 'ana',
      first: 'ana',
      options: { refreshDevicesBeforeSend: { timeoutMs: 4_000, onSendRefused: (r) => refusals.push(r) } },
    });
    hs.hangSdkQueryBodies();
    const before = sends().length;
    transport.send(room, 'first after');
    await until('the refusal', () => refusals.length === 1, 8_000);
    expect(refusals[0]).toMatchObject({ threadId: room, code: 'unavailable', reason: DEVICES_NOT_SECURED });
    expect(hs.hungBodies()).toBeGreaterThan(0);
    expect(sends().length).toBe(before);
    hs.dropHungBodies();
    const t0 = Date.now();
    let retried = 0;
    while (sends().length === before && Date.now() - t0 < 30_000) {
      if (refusals.length > retried) refusals[retried++]!.retry();
      await new Promise((r) => setTimeout(r, 100));
    }
    expect(await readBy(read, room, 'first after')).toBe('first after');
    expect(plaintextSends()).toEqual([]);
  }, 60_000);

  it('control: with a slow answer, a bad-signature device still never holds the room up', async () => {
    const refusals: MatrixSendRefusal[] = [];
    const { transport, read, room, senderSession, R } = await rejoin({
      mode: 'last-joiner',
      senderIs: 'ana',
      first: 'ana',
      options: { refreshDevicesBeforeSend: { timeoutMs: 10_000, onSendRefused: (r) => refusals.push(r) } },
    });
    hs.addBadDevice(R);
    await synced(senderSession);
    hs.setSdkQueryBodyDelay(1_500);
    transport.send(room, 'first after');
    expect(await readBy(read, room, 'first after', 10_000)).toBe('first after');
    expect(refusals).toEqual([]);
    expect(toDevice('BAD')).toBe(0);
  }, 60_000);

  it("a member's server unreachable over federation never holds the room: sent at once, readable on every reachable device and on their known device", async () => {
    const refusals: MatrixSendRefusal[] = [];
    const notRefreshed: Array<{ threadId: string; userIds: string[] }> = [];
    const pending: Array<{ pending: boolean; at: number }> = [];
    const { transport, read, third, room } = await rejoin({
      mode: 'last-joiner',
      senderIs: 'ana',
      first: 'ana',
      thirdServer: 'remote.example',
      options: {
        refreshDevicesBeforeSend: {
          onSendRefused: (r) => refusals.push(r),
          onDevicesNotRefreshed: (info) => notRefreshed.push(info),
          onPending: ({ pending: p }) => pending.push({ pending: p, at: performance.now() }),
        },
      },
    });
    hs.setUnreachable(['remote.example']); // and it stays down
    pending.length = 0;
    notRefreshed.length = 0;
    const started = performance.now();
    transport.send(room, 'first after');
    // The reader's new device (on the sender's homeserver) still got the refresh it needed.
    expect(await readBy(read, room, 'first after')).toBe('first after');
    // The unreachable member's device the SDK already knew gets it too, as without the option.
    expect(await readBy(third!, room, 'first after')).toBe('first after');
    expect(refusals).toEqual([]);
    expect(pending.map((p) => p.pending)).toEqual([true, false]);
    expect(pending[1]!.at - started).toBeLessThan(10_000); // well inside the 15 s default
    expect(notRefreshed).toEqual([{ threadId: room, userIds: ['@carol:remote.example'] }]);
    // The next send after another join goes too, and so on: the room is never held.
    hs.join(room, hs.register('dan'));
    transport.send(room, 'after a join');
    expect(await readBy(read, room, 'after a join')).toBe('after a join');
    expect(refusals).toEqual([]);
    expect(plaintextSends()).toEqual([]);
  }, 90_000);

  it('control: without the option, the bad device changes nothing (as 3.6.0)', async () => {
    const { transport, read, room, senderSession, R } = await rejoin({ mode: 'spec', senderIs: 'ana', first: 'ana' });
    hs.addBadDevice(R);
    await synced(senderSession);
    await new Promise((r) => setTimeout(r, 400));
    transport.send(room, 'plain');
    expect(await readBy(read, room, 'plain')).toBe('plain');
    expect(toDevice('BAD')).toBe(0);
  }, 60_000);
});

describe('refreshDevicesBeforeSend: waiting, refusing and retrying', () => {
  it("when the transport's own device query fails, nothing is sent and the send is refused with a working retry", async () => {
    const refusals: MatrixSendRefusal[] = [];
    const { transport, read, room } = await rejoin({
      mode: 'last-joiner',
      senderIs: 'ana',
      first: 'ana',
      options: { refreshDevicesBeforeSend: { onSendRefused: (r) => refusals.push(r) } },
    });
    hs.failKeyQueries((fromSdk) => !fromSdk);
    const before = sends().length;
    transport.send(room, 'first after');
    await until('the refusal', () => refusals.length === 1, 5_000);
    expect(sends().length).toBe(before);
    hs.failKeyQueries(undefined);
    refusals[0]!.retry();
    expect(await readBy(read, room, 'first after')).toBe('first after');
  }, 60_000);

  it('a timeoutMs past the timer range is clamped, so the first send still goes out', async () => {
    const refusals: MatrixSendRefusal[] = [];
    const { transport, read, room } = await rejoin({
      mode: 'last-joiner',
      senderIs: 'ana',
      first: 'ana',
      options: { refreshDevicesBeforeSend: { timeoutMs: 3e9, onSendRefused: (r) => refusals.push(r) } },
    });
    transport.send(room, 'first after');
    expect(await readBy(read, room, 'first after')).toBe('first after');
    expect(refusals).toEqual([]);
  }, 60_000);

  it('the direct path checks the power levels again after the wait', async () => {
    const { transport, read, room, senderSession, S } = await rejoin({
      mode: 'last-joiner',
      senderIs: 'sarah',
      first: 'sarah',
      directEncrypted: true,
      options: { refreshDevicesBeforeSend: true },
    });
    hs.setQueryDelay(800);
    const before = sends().length;
    transport.send(room, 'locked');
    await new Promise((r) => setTimeout(r, 100));
    // The room turns relay-locked for the sender while the send waits.
    hs.setState(room, hs.register('ana'), 'm.room.power_levels', { users: { [hs.register('ana')]: 100 }, users_default: 50, events_default: 100, state_default: 50 });
    const at = hs.position();
    await until('the sender synced', () => hs.deliveredTo(senderSession.accessToken) >= at);
    await new Promise((r) => setTimeout(r, 3_000));
    expect(sends().filter((r) => r.user === S).length).toBe(before === 0 ? 0 : sends().slice(0, before).filter((r) => r.user === S).length);
    expect(await readBy(read, room, 'locked', 500)).toBe('unreadable');
  }, 60_000);

  it('on timeout sends nothing, refuses with a reason and a retry, and the retry sends once the devices are known', async () => {
    const refusals: MatrixSendRefusal[] = [];
    const pending: boolean[] = [];
    const { transport, read, room } = await rejoin({
      mode: 'last-joiner',
      senderIs: 'ana',
      first: 'ana',
      options: { refreshDevicesBeforeSend: { timeoutMs: 1_000, onPending: (p) => pending.push(p.pending), onSendRefused: (r) => refusals.push(r) } },
    });
    pending.length = 0;
    dirtyMarking = false; // the SDK's device refresh never lands
    const before = sends().length;
    transport.send(room, 'first after');
    await until('the refusal', () => refusals.length === 1, 5_000);
    expect(refusals[0]).toMatchObject({ threadId: room, code: 'unavailable', reason: DEVICES_NOT_SECURED });
    expect(typeof refusals[0]!.retry).toBe('function');
    expect(sends().length).toBe(before);
    expect(pending).toEqual([true, false]);
    dirtyMarking = true;
    refusals[0]!.retry();
    expect(await readBy(read, room, 'first after')).toBe('first after');
    expect(refusals).toHaveLength(1);
    expect(plaintextSends()).toEqual([]);
  }, 60_000);

  it('after a refusal, the check stops asking the SDK for devices', async () => {
    const refusals: MatrixSendRefusal[] = [];
    const { transport, room } = await rejoin({
      mode: 'last-joiner',
      senderIs: 'ana',
      first: 'ana',
      options: { refreshDevicesBeforeSend: { timeoutMs: 600, onSendRefused: (r) => refusals.push(r) } },
    });
    dirtyMarking = false;
    deviceAsks = 0;
    transport.send(room, 'refused');
    await until('the refusal', () => refusals.length === 1, 5_000);
    await new Promise((r) => setTimeout(r, 150));
    const calls = deviceAsks;
    expect(calls).toBeGreaterThan(1);
    await new Promise((r) => setTimeout(r, 500));
    expect(deviceAsks).toBe(calls);
  }, 60_000);

  it('a join during the check makes it check again before sending', async () => {
    const { transport, read, room, senderSession } = await rejoin({ mode: 'spec', senderIs: 'ana', first: 'ana', options: { refreshDevicesBeforeSend: true } });
    hs.setQueryDelay(500);
    const checks = gateChecks();
    transport.send(room, 'first after');
    await until('the check started', () => gateChecks() === checks + 1);
    const zoe = hs.register('zoe');
    hs.login(zoe);
    hs.join(room, zoe);
    const joined = hs.position();
    await until('the sender synced the join', () => hs.deliveredTo(senderSession.accessToken) >= joined);
    expect(await readBy(read, room, 'first after')).toBe('first after');
    expect(gateChecks()).toBe(checks + 2);
  }, 60_000);

  it('sends queued while the room is checked go out in order; each refused send gets its own refusal', async () => {
    const { transport, read, room } = await rejoin({ mode: 'last-joiner', senderIs: 'ana', first: 'ana', options: { refreshDevicesBeforeSend: true } });
    transport.send(room, 'one');
    transport.send(room, 'two');
    transport.send(room, 'three');
    expect(await readBy(read, room, 'three')).toBe('three');
    const bodies = (read.getRoom(room)?.getLiveTimeline().getEvents() ?? [])
      .filter((e) => e.getType() === 'm.room.message')
      .map((e) => e.getContent().body)
      .filter((b) => ['one', 'two', 'three'].includes(b));
    expect(bodies).toEqual(['one', 'two', 'three']);

    const refusals: MatrixSendRefusal[] = [];
    const second = await rejoin({
      mode: 'last-joiner',
      senderIs: 'ana',
      first: 'ana',
      options: { refreshDevicesBeforeSend: { timeoutMs: 800, onSendRefused: (r) => refusals.push(r) } },
    });
    dirtyMarking = false;
    second.transport.send(second.room, 'a');
    second.transport.send(second.room, 'b');
    await until('two refusals', () => refusals.length === 2, 5_000);
    expect(refusals.map((r) => r.threadId)).toEqual([second.room, second.room]);
  }, 90_000);

  it('a join or an invite makes the next send check again; a send with no change does not', async () => {
    const pending: boolean[] = [];
    const { transport, read, room, senderSession } = await rejoin({
      mode: 'spec',
      senderIs: 'ana',
      first: 'ana',
      options: { refreshDevicesBeforeSend: { onPending: (p) => pending.push(p.pending) } },
    });
    pending.length = 0;
    transport.send(room, 'first after');
    expect(await readBy(read, room, 'first after')).toBe('first after');
    expect(pending).toEqual([true, false]);
    const queries = queriesBy(senderSession.deviceId);
    transport.send(room, 'steady');
    expect(await readBy(read, room, 'steady')).toBe('steady');
    expect(queriesBy(senderSession.deviceId)).toBe(queries);
    expect(pending).toEqual([true, false]);

    hs.invite(room, senderSession.mxid, hs.register('zoe'));
    const invited = hs.position();
    await until('the sender synced the invite', () => hs.deliveredTo(senderSession.accessToken) >= invited);
    await new Promise((r) => setTimeout(r, 50));
    transport.send(room, 'after invite');
    expect(await readBy(read, room, 'after invite')).toBe('after invite');
    expect(pending).toEqual([true, false, true, false]);
    expect(queriesBy(senderSession.deviceId)).toBeGreaterThan(queries);
  }, 60_000);

  it('after stop(), a waiting send is dropped without a refusal, and a retry does nothing', async () => {
    const refusals: MatrixSendRefusal[] = [];
    const { transport, room } = await rejoin({
      mode: 'last-joiner',
      senderIs: 'ana',
      first: 'ana',
      options: { refreshDevicesBeforeSend: { timeoutMs: 600, onSendRefused: (r) => refusals.push(r) } },
    });
    dirtyMarking = false;
    transport.send(room, 'refused');
    await until('the refusal', () => refusals.length === 1, 5_000);
    transport.send(room, 'waiting');
    await new Promise((r) => setTimeout(r, 50));
    const before = sends().length;
    transport.stop();
    dirtyMarking = true;
    refusals[0]!.retry();
    await new Promise((r) => setTimeout(r, 1_200));
    expect(refusals).toHaveLength(1);
    expect(sends().length).toBe(before);
  }, 60_000);

  it('a photo waits too, and is refused through encryptedMedia.onSendRefused with a retry', async () => {
    const refusals: MatrixMediaRefusal[] = [];
    const { transport, read, room } = await rejoin({
      mode: 'last-joiner',
      senderIs: 'ana',
      first: 'ana',
      options: {
        refreshDevicesBeforeSend: { timeoutMs: 1_000 },
        encryptedMedia: { upload: async () => ({ ok: true, url: 'mxc://chat.example.org/cipher' }), onSendRefused: (r) => refusals.push(r) },
      },
    });
    dirtyMarking = false;
    const before = sends().length;
    const photo = { kind: 'image' as const, blob: new Blob([png(8, 8, 256)], { type: 'image/png' }), name: 'p.png', mimeType: 'image/png' };
    transport.sendMedia!(room, photo);
    await until('the refusal', () => refusals.length === 1, 5_000);
    expect(refusals[0]).toMatchObject({ threadId: room, code: 'unavailable', reason: DEVICES_NOT_SECURED });
    expect(sends().length).toBe(before);
    dirtyMarking = true;
    refusals[0]!.retry!();
    await until('the photo sent', () => sends().length > before, 10_000);
    expect(plaintextSends()).toEqual([]);
    const event = await (async () => {
      let found: sdk.MatrixEvent | undefined;
      await until('the photo readable', async () => {
        for (const e of read.getRoom(room)?.getLiveTimeline().getEvents() ?? []) {
          await read.decryptEventIfNeeded(e).catch(() => undefined);
          if (e.getType() === 'm.room.message' && e.getContent().msgtype === 'm.image') found = e;
        }
        return !!found;
      }, 6_000);
      return found!;
    })();
    expect(event.getContent().file?.url).toBe('mxc://chat.example.org/cipher');
  }, 60_000);
});

describe('refreshDevicesBeforeSend: off, or rooms it leaves alone', () => {
  async function steadyRoom(options: MatrixMessagingOptions | undefined, encrypted = true) {
    hs = e2eeHomeserver({ deviceLists: 'spec' });
    vi.stubGlobal('fetch', hs.fetch);
    const ANA = hs.register('ana');
    const SARAH = hs.register('sarah');
    const room = hs.createRoom(ANA, [{ type: NS.roomMarkerType, content: { tier: 'personal' } }], encrypted);
    hs.join(room, SARAH);
    const session = hs.login(ANA);
    const transport = await sender(session, options);
    const read = await reader(hs.login(SARAH));
    await until('both in', () => membership(read, room, ANA) === 'join');
    return { transport, read, room };
  }

  it('control: left out, false, or not true or an object, the transport never checks devices itself (as 3.6.0)', async () => {
    for (const value of [undefined, false, 'yes', 1, null]) {
      marks = 0;
      const options = value === undefined ? undefined : ({ refreshDevicesBeforeSend: value } as never);
      const { transport, read, room } = await steadyRoom(options);
      transport.send(room, `hello ${String(value)}`);
      expect(await readBy(read, room, `hello ${String(value)}`)).toBe(`hello ${String(value)}`);
      expect(gateChecks(), String(value)).toBe(0);
      expect(marks, String(value)).toBe(0);
      transport.stop();
    }
  }, 90_000);

  it('option on: a room without encryption sends without checking devices', async () => {
    const pending: boolean[] = [];
    const { transport, room } = await steadyRoom({ refreshDevicesBeforeSend: { onPending: (p) => pending.push(p.pending) } }, false);
    const before = sends().length;
    transport.send(room, 'plain room');
    await until('the send', () => sends().length > before);
    expect(gateChecks()).toBe(0);
    expect(pending).toEqual([]);
  }, 60_000);

  it('option on: the first send of the session checks the room, and when the devices are already known it does not mark them dirty', async () => {
    const { transport, read, room } = await steadyRoom({ refreshDevicesBeforeSend: true });
    marks = 0;
    transport.send(room, 'warm');
    expect(await readBy(read, room, 'warm')).toBe('warm');
    transport.send(room, 'hello');
    expect(await readBy(read, room, 'hello')).toBe('hello');
    expect(gateChecks()).toBe(1);
    expect(marks).toBe(0);
  }, 60_000);

  it('rejects hooks that are not functions', async () => {
    hs = e2eeHomeserver();
    vi.stubGlobal('fetch', hs.fetch);
    const session = hs.login(hs.register('ana'));
    for (const hook of ['onPending', 'onSendRefused']) {
      for (const value of ['x', 1, {}, null]) {
        await expect(
          createMatrixMessaging({ webId: 'https://id.example/ana', ...session, homeserverUrl: HS }, NS, {
            refreshDevicesBeforeSend: { [hook]: value } as never,
          }),
          `${hook}=${String(value)}`
        ).rejects.toThrow(`refreshDevicesBeforeSend.${hook} must be a function`);
      }
    }
  });
});
