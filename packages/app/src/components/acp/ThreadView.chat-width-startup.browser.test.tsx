import { screen } from '@testing-library/react';
import { afterEach, expect, test, vi } from 'vitest';
import { userEvent } from 'vitest/browser';
import {
  box,
  CHAT_WIDTH_KEY,
  composer,
  mountChatPane,
  resetChatWidthPane,
  transcriptColumn,
} from './chat-width.test-helper';

vi.mock('@/editor/DocumentContext', () => ({
  useDocumentContext: () => ({ systemProvider: null, activePath: null }),
  useOptionalDocumentContext: () => ({ systemProvider: null, activePath: null }),
}));

afterEach(resetChatWidthPane);

test('a width saved before the app starts sets the column on first render', async () => {
  localStorage.setItem(CHAT_WIDTH_KEY, 'comfortable');
  mountChatPane(1600);

  expect(box(transcriptColumn())).toEqual({ left: 432, width: 736 });
  expect(box(composer())).toEqual({ left: 432, width: 736 });
  await userEvent.click(screen.getByTestId('agent-thread-width-menu'));
  const comfortable = await screen.findByRole('menuitemradio', { name: 'Comfortable' });
  expect(comfortable.getAttribute('aria-checked')).toBe('true');
});
