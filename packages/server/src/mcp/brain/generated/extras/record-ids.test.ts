import { expect, test } from 'vitest';
import { fillRelayedRecordIds, RECORD_ID_ANSWERS } from './record-ids.ts';

const message = {
  messageId: 'm1',
  threadId: 't1',
  createdBy: 'u1',
  body: 'Hello',
};

test('a relayed message keeps the mentions it was sent with', () => {
  const person = { userId: 'usr_7km2xp9qa4ls', name: 'Ada', image: null, email: 'ada@example.com' };
  const mentioned = { ...message, resolvedMentions: [person] };
  const page = { items: [{ threadId: 't1', messages: [mentioned] }], nextCursor: null };
  const relayed = fillRelayedRecordIds('comments', { content: [], structuredContent: page });

  expect(relayed.structuredContent).toMatchObject({
    items: [{ messages: [{ resolvedMentions: [person] }] }],
  });
});

const BRAIN_ID = '0195ca00-0000-7000-8000-000000000001';
const renamed = { kind: 'cloud', brainId: BRAIN_ID, workspaceId: 'w', name: 'N', alias: 'n' };

test('a brain rename answered only with brainId gains id, and one that has id keeps it', () => {
  expect(RECORD_ID_ANSWERS['brains.update']?.(renamed)).toEqual({ ...renamed, id: BRAIN_ID });
  const both = { ...renamed, id: BRAIN_ID };
  expect(RECORD_ID_ANSWERS['brains.update']?.(both)).toBe(both);
});

test('a local brain answered by a server from before descriptions reads as having none', () => {
  const older = { kind: 'local', id: BRAIN_ID, name: 'Notes', alias: 'notes', folder: '/n' };
  expect(RECORD_ID_ANSWERS['brains.get']?.(older)).toEqual({ ...older, description: '' });
  const described = { ...older, description: 'Runbooks' };
  expect(RECORD_ID_ANSWERS['brains.update']?.(described)).toBe(described);
});

test('a relayed brains update fills id in the structured answer and its JSON text', () => {
  const filled = fillRelayedRecordIds(
    'brains',
    { content: [{ type: 'text', text: JSON.stringify(renamed) }], structuredContent: renamed },
    { op: { kind: 'update', brain: 'n', name: 'N' } },
  );
  expect(filled.structuredContent).toEqual({ ...renamed, id: BRAIN_ID });
  expect(filled.content).toEqual([
    { type: 'text', text: JSON.stringify({ ...renamed, id: BRAIN_ID }) },
  ]);
});
