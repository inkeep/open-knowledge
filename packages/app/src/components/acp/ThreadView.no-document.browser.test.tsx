import { screen } from '@testing-library/react';
import { afterEach, expect, test } from 'vitest';
import { userEvent } from 'vitest/browser';
import {
  echoThread,
  framesOf,
  mountThread,
  nextFrame,
  resetThreadView,
  typeDraft,
} from './thread-view-socket.test-helper';

afterEach(resetThreadView);

test('a chat with no document open, as on Home, renders and sends', async () => {
  const info = echoThread({});
  mountThread(info);
  await typeDraft(info.threadId, 'Sort my downloads');

  await userEvent.click(await screen.findByTestId('agent-thread-send'));

  await nextFrame('prompt', 1);
  expect(JSON.stringify(framesOf('prompt')[0])).toContain('Sort my downloads');
});
