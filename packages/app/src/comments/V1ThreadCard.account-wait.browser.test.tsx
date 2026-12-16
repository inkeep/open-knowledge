import type { CommentThread } from '@inkeep/openknowledge-core/comments-api';
import { act, cleanup, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { userEvent } from 'vitest/browser';
import { FIXTURE_BRAIN_ID } from '@/test-utils/file-items.test-helper';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';

const fixture = vi.hoisted(() => ({ workspace: 'thread-workspace' }));
vi.mock('@/lib/acp/thread-client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/acp/thread-client')>()),
  getAgentThreadClient: () => ({
    getInitialRosterThreadIds: () => new Set<string>(),
    getThread: () => null,
    subscribe: () => () => {},
    refreshThreads: async () => [],
  }),
}));
vi.mock('@/editor/DocumentContext', () => ({
  useOptionalDocumentContext: () => ({ principal: null }),
}));
vi.mock('@/lib/server-instance-store', () => ({ useServerInstanceId: () => fixture.workspace }));
vi.mock('@/components/emoji-picker', async () => {
  const { Button } = await import('@/components/ui/base-button');
  return {
    FrimousseEmojiPicker: ({ onSelect }: { onSelect: (emoji: string) => void }) => (
      <Button
        type="button"
        variant="ghost"
        aria-label="Party popper"
        onClick={() => onSelect('🎉')}
      >
        🎉
      </Button>
    ),
  };
});
vi.mock('@/lib/current-branch-store', () => ({
  subscribeToBranch: () => () => {},
  getBranchSnapshot: () => 'main',
}));

import { TooltipProvider } from '@/components/ui/tooltip';
import { BRAIN_OPEN, setBrainOpenState } from '@/lib/brain-open-store';
import { CommentOutboxProvider } from './CommentOutboxStatus';
import { emitOpenThread } from './thread-bus';
import { V1ThreadCard } from './V1ThreadCard';

function thread(): CommentThread {
  return {
    brainId: FIXTURE_BRAIN_ID,
    id: 'thread-1',
    documentId: 'doc_01m7p56r9wf3jtg6dpvx1et023',
    target: { kind: 'text', quote: null, prefix: null, suffix: null },
    visibility: 'shared',
    createdBy: { userId: 'principal-other', name: '', image: null, email: '' },
    actor: null,
    status: 'open',
    createdAt: new Date(1000).toISOString(),
    updatedAt: null,
    path: null,
    passage: null,
    messages: [
      {
        brainId: FIXTURE_BRAIN_ID,
        documentId: 'doc_01m7p56r9wf3jtg6dpvx1et023',
        id: 'message-root',
        threadId: 'thread-1',
        createdBy: { userId: 'principal-other', name: '', image: null, email: '' },
        actor: null,
        resolvedDocuments: [],
        resolvedMentions: [],
        body: 'Root message',
        createdAt: new Date(1000).toISOString(),
        updatedAt: null,
      },
    ],
  };
}

beforeEach(() => {
  fixture.workspace = crypto.randomUUID();
});

afterEach(() => {
  act(() => setBrainOpenState(BRAIN_OPEN));
  cleanup();
  emitOpenThread(null);
});

test('a reply typed before the account is known waits for it and is not posted as a failure', async () => {
  renderWithI18n(
    <CommentOutboxProvider>
      <TooltipProvider>
        <V1ThreadCard
          thread={thread()}
          anchorState="attached"
          anchorText="Selected passage"
          principalId={null}
          principalReadiness="resolving"
          active
          focused={false}
          cardRef={() => {}}
          onDeleteMessage={async () => ({ kind: 'applied' as const })}
          onStatus={async () => ({ kind: 'applied' as const })}
          onDeleteThread={async () => ({ kind: 'applied' as const })}
          canDeleteThread
        />
      </TooltipProvider>
    </CommentOutboxProvider>,
  );
  const reply = screen.getByRole('textbox', { name: 'Reply' });

  await userEvent.click(reply);
  await userEvent.keyboard('A reply before sign-in');
  await userEvent.keyboard('{Enter}');

  await waitFor(() =>
    expect(
      screen.getByText('Waiting for your account to load before saving this text on this device.'),
    ).toBeTruthy(),
  );
  expect(reply.textContent).toContain('A reply before sign-in');
  expect(screen.queryByText(/Could not post this comment|could not be saved/)).toBeNull();
});
