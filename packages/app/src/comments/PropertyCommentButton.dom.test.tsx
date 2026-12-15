import 'fake-indexeddb/auto';
import { type DeviceBrainId, parseDeviceBrainId } from '@inkeep/openknowledge-core/names';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';

const fixture = vi.hoisted(() => ({ create: vi.fn() }));
vi.mock('@/editor/DocumentContext', () => ({
  useOptionalDocumentContext: () => ({ principal: { id: 'property-author' } }),
}));
vi.mock('@/lib/current-branch-store', () => ({
  subscribeToBranch: () => () => {},
  getBranchSnapshot: () => 'main',
}));
vi.mock('@/lib/runtime-profile', () => ({ useHasProjectRuntime: () => true }));
vi.mock('./provider', () => ({ useCommentsAvailable: () => true }));
vi.mock('./CommentedDocContext', () => ({
  useCommentedDocName: () => 'document',
  useCommentedDocId: () => 'doc_01m7p56r9wf3jtg6dpvx1etd73',
}));
vi.mock('./v1-client', () => ({ createCommentThread: fixture.create }));
vi.mock('./v1-store', () => ({
  currentCommentsScope: () => ({}),
  refreshCommentThreads: async () => {},
}));

import { enterBrain, switchBrainScope } from '@/lib/brain-scope';
import { listCommentOutbox, openCommentDraftSession } from './comment-draft-repository';
import { PropertyCommentButton } from './PropertyCommentButton';

let brainId: DeviceBrainId;

beforeEach(() => {
  const issued = parseDeviceBrainId(crypto.randomUUID());
  if (issued === undefined) throw new Error('the fixture brain id was refused');
  brainId = issued;
  fixture.create.mockReset();
  enterBrain({
    brain: { host: 'device', brainId },
    server: 'http://127.0.0.1:10001',
  });
});
afterEach(() => {
  cleanup();
  switchBrainScope({ brainPath: null });
});
async function open() {
  fireEvent.click(screen.getByRole('button', { name: 'Comment on title' }));
  return screen.findByRole('textbox');
}
test('property comments keep token-shaped text literal', async () => {
  const userId = 'usr_7km2xp9qa4ls';
  render(<PropertyCommentButton propertyKey="title" />);
  const input = await open();
  fireEvent.change(input, { target: { value: `Show <@${userId}> and <@broken` } });
  fireEvent.click(screen.getByRole('button', { name: 'Add Comment' }));
  const session = await openCommentDraftSession({
    backendId: `local/${brainId}`,
    brainKey: `local/${brainId}`,
    principalId: 'property-author',
    branch: 'main',
  });
  await waitFor(async () =>
    expect((await listCommentOutbox(session))[0]?.operation.payload.body).toBe(
      `Show \\<@${userId}> and \\<@broken`,
    ),
  );
});
