import { describe, expect, it, vi } from 'vitest';
import { assertMatrixEnforcement } from '../src/enforcement.js';
import {
  createMatrixEnforcedSendHandler,
  createModeratedRoomPowerLevels,
  type MatrixEnforcementControl,
} from '../src/backend/enforcement.js';
import type { MatrixSessionResponse } from '../src/backend/routes.js';

const WEB_ID = 'https://id.example/alice';
const ACTOR = { id: '@alice:chat.example.org', name: 'Alice' };
const EVENT = {
  roomId: '!room:chat.example.org',
  eventType: 'm.room.message',
  content: { msgtype: 'm.text', body: 'Peace begins with us.' },
};

function mockRes(): MatrixSessionResponse & {
  statusCode: number;
  body: unknown;
} {
  return {
    statusCode: 200,
    body: undefined,
    status(code: number) {
      this.statusCode = code;
      return this;
    },
    json(payload: unknown) {
      this.body = payload;
      return this;
    },
  };
}

const allowControl = (): MatrixEnforcementControl => ({
  id: 'safety',
  evaluate: () => ({ allowed: true }),
});

describe('createMatrixEnforcedSendHandler', () => {
  it('requires at least one real control and resolveEventActor', () => {
    const base = {
      resolveWebId: () => WEB_ID,
      resolveActor: () => ACTOR,
      resolveEventActor: () => ACTOR.id,
      authorize: () => ({ allowed: true }),
      dispatch: async () => ({ eventId: '$sent' }),
    };
    expect(() =>
      createMatrixEnforcedSendHandler({ ...base, controls: [] })
    ).toThrow(/at least one control/);
    expect(() =>
      createMatrixEnforcedSendHandler({
        ...base,
        resolveEventActor: undefined as never,
        controls: [allowControl()],
      })
    ).toThrow(/resolveEventActor/);
  });

  it('derives identity from the session and rejects injected identity', async () => {
    const dispatch = vi.fn(async () => ({ eventId: '$sent' }));
    const handler = createMatrixEnforcedSendHandler({
      resolveWebId: () => WEB_ID,
      resolveActor: () => ACTOR,
      resolveEventActor: () => ACTOR.id,
      authorize: () => ({ allowed: true }),
      controls: [allowControl()],
      dispatch,
    });
    for (const key of ['webId', 'callerId', 'senderId', 'userId', 'mxid']) {
      const res = mockRes();
      await handler({ body: { ...EVENT, [key]: 'attacker' } }, res);
      expect(res.statusCode).toBe(400);
      expect(res.body).toEqual({ error: 'identity-from-session-only' });
    }
    expect(dispatch).not.toHaveBeenCalled();
  });

  it('runs authorization and every active control before relay dispatch', async () => {
    const evaluate = vi.fn(() => ({ allowed: true }));
    const dispatch = vi.fn(async () => ({ eventId: '$sent' }));
    const handler = createMatrixEnforcedSendHandler({
      resolveWebId: () => WEB_ID,
      resolveActor: () => ACTOR,
      resolveEventActor: () => ACTOR.id,
      authorize: () => ({ allowed: true }),
      controls: [{ id: 'safety', evaluate }],
      dispatch,
    });
    const res = mockRes();
    await handler({ body: EVENT }, res);
    expect(res.body).toEqual({ event_id: '$sent' });
    expect(evaluate).toHaveBeenCalledWith(
      expect.objectContaining({ callerId: WEB_ID })
    );
    expect(dispatch).toHaveBeenCalledWith(
      expect.objectContaining({
        actor: ACTOR,
        content: expect.objectContaining({ 'cm.linked.actor': ACTOR }),
      })
    );
  });

  it('silently suppresses a denied event with a success-shaped response', async () => {
    const dispatch = vi.fn(async () => ({ eventId: '$sent' }));
    const onDenied = vi.fn();
    const handler = createMatrixEnforcedSendHandler({
      resolveWebId: () => WEB_ID,
      resolveActor: () => ACTOR,
      resolveEventActor: () => ACTOR.id,
      authorize: () => ({ allowed: true }),
      controls: [
        { id: 'safety', evaluate: () => ({ allowed: false, silent: true }) },
      ],
      dispatch,
      onDenied,
      syntheticEventId: () => '$synthetic',
    });
    const res = mockRes();
    await handler({ body: EVENT }, res);
    expect(res.statusCode).toBe(200);
    expect(res.body).toEqual({ event_id: '$synthetic' });
    expect(dispatch).not.toHaveBeenCalled();
    expect(onDenied).toHaveBeenCalledWith(
      expect.objectContaining({ callerId: WEB_ID }),
      expect.objectContaining({ silent: true }),
      'safety'
    );
  });

  it('fails closed when a control is unavailable', async () => {
    const dispatch = vi.fn(async () => ({ eventId: '$sent' }));
    const handler = createMatrixEnforcedSendHandler({
      resolveWebId: () => WEB_ID,
      resolveActor: () => ACTOR,
      resolveEventActor: () => ACTOR.id,
      authorize: () => ({ allowed: true }),
      controls: [
        { id: 'safety', evaluate: () => Promise.reject(new Error('down')) },
      ],
      dispatch,
    });
    const res = mockRes();
    await handler({ body: EVENT }, res);
    expect(res.statusCode).toBe(503);
    expect(res.body).toEqual({ error: 'matrix-control-unavailable' });
    expect(dispatch).not.toHaveBeenCalled();
  });
});

describe('relay enforcement contract', () => {
  it('creates power levels that deny members and permit the relay', () => {
    const levels = createModeratedRoomPowerLevels({
      relayUserId: '@relay:chat.example.org',
      memberUserIds: ['@alice:chat.example.org'],
    });
    expect(levels.events_default).toBe(50);
    expect(levels.users).toEqual({
      '@relay:chat.example.org': 100,
      '@alice:chat.example.org': 0,
    });
  });

  it('refuses clients that require a missing or different enforcement policy', () => {
    expect(() => assertMatrixEnforcement({}, true)).toThrow(
      /required but unavailable/
    );
    const session = {
      enforcement: {
        mode: 'relay' as const,
        policyId: 'peace-safety-v1',
        sendRoute: '/api/matrix/send',
      },
    };
    expect(() =>
      assertMatrixEnforcement(session, { policyId: 'other' })
    ).toThrow(/policy mismatch/);
    expect(() =>
      assertMatrixEnforcement(session, { policyId: 'peace-safety-v1' })
    ).not.toThrow();

    expect(() =>
      assertMatrixEnforcement(
        { enforcement: { ...session.enforcement, sendRoute: '   ' } },
        true
      )
    ).toThrow(/required but unavailable/);
    expect(() =>
      assertMatrixEnforcement(
        { enforcement: { ...session.enforcement, policyId: '   ' } },
        true
      )
    ).toThrow(/required but unavailable/);
    expect(() =>
      assertMatrixEnforcement(
        {
          enforcement: {
            ...session.enforcement,
            allowDirectEncryptedRooms: 'false' as any,
          },
        },
        true
      )
    ).toThrow(/allowDirectEncryptedRooms must be boolean/);
  });
});

describe('createModeratedRoomPowerLevels and relay identities', () => {
  it('refuses a relay identity among the members (control: main ids are fine)', async () => {
    const { createModeratedRoomPowerLevels } = await import('../src/backend/index.js');
    expect(() =>
      createModeratedRoomPowerLevels({ relayUserId: '@relay:x', memberUserIds: ['@p_r_abcdefghijklmnopqrstuvwxyz:x'] }),
    ).toThrow(/relay identities/);
    expect(createModeratedRoomPowerLevels({ relayUserId: '@relay:x', memberUserIds: ['@p_abcdefghijklmnopqrstuvwxyz:x', '!p_r_abcdefghijklmnopqrstuvwxyz:x'] }).users).toEqual({
      '@relay:x': 100,
      '@p_abcdefghijklmnopqrstuvwxyz:x': 0,
      '!p_r_abcdefghijklmnopqrstuvwxyz:x': 0,
    });
  });

  it('hasKeyAtAnyDepth handles large arrays without overflowing the stack', async () => {
    const { hasKeyAtAnyDepth } = await import('../src/backend/enforcement.js');
    const big = Array.from({ length: 250_000 }, () => 0);
    expect(hasKeyAtAnyDepth(big, 'cm.linked.actor')).toBe(false);
    expect(hasKeyAtAnyDepth([...big, { 'cm.linked.actor': { id: 'x' } }], 'cm.linked.actor')).toBe(true);
  });

  it('hardens createModeratedRoomPowerLevels, actorStampOf, isTrustedRelaySender, and eventShapeProblem', async () => {
    const { createModeratedRoomPowerLevels, eventShapeProblem, changedEventOf, roomIdProblem } = await import('../src/backend/enforcement.js');
    const { actorStampOf, isTrustedRelaySender } = await import('../src/enforcement.js');
    const levels = createModeratedRoomPowerLevels({
      relayUserId: '@relay:x',
      memberUserIds: ['@p_abcdefghijklmnopqrstuvwxyz:x', '@relay:x'],
    });
    expect((levels.users as Record<string, number>)['@relay:x']).toBe(100);
    expect(levels.notifications).toEqual({ room: 100 });
    expect(() => createModeratedRoomPowerLevels({ relayUserId: '@p_r_abcdefghijklmnopqrstuvwxyz:x' })).toThrow();
    expect(() => createModeratedRoomPowerLevels({ relayUserId: '@relay:x', memberUserIds: [' @p_r_abcdefghijklmnopqrstuvwxyz:x'] })).toThrow();
    expect(() => createModeratedRoomPowerLevels({ relayUserId: '@relay:x', sendLevel: Number.NaN })).toThrow();
    expect(actorStampOf({ 'cm.linked.actor': { id: '   ' } })).toBeUndefined();
    expect(actorStampOf(Object.create({ 'cm.linked.actor': { id: '@spoof:x' } }))).toBeUndefined();
    expect(isTrustedRelaySender('', new Set(['']))).toBe(false);
    expect(roomIdProblem('!')).toBeDefined();
    expect(eventShapeProblem({ roomId: '!r:x', eventType: 'm.room.message', content: {}, transactionId: '   ' }, 1024)).toBeDefined();
    expect(changedEventOf({ eventType: 'm.room.redaction', content: { redacts: '   ' } })).toBeNull();
    const { createMatrixEnforcedSendHandler } = await import('../src/backend/enforcement.js');
    expect(() =>
      createMatrixEnforcedSendHandler({
        resolveWebId: () => 'https://id.example/a',
        resolveActor: () => ({ id: '@a:x' }),
        authorize: () => ({ allowed: true }),
        resolveEventActor: () => '@a:x',
        controls: [{ id: 'c1', evaluate: () => ({ allowed: true }) }],
        dispatch: () => ({ eventId: '$e' }),
        actorContentField: '   ',
      }),
    ).toThrow(/actorContentField/);
    const handler = createMatrixEnforcedSendHandler({
      resolveWebId: () => 'https://id.example/a',
      resolveActor: () => ({ id: '@a:x' }),
      authorize: () => ({ allowed: true }),
      resolveEventActor: () => '@a:x',
      controls: [{
        id: 'mutator',
        evaluate: (ev: any) => {
          ev.content['m.relates_to'].event_id = '$bobs';
          return { allowed: true };
        },
      }],
      dispatch: () => ({ eventId: '$e' }),
    });
    let status = 0;
    const res = { status(c: number) { status = c; return this; }, json() { return this; } };
    await handler(
      { body: { roomId: '!r:x', eventType: 'm.room.message', content: { body: '* x', 'm.relates_to': { rel_type: 'm.replace', event_id: '$mine' } } } },
      res,
    );
    expect(status).toBe(400);
  });

  it('snapshots pre-parsed JSON without structuredClone, blocks getter/Map/mutation bypasses, and validates power/field rules', async () => {
    const {
      createMatrixEnforcedSendHandler,
      createModeratedRoomPowerLevels,
      eventShapeProblem,
      matrixEventActorOf,
      roomIdProblem,
    } = await import('../src/backend/enforcement.js');
    const { assertMatrixEnforcement, utf8JsonBytes } = await import('../src/enforcement.js');
    const { readFileSync } = await import('node:fs');

    expect(() => utf8JsonBytes(undefined)).toThrow(TypeError);
    expect(() => createModeratedRoomPowerLevels({ relayUserId: '@relay:x', memberLevel: 0, stateLevel: 0 })).toThrow();
    expect(roomIdProblem('!   ')).toBeDefined();
    expect(eventShapeProblem({ roomId: '!r:x', eventType: ' m.room.message', content: {} }, 1024)).toBeDefined();
    expect(eventShapeProblem({ roomId: '!r:x', eventType: 'm.room.message', content: {}, transactionId: 't1 ' }, 1024)).toBeDefined();
    expect(
      matrixEventActorOf(
        { sender: '@relay:x', content: { 'cm.linked.actor': { id: '@a:x' }, '': { id: '@spoof:x' } } },
        { relayUserIds: ['@relay:x'], actorContentField: '   ' },
      ),
    ).toBe('@a:x');
    expect(() =>
      assertMatrixEnforcement(
        { enforcement: { mode: 'relay', policyId: 'p', sendRoute: '/send', actorContentField: '   ' } },
        true,
      ),
    ).toThrow(/actorContentField/);

    const dispatched: Array<Record<string, unknown>> = [];
    const makeHandler = (extra: Partial<Parameters<typeof createMatrixEnforcedSendHandler>[0]> = {}) =>
      createMatrixEnforcedSendHandler({
        resolveWebId: () => 'https://id.example/a',
        resolveActor: () => ({ id: '@a:x' }),
        authorize: () => ({ allowed: true }),
        resolveEventActor: () => '@a:x',
        controls: [{ id: 'c1', evaluate: () => ({ allowed: true }) }],
        dispatch: (ev) => {
          dispatched.push(ev as unknown as Record<string, unknown>);
          return { eventId: '$e1' };
        },
        maxContentBytes: 512,
        ...extra,
      });
    const call = async (h: ReturnType<typeof makeHandler>, body: unknown) => {
      let status = 0;
      const res = { status(c: number) { status = c; return this; }, json() { return this; } };
      await h({ body }, res);
      return status;
    };

    // Non-cloneable pre-parsed bodies (function, Symbol, toJSON) never throw DataCloneError.
    const h = makeHandler();
    expect(await call(h, { roomId: '!r:x', eventType: 'm.room.message', content: { body: 'ok', fn: () => {} } })).toBe(200);
    expect(await call(h, { roomId: '!r:x', eventType: 'm.room.message', content: { body: 'ok', sym: Symbol('s') } })).toBe(200);
    expect(
      await call(h, {
        roomId: '!r:x',
        eventType: 'm.room.message',
        content: { body: 'ok', toJSON: () => ({ body: 'ok', 'cm.linked.actor': { id: '@victim:x' } }) },
      }),
    ).toBe(400);

    // Stateful getter and Map cannot smuggle a nested actor stamp.
    let reads = 0;
    const getterContent: Record<string, unknown> = { body: 'ok' };
    Object.defineProperty(getterContent, 'm.new_content', {
      enumerable: true,
      get() {
        reads += 1;
        return reads === 1 ? { body: 'clean' } : { body: 'evil', 'cm.linked.actor': { id: '@victim:x' } };
      },
    });
    expect(await call(h, { roomId: '!r:x', eventType: 'm.room.message', content: getterContent })).toBe(200);
    expect(reads).toBe(1);
    expect(await call(h, { roomId: '!r:x', eventType: 'm.room.message', content: { body: 'ok', m: new Map([['cm.linked.actor', 1]]) } })).toBe(200);

    // Post-parse mutation in authorize or controls (nested stamp, oversize, roomId, actor.id) returns 400.
    for (const mutate of [
      (ev: any) => { ev.content['m.new_content'] = { 'cm.linked.actor': { id: '@victim:x' } }; },
      (ev: any) => { ev.content.body = 'x'.repeat(600); },
      (ev: any) => { ev.roomId = '!other:x'; },
      (ev: any) => { ev.actor = { id: '@victim:x' }; },
    ]) {
      const hAuth = makeHandler({ authorize: (ev) => { mutate(ev); return { allowed: true }; } });
      const hCtrl = makeHandler({ controls: [{ id: 'm', evaluate: (ev) => { mutate(ev); return { allowed: true }; } }] });
      expect(await call(hAuth, { roomId: '!r:x', eventType: 'm.room.message', content: { body: 'ok' } })).toBe(400);
      expect(await call(hCtrl, { roomId: '!r:x', eventType: 'm.room.message', content: { body: 'ok' } })).toBe(400);
    }

    // backend/enforcement source must not import bridge.js or node: builtins.
    const src = readFileSync(new URL('../src/backend/enforcement.ts', import.meta.url), 'utf8');
    expect(src).not.toMatch(/from\s+['"](?:\.\/bridge\.js|node:)/);

    // authorize returning a toJSON()-divergent content object cannot bypass controls,
    // and mutating event.callerId returns 400.
    const hToJson = makeHandler({
      authorize: (ev: any) => {
        ev.content = { body: 'clean', toJSON: () => ({ body: 'FORBIDDEN' }) };
        return { allowed: true };
      },
      controls: [{
        id: 'block-forbidden',
        evaluate: (ev) => (String(ev.content.body).includes('FORBIDDEN') ? { allowed: false, status: 403, error: 'blocked' } : { allowed: true }),
      }],
    });
    const dispatchedBefore = dispatched.length;
    expect(await call(hToJson, { roomId: '!r:x', eventType: 'm.room.message', content: { body: 'hi' } })).toBe(403);
    expect(dispatched).toHaveLength(dispatchedBefore);

    const hCaller = makeHandler({
      authorize: (ev: any) => {
        ev.callerId = 'https://spoofed.example/victim';
        return { allowed: true };
      },
    });
    expect(await call(hCaller, { roomId: '!r:x', eventType: 'm.room.message', content: { body: 'hi' } })).toBe(400);

    // relayLevel < stateLevel is rejected (control: relayLevel === stateLevel succeeds).
    expect(() =>
      createModeratedRoomPowerLevels({
        relayUserId: '@relay:x',
        memberLevel: 0,
        sendLevel: 50,
        relayLevel: 50,
        stateLevel: 100,
      }),
    ).toThrow();
    expect(() =>
      createModeratedRoomPowerLevels({
        relayUserId: '@relay:x',
        memberLevel: 0,
        sendLevel: 50,
        relayLevel: 100,
        stateLevel: 100,
      }),
    ).not.toThrow();

    // roomIdProblem rejects trailing whitespace and space after '!' (control: valid room id passes).
    expect(roomIdProblem('!room:x ')).toBeDefined();
    expect(roomIdProblem('! room:x')).toBeDefined();
    expect(roomIdProblem(' !room:x')).toBeDefined();
    expect(roomIdProblem('!room:x')).toBeUndefined();
  });
});
