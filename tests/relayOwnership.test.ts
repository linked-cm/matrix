import { describe, expect, it, vi } from 'vitest';
import {
  createMatrixEnforcedSendHandler,
  matrixEventActorOf,
  type MatrixEnforcedSendOptions,
} from '../src/backend/enforcement.js';
import { createMatrixModerationHandler } from '../src/backend/moderation.js';
import type { MatrixSessionResponse } from '../src/backend/routes.js';

// Review finding M2: the relay dispatches with its own power, so the relay
// route must refuse a redaction or edit of an event the caller did not write.

const ROOM = '!moderated:chat.example.org';
const RELAY = '@relay:chat.example.org';
const ALICE = { id: '@p_alice:chat.example.org', name: 'Alice' };
const MALLORY = { id: '@p_mallory:chat.example.org', name: 'Mallory' };

// What the homeserver holds: Alice's message, carried by the relay.
const TIMELINE: Record<string, { sender: string; content: Record<string, unknown> }> = {
  '$alice-event': {
    sender: RELAY,
    content: { msgtype: 'm.text', body: 'hi', 'cm.linked.actor': ALICE },
  },
};

function mockRes(): MatrixSessionResponse & { statusCode: number; body: unknown } {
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

const redaction = (eventId: string) => ({
  roomId: ROOM,
  eventType: 'm.room.redaction',
  content: { redacts: eventId },
});

const edit = (eventId: string) => ({
  roomId: ROOM,
  eventType: 'm.room.message',
  content: {
    msgtype: 'm.text',
    body: '* rewritten',
    'm.new_content': { msgtype: 'm.text', body: 'rewritten' },
    'm.relates_to': { rel_type: 'm.replace', event_id: eventId },
  },
});

function handlerFor(
  actor: { id: string; name: string },
  over: Partial<MatrixEnforcedSendOptions> = {}
) {
  const dispatch = vi.fn(async () => ({ eventId: '$relayed' }));
  const handler = createMatrixEnforcedSendHandler({
    resolveWebId: () => `https://id.example/${actor.name.toLowerCase()}`,
    resolveActor: () => actor,
    // README-style authorize: room only, no ownership check.
    authorize: () => ({ allowed: true }),
    controls: [{ id: 'safety', evaluate: () => ({ allowed: true }) }],
    dispatch,
    resolveEventActor: ({ eventId }) => {
      const raw = TIMELINE[eventId];
      return raw ? matrixEventActorOf(raw, { relayUserIds: [RELAY] }) : undefined;
    },
    ...over,
  });
  return { handler, dispatch };
}

describe('relay route refuses changes to other people\'s events (M2)', () => {
  it("refuses Mallory's relayed redaction of Alice's event", async () => {
    const { handler, dispatch } = handlerFor(MALLORY);
    const res = mockRes();
    await handler({ body: redaction('$alice-event') }, res);
    expect(res.statusCode).toBe(403);
    expect(res.body).toEqual({ error: 'not-event-owner' });
    expect(dispatch).not.toHaveBeenCalled();
  });

  it("refuses Mallory's relayed edit of Alice's event", async () => {
    const { handler, dispatch } = handlerFor(MALLORY);
    const res = mockRes();
    await handler({ body: edit('$alice-event') }, res);
    expect(res.statusCode).toBe(403);
    expect(res.body).toEqual({ error: 'not-event-owner' });
    expect(dispatch).not.toHaveBeenCalled();
  });

  it('refuses an unknown target and a redaction that names no target', async () => {
    const { handler, dispatch } = handlerFor(ALICE);
    const unknown = mockRes();
    await handler({ body: redaction('$missing') }, unknown);
    expect(unknown.statusCode).toBe(403);
    const empty = mockRes();
    await handler({ body: { roomId: ROOM, eventType: 'm.room.redaction', content: {} } }, empty);
    expect(empty.statusCode).toBe(400);
    expect(dispatch).not.toHaveBeenCalled();
  });

  it('fails closed when the owner lookup throws', async () => {
    const { handler, dispatch } = handlerFor(ALICE, {
      resolveEventActor: () => Promise.reject(new Error('homeserver down')),
    });
    const res = mockRes();
    await handler({ body: redaction('$alice-event') }, res);
    expect(res.statusCode).toBe(503);
    expect(res.body).toEqual({ error: 'matrix-event-owner-unavailable' });
    expect(dispatch).not.toHaveBeenCalled();
  });

  it('control: Alice can still redact and edit her own event', async () => {
    const { handler, dispatch } = handlerFor(ALICE);
    for (const body of [redaction('$alice-event'), edit('$alice-event')]) {
      const res = mockRes();
      await handler({ body }, res);
      expect(res.body).toEqual({ event_id: '$relayed' });
    }
    expect(dispatch).toHaveBeenCalledTimes(2);
  });

  it('control: messages, replies and reactions to others are not ownership-checked', async () => {
    const resolveEventActor = vi.fn(() => ALICE.id);
    const { handler, dispatch } = handlerFor(MALLORY, { resolveEventActor });
    const bodies = [
      { roomId: ROOM, eventType: 'm.room.message', content: { msgtype: 'm.text', body: 'hello' } },
      {
        roomId: ROOM,
        eventType: 'm.room.message',
        content: { msgtype: 'm.text', body: 'reply', 'm.relates_to': { 'm.in_reply_to': { event_id: '$alice-event' } } },
      },
      {
        roomId: ROOM,
        eventType: 'm.reaction',
        content: { 'm.relates_to': { rel_type: 'm.annotation', event_id: '$alice-event', key: '👍' } },
      },
    ];
    for (const body of bodies) {
      const res = mockRes();
      await handler({ body }, res);
      expect(res.body).toEqual({ event_id: '$relayed' });
    }
    expect(dispatch).toHaveBeenCalledTimes(3);
    expect(resolveEventActor).not.toHaveBeenCalled();
  });

  it('runs authorize before resolveEventActor so non-members never probe event authorship', async () => {
    const resolveEventActor = vi.fn(() => ALICE.id);
    const { handler, dispatch } = handlerFor(MALLORY, {
      authorize: () => ({ allowed: false, status: 403, error: 'not-a-room-member' }),
      resolveEventActor,
    });
    const res = mockRes();
    await handler({ body: redaction('$alice-event') }, res);
    expect(res.statusCode).toBe(403);
    expect(res.body).toEqual({ error: 'not-a-room-member' });
    expect(resolveEventActor).not.toHaveBeenCalled();
    expect(dispatch).not.toHaveBeenCalled();
  });

  it('fails closed at construction when resolveEventActor is omitted', () => {
    expect(() => handlerFor(MALLORY, { resolveEventActor: undefined })).toThrow(/resolveEventActor/);
  });

  it("control: a moderator's authorized redaction still works through the moderation route", async () => {
    const redact = vi.fn();
    const handler = createMatrixModerationHandler({
      resolveWebId: () => 'https://id.example/moderator',
      authorize: () => ({ allowed: true }),
      redact,
    });
    const res = mockRes();
    await handler({ body: { roomId: ROOM, eventId: '$alice-event', action: 'redact' } }, res);
    expect(res.statusCode).toBe(200);
    expect(redact).toHaveBeenCalledWith(
      expect.objectContaining({ roomId: ROOM, eventId: '$alice-event' })
    );
  });
});

describe('matrixEventActorOf', () => {
  it('uses the stamp only on events a relay sent', () => {
    expect(matrixEventActorOf(TIMELINE['$alice-event']!, { relayUserIds: [RELAY] })).toBe(ALICE.id);
    // A member cannot claim someone else's authorship by adding a stamp.
    expect(
      matrixEventActorOf(
        { sender: MALLORY.id, content: { body: 'x', 'cm.linked.actor': ALICE } },
        { relayUserIds: [RELAY] }
      )
    ).toBe(MALLORY.id);
    expect(matrixEventActorOf({ sender: RELAY, content: {} }, { relayUserIds: [RELAY] })).toBe(RELAY);
    expect(matrixEventActorOf({ content: {} }, { relayUserIds: [RELAY] })).toBeUndefined();
  });
});

describe('relay route refuses an actor stamp at any depth (PR 17 review F2)', () => {
  it("refuses Mallory's own edit that carries Alice's stamp inside m.new_content", async () => {
    const { handler, dispatch } = handlerFor(MALLORY, { resolveEventActor: () => MALLORY.id });
    const body = edit('$mallory-event');
    (body.content['m.new_content'] as Record<string, unknown>)['cm.linked.actor'] = ALICE;
    const res = mockRes();
    await handler({ body }, res);
    expect(res.statusCode).toBe(400);
    expect(res.body).toEqual({ error: 'invalid-matrix-event' });
    expect(dispatch).not.toHaveBeenCalled();
  });

  it('refuses a stamp nested in arrays', async () => {
    const { handler, dispatch } = handlerFor(MALLORY);
    const res = mockRes();
    await handler(
      { body: { roomId: ROOM, eventType: 'org.example.card', content: { items: [{ deep: [{ 'cm.linked.actor': ALICE }] }] } } },
      res
    );
    expect(res.statusCode).toBe(400);
    expect(dispatch).not.toHaveBeenCalled();
  });

  it('control: an edit without a stamp is still relayed, and the relay stamps only the top level', async () => {
    const { handler, dispatch } = handlerFor(MALLORY, { resolveEventActor: () => MALLORY.id });
    const res = mockRes();
    await handler({ body: edit('$mallory-event') }, res);
    expect(res.body).toEqual({ event_id: '$relayed' });
    const sent = (dispatch.mock.calls[0] as unknown as [{ content: Record<string, unknown> }])[0].content;
    expect(sent['cm.linked.actor']).toEqual(MALLORY);
    expect(sent['m.new_content']).not.toHaveProperty('cm.linked.actor');
  });
});
