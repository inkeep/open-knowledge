import { type DeviceBrainId, parseDeviceBrainId } from '@inkeep/openknowledge-core/names';
import { act, cleanup, renderHook, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';

vi.mock('@/editor/DocumentContext', () => ({
  useOptionalDocumentContext: () => ({
    principal: { id: 'outbox-author', displayName: 'Me', displayImage: null },
  }),
}));
vi.mock('@/lib/current-branch-store', () => ({
  subscribeToBranch: () => () => {},
  getBranchSnapshot: () => 'main',
}));

import { switchBrainScope } from '@/lib/brain-scope';
import { enterListedBrain } from '@/lib/shown-brain-listing.test-helper';
import { listCommentOutbox, openCommentDraftSession } from './comment-draft-repository';
import { useCommentDraft } from './use-comment-draft';

let brainId: DeviceBrainId;

beforeEach(() => {
  const issued = parseDeviceBrainId(crypto.randomUUID());
  if (issued === undefined) throw new Error('the fixture brain id was refused');
  brainId = issued;
  enterListedBrain({
    brain: { host: 'device', brainId },
    server: 'http://127.0.0.1:10001',
    name: 'project',
    folder: null,
  });
});
afterEach(() => {
  cleanup();
  switchBrainScope({ brainPath: null });
});

test.each([
  { case: 'waits for the highlight mark of a comment that writes one', writesMark: true },
  { case: 'does not wait for a highlight mark from a read-only editor', writesMark: false },
])('a queued text comment $case', async ({ writesMark }) => {
  const { result } = renderHook(() =>
    useCommentDraft({
      id: 'text:doc',
      kind: 'text',
      docId: 'doc',
      initialValue: { body: '', mentions: [], visibility: 'shared' },
    }),
  );
  await waitFor(() => expect(result.current.ready).toBe(true));
  act(() =>
    result.current.setValue({ body: 'queued comment', mentions: [], visibility: 'shared' }),
  );
  const operationId = crypto.randomUUID();

  let queued = false;
  await act(async () => {
    queued = await result.current.enqueue(
      result.current.revision,
      {
        kind: 'create',
        operationId,
        clientCreatedAt: Date.now(),
        payload: {
          documentId: 'doc_01m7p56r9wf3jtg6dpvx1et013',
          target: { kind: 'text', quote: 'hi' },
          visibility: 'shared',
          body: 'queued comment',
        },
      },
      { from: 1, to: 3, text: 'hi' },
      { writesMark },
    );
  });

  expect(queued).toBe(true);
  const session = await openCommentDraftSession({
    backendId: `local/${brainId}`,
    brainKey: `local/${brainId}`,
    principalId: 'outbox-author',
    branch: 'main',
  });
  const records = await listCommentOutbox(session);
  expect(records).toEqual([
    expect.objectContaining({
      operation: expect.objectContaining({ operationId }),
      anchor: { from: 1, to: 3, text: 'hi' },
    }),
  ]);
  expect(records[0]?.anchorState).toBe(writesMark ? 'pending' : undefined);
});
