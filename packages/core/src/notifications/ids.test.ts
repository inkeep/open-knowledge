import { describe, expect, test } from 'vitest';
import {
  commentMessageEventId,
  commentThreadSubject,
  knownNotificationSubject,
  NOTIFICATION_EVENT_ID_MAX_LENGTH,
  NotificationEventIdSchema,
  NotificationSubjectIdSchema,
  NotificationSubjectSchema,
  NotificationUserIdSchema,
} from './ids.ts';

const MESSAGE_ID = '0b9f6a0e-3a51-4c5e-9d0e-6b0f2f1f7d21';
const USER_ID = 'usr_yt3kq9w2zr8m';

describe('notification subjects', () => {
  test('a comment thread subject is the kind and the thread id', () => {
    expect(commentThreadSubject('thread-42')).toEqual({ kind: 'comment_thread', id: 'thread-42' });
  });

  test('the subject schema accepts every kind with a valid id', () => {
    expect(
      NotificationSubjectSchema.parse({
        kind: 'project',
        id: '6f1c0d7e-1d2b-4c59-8a7f-2a51b3f0d9e4',
      }),
    ).toEqual({ kind: 'project', id: '6f1c0d7e-1d2b-4c59-8a7f-2a51b3f0d9e4' });
    expect(NotificationSubjectSchema.parse(commentThreadSubject('thread-42'))).toEqual({
      kind: 'comment_thread',
      id: 'thread-42',
    });
  });

  test.each([
    { kind: 'comment_thread', id: '' },
    { kind: 'folder', id: 'abc' },
    { kind: 'comment_thread', id: 'a/b' },
    { kind: 'comment_thread', id: 'x'.repeat(129) },
    { kind: 'comment_thread', id: 'abc', extra: true },
    'comment_thread:abc',
  ])('%j is not a subject', (value) => {
    expect(NotificationSubjectSchema.safeParse(value).success).toBe(false);
  });

  test.each(['thread-42', 'a.b_c-d', 'x'.repeat(128)])('%j is a subject id', (value) => {
    expect(NotificationSubjectIdSchema.safeParse(value).success).toBe(true);
  });

  test('a known subject from a response narrows to its kind and id, dropping extra keys', () => {
    expect(knownNotificationSubject({ kind: 'workspace', id: 'ws-1' })).toEqual({
      kind: 'workspace',
      id: 'ws-1',
    });
    const withExtra = { kind: 'comment_thread', id: 'thread-42', added: 'later' };
    expect(knownNotificationSubject(withExtra)).toEqual({
      kind: 'comment_thread',
      id: 'thread-42',
    });
  });

  test.each(['project', 'brain'])('a %s subject from a response is known as itself', (kind) => {
    expect(knownNotificationSubject({ kind, id: '6f1c0d7e-1d2b-4c59-8a7f-2a51b3f0d9e4' })).toEqual({
      kind,
      id: '6f1c0d7e-1d2b-4c59-8a7f-2a51b3f0d9e4',
    });
  });

  test.each([
    { kind: 'folder', id: 'abc' },
    { kind: 'comment_thread', id: 'a/b' },
    { kind: 'comment_thread', id: '' },
  ])('%j from a response is not a known subject', (subject) => {
    expect(knownNotificationSubject(subject)).toBeNull();
  });
});

describe('notification event ids', () => {
  test('a mention event id is the message id alone, with no operation part', () => {
    expect(commentMessageEventId(MESSAGE_ID)).toBe(MESSAGE_ID);
  });

  test('an event id of the longest length is accepted', () => {
    expect(
      NotificationEventIdSchema.safeParse('e'.repeat(NOTIFICATION_EVENT_ID_MAX_LENGTH)).success,
    ).toBe(true);
  });

  test('event ids longer than that bound are refused', () => {
    expect(
      NotificationEventIdSchema.safeParse('e'.repeat(NOTIFICATION_EVENT_ID_MAX_LENGTH + 1)).success,
    ).toBe(false);
  });

  test('a message id is a valid event id', () => {
    expect(NotificationEventIdSchema.safeParse(commentMessageEventId(MESSAGE_ID)).success).toBe(
      true,
    );
  });

  test.each(['', 'messáge', 'a b', 'a/b'])('%j is not an event id', (value) => {
    expect(NotificationEventIdSchema.safeParse(value).success).toBe(false);
  });
});

describe('notification user ids', () => {
  test.each([USER_ID, 'usr_ab3def6hij9k'])('account id %s is a recipient id', (value) => {
    expect(NotificationUserIdSchema.safeParse(value).success).toBe(true);
  });

  test.each([
    'Ab3dEf6hIj9k',
    '6f1c0d7e-1d2b-4c59-8a7f-2a51b3f0d9e4',
    'principal-ada',
    'local-6f1c0d7e-1d2b-4c59-8a7f-2a51b3f0d9e4',
    'claude',
    '',
  ])('%j is not a recipient id', (value) => {
    expect(NotificationUserIdSchema.safeParse(value).success).toBe(false);
  });
});
