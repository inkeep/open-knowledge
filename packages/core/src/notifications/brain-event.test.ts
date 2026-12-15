import { describe, expect, test } from 'vitest';
import {
  BrainNotificationAcknowledgementSchema,
  BrainNotificationEventSchema,
  NOTIFICATION_EVENT_THREAD_IDS_MAX,
} from './brain-event.ts';
import { commentMessageEventId } from './ids.ts';

const MESSAGE_ID = '0b9f6a0e-3a51-4c5e-9d0e-6b0f2f1f7d21';
const THREAD_ID = '7c1e2d3f-4a5b-4c6d-8e9f-0a1b2c3d4e5f';
const OTHER_THREAD_ID = '1d2e3f4a-5b6c-4d7e-8f9a-0b1c2d3e4f5a';
const DOC_ID = '9a8b7c6d-5e4f-4a3b-8c2d-1e0f9a8b7c6d';
const ALEX = 'usr_alex00000001';
const SAM = 'usr_sam000000001';
const PRIYA = 'usr_priya0000001';
const AGENT = 'agent-0123456789abcdef0123456789abcdef';

function messageEvent(overrides: Record<string, unknown> = {}) {
  return {
    type: 'comment.message',
    eventId: commentMessageEventId(MESSAGE_ID),
    actor: { kind: 'person', userId: ALEX },
    threadId: THREAD_ID,
    subjectTitle: 'Roadmap',
    recipients: [
      { userId: SAM, type: 'comment.mention' },
      { userId: PRIYA, type: 'comment.reply' },
    ],
    ...overrides,
  };
}

describe('project notification events', () => {
  test('a message event carries the actor, thread, title and each recipient with its kind', () => {
    expect(BrainNotificationEventSchema.parse(messageEvent())).toEqual({
      type: 'comment.message',
      eventId: MESSAGE_ID,
      actor: { kind: 'person', userId: ALEX },
      threadId: THREAD_ID,
      subjectTitle: 'Roadmap',
      recipients: [
        { userId: SAM, type: 'comment.mention' },
        { userId: PRIYA, type: 'comment.reply' },
      ],
    });
  });

  test('an agent actor carries the person who asked it, who may also be a recipient', () => {
    const event = messageEvent({
      actor: { kind: 'agent', agentId: AGENT, requesterId: SAM },
      recipients: [
        { userId: SAM, type: 'comment.reply' },
        { userId: ALEX, type: 'comment.reply' },
      ],
    });
    expect(BrainNotificationEventSchema.safeParse(event).success).toBe(true);
  });

  test('an agent actor with no recorded requester is accepted', () => {
    const event = messageEvent({ actor: { kind: 'agent', agentId: AGENT, requesterId: null } });
    expect(BrainNotificationEventSchema.safeParse(event).success).toBe(true);
  });

  test('a message event may carry the attribution of the write that caused it', () => {
    const attribution = {
      principalId: ALEX,
      clientId: 'ok-cli',
      connectionType: 'desktop_acp_cli',
      sessionId: 'chat-7f3a',
      sessionName: 'Claude Code',
    };
    expect(BrainNotificationEventSchema.parse(messageEvent({ attribution }))).toMatchObject({
      attribution,
    });
  });

  test('a browser write carries its person and connection type with no client or session', () => {
    const attribution = {
      principalId: ALEX,
      clientId: null,
      connectionType: 'browser',
      sessionId: null,
      sessionName: null,
    };
    expect(BrainNotificationEventSchema.parse(messageEvent({ attribution }))).toMatchObject({
      attribution,
    });
  });

  const cliAttribution = {
    principalId: ALEX,
    clientId: 'ok-cli',
    connectionType: 'cli',
    sessionId: 'chat-7f3a',
    sessionName: 'Claude Code',
  };

  test.each([
    ['an unknown connection type', { connectionType: 'api' }],
    ['a principal that is not a person', { principalId: AGENT }],
    ['a principal other than the person the actor names', { principalId: SAM }],
    ['an empty session id', { sessionId: '' }],
    ['a session name past its limit', { sessionName: 'x'.repeat(513) }],
    ['a NUL character, which storage cannot hold', { sessionName: 'Claude\u0000Code' }],
    ['a missing value', { sessionName: undefined }],
    ['an extra value', { requesterId: SAM }],
  ])('attribution with %s is rejected', (_label, change) => {
    expect(
      BrainNotificationEventSchema.safeParse(messageEvent({ attribution: cliAttribution })).success,
    ).toBe(true);
    const attribution = { ...cliAttribution, ...change };
    expect(BrainNotificationEventSchema.safeParse(messageEvent({ attribution })).success).toBe(
      false,
    );
  });

  test("an agent's attribution names the person who asked it, so an agent with no requester carries none", () => {
    const agent = (requesterId: string | null, principalId: string | null) =>
      BrainNotificationEventSchema.safeParse(
        messageEvent({
          actor: { kind: 'agent', agentId: AGENT, requesterId },
          attribution: { ...cliAttribution, principalId },
        }),
      ).success;
    expect(agent(ALEX, ALEX)).toBe(true);
    expect(agent(ALEX, SAM)).toBe(false);
    expect(agent(ALEX, null)).toBe(false);
    expect(agent(null, ALEX)).toBe(false);
    expect(agent(null, null)).toBe(false);
    expect(
      BrainNotificationEventSchema.safeParse(
        messageEvent({ actor: { kind: 'agent', agentId: AGENT, requesterId: null } }),
      ).success,
    ).toBe(true);
  });

  test('a missing document title is carried as null', () => {
    const parsed = BrainNotificationEventSchema.parse(messageEvent({ subjectTitle: null }));
    expect(parsed).toMatchObject({ subjectTitle: null });
  });

  test.each([
    ['body', { body: 'can you check this' }],
    ['text', { text: 'can you check this' }],
    ['commentText', { commentText: 'can you check this' }],
    ['excerpt', { excerpt: 'can you check this' }],
    ['message', { message: 'can you check this' }],
  ])('an event carrying %s is rejected', (_field, extra) => {
    expect(BrainNotificationEventSchema.safeParse(messageEvent(extra)).success).toBe(false);
  });

  test('comment text smuggled into a recipient or the actor is rejected', () => {
    const inRecipient = messageEvent({
      recipients: [{ userId: SAM, type: 'comment.mention', body: 'can you check this' }],
    });
    const inActor = messageEvent({
      actor: { kind: 'person', userId: ALEX, text: 'can you check this' },
    });
    expect(BrainNotificationEventSchema.safeParse(inRecipient).success).toBe(false);
    expect(BrainNotificationEventSchema.safeParse(inActor).success).toBe(false);
  });

  test('a person is never a recipient of their own message', () => {
    const event = messageEvent({ recipients: [{ userId: ALEX, type: 'comment.reply' }] });
    expect(BrainNotificationEventSchema.safeParse(event).success).toBe(false);
  });

  test('a recipient appears once per event, so a mention is not also a reply', () => {
    const event = messageEvent({
      recipients: [
        { userId: SAM, type: 'comment.mention' },
        { userId: SAM, type: 'comment.reply' },
      ],
    });
    expect(BrainNotificationEventSchema.safeParse(event).success).toBe(false);
  });

  test('a removed mention appears once per event', () => {
    const event = messageEvent({ recipients: [], removedMentionUserIds: [SAM, SAM] });
    expect(BrainNotificationEventSchema.safeParse(event).success).toBe(false);
  });

  test('a removed mention cannot also be a mention recipient', () => {
    const event = messageEvent({ removedMentionUserIds: [SAM] });
    expect(BrainNotificationEventSchema.safeParse(event).success).toBe(false);
  });

  test('a removed mention may remain a reply recipient', () => {
    const event = messageEvent({
      recipients: [{ userId: SAM, type: 'comment.reply' }],
      removedMentionUserIds: [SAM],
    });
    expect(BrainNotificationEventSchema.parse(event)).toEqual(event);
  });

  test.each([
    ['an agent id', 'agent-0123456789abcdef0123456789abcdef'],
    ['a local principal', 'local-6f1c0d7e-1d2b-4c59-8a7f-2a51b3f0d9e4'],
  ])('%s is never a recipient', (_label, userId) => {
    const event = messageEvent({ recipients: [{ userId, type: 'comment.reply' }] });
    expect(BrainNotificationEventSchema.safeParse(event).success).toBe(false);
  });

  test('a message event only records message notification kinds', () => {
    const event = messageEvent({ recipients: [{ userId: SAM, type: 'membership.added' }] });
    expect(BrainNotificationEventSchema.safeParse(event).success).toBe(false);
  });

  test('a thread id outside the subject id pattern is rejected for a message event', () => {
    const event = messageEvent({ threadId: 'thread/42' });
    expect(BrainNotificationEventSchema.safeParse(event).success).toBe(false);
  });

  test('a message deletion names the message whose notifications it removes', () => {
    const event = {
      type: 'comment.message_deleted',
      eventId: `comment.message_deleted:${MESSAGE_ID}`,
      threadId: THREAD_ID,
      messageEventId: commentMessageEventId(MESSAGE_ID),
    };
    expect(BrainNotificationEventSchema.parse(event)).toEqual(event);
  });

  test('a thread deletion names the thread it removes', () => {
    const event = {
      type: 'comment.thread_deleted',
      eventId: `comment.thread_deleted:${THREAD_ID}`,
      threadId: THREAD_ID,
    };
    expect(BrainNotificationEventSchema.parse(event)).toEqual(event);
  });

  test("a document deletion names the deleted document's comment threads", () => {
    const event = {
      type: 'comment.document_deleted',
      eventId: `comment.document_deleted:${DOC_ID}:0`,
      threadIds: [THREAD_ID, OTHER_THREAD_ID],
    };
    expect(BrainNotificationEventSchema.parse(event)).toEqual(event);
  });

  test('a document deletion names between one and the per-event maximum of threads', () => {
    const threadIds = (count: number) =>
      Array.from({ length: count }, (_, index) => `thread-${String(index).padStart(4, '0')}`);
    const event = (count: number) => ({
      type: 'comment.document_deleted',
      eventId: `comment.document_deleted:${DOC_ID}:0`,
      threadIds: threadIds(count),
    });
    expect(BrainNotificationEventSchema.safeParse(event(0)).success).toBe(false);
    expect(BrainNotificationEventSchema.safeParse(event(1)).success).toBe(true);
    expect(
      BrainNotificationEventSchema.safeParse(event(NOTIFICATION_EVENT_THREAD_IDS_MAX)).success,
    ).toBe(true);
    expect(
      BrainNotificationEventSchema.safeParse(event(NOTIFICATION_EVENT_THREAD_IDS_MAX + 1)).success,
    ).toBe(false);
  });

  test('a document deletion carries valid thread ids only and no other field', () => {
    const base = {
      type: 'comment.document_deleted',
      eventId: `comment.document_deleted:${DOC_ID}:0`,
      threadIds: [THREAD_ID],
    };
    expect(
      BrainNotificationEventSchema.safeParse({
        ...base,
        threadIds: ['comment_thread:6f1c0d7e-1d2b-4c59-8a7f-2a51b3f0d9e4'],
      }).success,
    ).toBe(false);
    expect(
      BrainNotificationEventSchema.safeParse({ ...base, subjectTitle: 'Roadmap' }).success,
    ).toBe(false);
  });

  test('an unknown event type is rejected', () => {
    expect(
      BrainNotificationEventSchema.safeParse(messageEvent({ type: 'comment.resolved' })).success,
    ).toBe(false);
  });
});

describe('project notification acknowledgement', () => {
  test('lists the received event ids', () => {
    expect(BrainNotificationAcknowledgementSchema.parse({ received: [MESSAGE_ID] })).toEqual({
      received: [MESSAGE_ID],
    });
  });

  test('rejects anything but event ids', () => {
    expect(BrainNotificationAcknowledgementSchema.safeParse({ received: ['a b'] }).success).toBe(
      false,
    );
    expect(
      BrainNotificationAcknowledgementSchema.safeParse({ received: [], extra: 1 }).success,
    ).toBe(false);
  });
});
