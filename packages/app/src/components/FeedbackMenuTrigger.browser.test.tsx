import { act, cleanup, screen, within } from '@testing-library/react';
import { afterEach, expect, onTestFinished, test, vi } from 'vitest';
import { userEvent } from 'vitest/browser';
import {
  __resetLocalMenuActionBusForTests,
  emitLocalMenuAction,
} from '@/lib/local-menu-action-bus';
import { PROACTIVE_CARDS_STORAGE_NAME } from '@/lib/proactive-cards-store';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import { FeedbackMenuTrigger } from './FeedbackMenuTrigger';
import { storedProactiveCards } from './proactive-cards.test-helper';

afterEach(() => {
  cleanup();
  __resetLocalMenuActionBusForTests();
});

test('sending feedback from the Help menu counts the feedback card as done', async () => {
  const realFetch = globalThis.fetch;
  vi.spyOn(globalThis, 'fetch').mockImplementation((input, init) =>
    String(input).endsWith('/api/feedback')
      ? Promise.resolve(Response.json({ ok: true }))
      : realFetch(input, init),
  );
  onTestFinished(() => {
    vi.restoreAllMocks();
    localStorage.removeItem(PROACTIVE_CARDS_STORAGE_NAME);
  });
  renderWithI18n(<FeedbackMenuTrigger />);
  act(() => emitLocalMenuAction('send-feedback'));
  const dialog = await screen.findByRole('dialog', { name: 'How do you like OpenKnowledge?' });
  expect(storedProactiveCards().doneAt?.feedback ?? null).toBeNull();

  await userEvent.click(within(dialog).getByRole('radio', { name: 'Good' }));
  await userEvent.click(within(dialog).getByRole('button', { name: 'Send' }));

  await expect.poll(() => storedProactiveCards().doneAt?.feedback).toBeTypeOf('number');
});
