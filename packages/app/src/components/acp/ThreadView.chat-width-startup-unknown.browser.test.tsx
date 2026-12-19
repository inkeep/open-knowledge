import { afterEach, expect, test, vi } from 'vitest';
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

test('an unknown width saved before the app starts reads as Wide', () => {
  localStorage.setItem(CHAT_WIDTH_KEY, 'bogus');
  mountChatPane(1600);

  expect(box(transcriptColumn())).toEqual({ left: 320, width: 960 });
  expect(box(composer())).toEqual({ left: 320, width: 960 });
});
