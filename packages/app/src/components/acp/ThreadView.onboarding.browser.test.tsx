import { screen, waitFor } from '@testing-library/react';
import { afterEach, expect, test, vi } from 'vitest';
import { userEvent } from 'vitest/browser';
import {
  echoThread,
  mountThread,
  nextFrame,
  receive,
  resetThreadView,
  typeDraft,
} from './thread-view-socket.test-helper';

vi.mock('@/editor/DocumentContext', () => ({
  useDocumentContext: () => ({ systemProvider: null, activeDocName: null }),
  useOptionalDocumentContext: () => ({ systemProvider: null, activeDocName: null }),
}));

const { recordOnboardingUsedAgents } = vi.hoisted(() => ({
  recordOnboardingUsedAgents: vi.fn(),
}));
vi.mock('@/lib/onboarding-signals', () => ({ recordOnboardingUsedAgents }));

afterEach(() => {
  resetThreadView();
  recordOnboardingUsedAgents.mockClear();
});

async function send(text: string): Promise<string> {
  const info = echoThread({ status: 'ready' });
  mountThread(info);
  await typeDraft(info.threadId, text);
  await userEvent.click(screen.getByRole('textbox', { name: 'Message Echo' }));
  await userEvent.keyboard('{Enter}');
  return nextFrame('prompt', 1);
}

test('a message the agent accepts checks off Use with agents', async () => {
  const reqId = await send('what changed this week');
  expect(recordOnboardingUsedAgents).not.toHaveBeenCalled();

  await receive({ op: 'message_accepted', reqId });

  await waitFor(() => expect(recordOnboardingUsedAgents).toHaveBeenCalledTimes(1));
});

test('a message the agent turns down leaves Use with agents unchecked', async () => {
  const reqId = await send('what changed this week');

  await receive({ op: 'error', code: 'not-ready', message: 'Echo is busy', reqId });

  expect((await screen.findByRole('alert')).textContent).toBe('Echo is busy');
  expect(recordOnboardingUsedAgents).not.toHaveBeenCalled();
});
