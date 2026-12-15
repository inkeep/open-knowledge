import type { ThreadEvent } from '@inkeep/openknowledge-core/acp/thread-protocol';
import { screen, waitFor } from '@testing-library/react';
import { afterEach, expect, test, vi } from 'vitest';
import { userEvent } from 'vitest/browser';
import { toast } from '@/lib/toast';
import {
  dropThreadSocket,
  echoThread,
  mountThread,
  nextFrame,
  resetThreadView,
  typeDraft,
} from './thread-view-socket.test-helper';

vi.mock('@/editor/DocumentContext', () => ({
  useDocumentContext: () => ({ systemProvider: null, activeDocName: null }),
  useOptionalDocumentContext: () => ({ systemProvider: null, activeDocName: null }),
}));

afterEach(() => {
  vi.restoreAllMocks();
  resetThreadView();
});

test('a resume cut off by a dropped connection says so at once, instead of resuming for a minute and a half', async () => {
  const info = echoThread({ status: 'exited', archived: true, resumable: true });
  mountThread(info);
  await typeDraft(info.threadId, 'finish the migration');
  await userEvent.click(screen.getByTestId('agent-thread-send'));
  await nextFrame('resume', 1);

  await dropThreadSocket();

  expect((await screen.findByTestId('agent-thread-resume-failed')).textContent).toContain(
    "Couldn't resume this chat: The connection to the agent service dropped before an answer came back. If nothing changes, try again.",
  );
});

test('a sign-in cut off by a dropped connection frees its button at once and says the connection dropped', async () => {
  const shown = vi.spyOn(toast, 'show');
  const signIn: ThreadEvent = {
    kind: 'status',
    status: 'auth_required',
    failure: { reason: 'auth-required', authMethods: [{ id: 'device', name: 'Device code' }] },
    ts: 1,
  };
  const info = echoThread({ status: 'auth_required' });
  mountThread(info, [signIn]);
  const method = await screen.findByTestId('agent-thread-auth-method');

  await userEvent.click(method);
  await nextFrame('authenticate', 1);
  expect(method.hasAttribute('disabled')).toBe(true);

  await dropThreadSocket();

  await waitFor(() => expect(method.hasAttribute('disabled')).toBe(false));
  expect(shown).toHaveBeenCalledWith({
    title:
      'Sign-in failed: The connection to the agent service dropped before an answer came back. If nothing changes, try again.',
    tone: 'error',
  });
});
