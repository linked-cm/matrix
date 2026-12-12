import { describe, expect, it } from 'vitest';
import { toMessages, type RoomSnapshot, type TimelineItem } from '../src/mapping.js';
import { NS } from './fixtures.js';

// Review finding M1: an m.replace only counts when its (actor-resolved) sender
// is the sender of the event it replaces. The Matrix spec leaves this check to
// clients; homeservers accept a replacement from anyone who may post.

const ALICE = '@p_alice:chat.example.org';
const MALLORY = '@p_mallory:chat.example.org';
const BOTS = new Set(['@bot:chat.example.org']);

const room = (events: TimelineItem[]): RoomSnapshot => ({
  roomId: '!general:chat.example.org',
  name: 'General',
  isSpace: false,
  parentId: '!space:chat.example.org',
  encrypted: false,
  events,
});

const message = (id: string, sender: string, ts: number, body: string): TimelineItem => ({
  id,
  sender,
  senderName: sender === ALICE ? 'Alice' : 'Mallory',
  ts,
  type: 'm.room.message',
  content: { msgtype: 'm.text', body },
});

const edit = (id: string, sender: string, ts: number, target: string, body: string): TimelineItem => ({
  id,
  sender,
  ts,
  type: 'm.room.message',
  content: {
    msgtype: 'm.text',
    body: `* ${body}`,
    'm.new_content': { msgtype: 'm.text', body },
    'm.relates_to': { rel_type: 'm.replace', event_id: target },
  },
});

describe('edits count only from the original author (M1)', () => {
  it("ignores another member's replacement of Alice's message", () => {
    const [msg, ...rest] = toMessages(
      room([
        message('$a', ALICE, 1, 'Meet at 10'),
        edit('$m', MALLORY, 2, '$a', 'Meet me alone at the car park'),
      ]),
      ALICE,
      BOTS,
      NS
    );
    expect(rest).toEqual([]);
    expect(msg).toMatchObject({ id: '$a', text: 'Meet at 10' });
    expect(msg!.author.id).toBe(ALICE);
    expect(msg!.edited).toBeUndefined();
  });

  it("a later foreign edit does not hide the author's own latest edit", () => {
    const [msg] = toMessages(
      room([
        message('$a', ALICE, 1, 'Meet at 10'),
        edit('$e', ALICE, 2, '$a', 'Meet at 11'),
        edit('$m', MALLORY, 3, '$a', 'Meet me alone at the car park'),
      ]),
      ALICE,
      BOTS,
      NS
    );
    expect(msg).toMatchObject({ text: 'Meet at 11', edited: true });
  });

  it('control: the author can still edit their own message', () => {
    const [msg] = toMessages(
      room([message('$a', ALICE, 1, 'Meet at 10'), edit('$e', ALICE, 2, '$a', 'Meet at 11')]),
      MALLORY,
      BOTS,
      NS
    );
    expect(msg).toMatchObject({ author: { id: ALICE }, text: 'Meet at 11', edited: true });
  });
});
