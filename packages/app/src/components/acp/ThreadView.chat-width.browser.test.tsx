import { act, screen, within } from '@testing-library/react';
import { afterEach, expect, test, vi } from 'vitest';
import { userEvent } from 'vitest/browser';
import {
  box,
  CHAT_WIDTH_KEY,
  composer,
  mountChatPane,
  pickWidth,
  resetChatWidthPane,
  transcriptColumn,
} from './chat-width.test-helper';

vi.mock('@/editor/DocumentContext', () => ({
  useDocumentContext: () => ({ systemProvider: null, activePath: null }),
  useOptionalDocumentContext: () => ({ systemProvider: null, activePath: null }),
}));

afterEach(resetChatWidthPane);

test('the width menu offers three widths with Wide chosen by default', async () => {
  mountChatPane(1600);

  const trigger = screen.getByTestId('agent-thread-width-menu');
  expect(trigger.getAttribute('aria-label')).toBe('Chat width');
  await userEvent.click(trigger);

  const menu = await screen.findByRole('menu');
  const items = within(menu).getAllByRole('menuitemradio');
  expect(items.map((item) => [item.textContent, item.getAttribute('aria-checked')])).toEqual([
    ['Comfortable', 'false'],
    ['Wide', 'true'],
    ['Full', 'false'],
  ]);
});

test('in a wide pane Comfortable centers a 736px column and Full spans the pane', async () => {
  mountChatPane(1600);

  expect(box(transcriptColumn())).toEqual({ left: 320, width: 960 });
  expect(box(composer())).toEqual({ left: 320, width: 960 });

  await pickWidth('Comfortable');
  expect(box(transcriptColumn())).toEqual({ left: 432, width: 736 });
  expect(box(composer())).toEqual({ left: 432, width: 736 });

  await pickWidth('Full');
  expect(box(transcriptColumn())).toEqual({ left: 0, width: 1600 });
  expect(box(composer())).toEqual({ left: 0, width: 1600 });
});

test('the empty transcript keeps the same column as the composer', async () => {
  mountChatPane(1600, []);

  await pickWidth('Comfortable');

  expect(box(transcriptColumn())).toEqual({ left: 432, width: 736 });
  expect(box(composer())).toEqual({ left: 432, width: 736 });
});

test('the chosen width is stored and survives a remount', async () => {
  const remount = mountChatPane(1600);

  await pickWidth('Comfortable');
  expect(localStorage.getItem(CHAT_WIDTH_KEY)).toBe('comfortable');

  remount();
  expect(box(composer())).toEqual({ left: 432, width: 736 });
  await userEvent.click(screen.getByTestId('agent-thread-width-menu'));
  const comfortable = await screen.findByRole('menuitemradio', { name: 'Comfortable' });
  expect(comfortable.getAttribute('aria-checked')).toBe('true');
});

test('a width chosen in another window applies here, and an unknown one reads as Wide', async () => {
  mountChatPane(1600);

  act(() => {
    localStorage.setItem(CHAT_WIDTH_KEY, 'full');
    window.dispatchEvent(
      new StorageEvent('storage', {
        key: CHAT_WIDTH_KEY,
        newValue: 'full',
        storageArea: localStorage,
      }),
    );
  });
  expect(box(composer())).toEqual({ left: 0, width: 1600 });

  act(() => {
    window.dispatchEvent(
      new StorageEvent('storage', {
        key: CHAT_WIDTH_KEY,
        newValue: 'enormous',
        storageArea: localStorage,
      }),
    );
  });
  expect(box(composer())).toEqual({ left: 320, width: 960 });
});

test('in a pane narrower than the column Comfortable looks like Full', async () => {
  mountChatPane(500);

  await pickWidth('Full');
  const full = { transcript: box(transcriptColumn()), composer: box(composer()) };
  expect(full).toEqual({
    transcript: { left: 0, width: 500 },
    composer: { left: 0, width: 500 },
  });

  await pickWidth('Comfortable');
  expect({ transcript: box(transcriptColumn()), composer: box(composer()) }).toEqual(full);
});
