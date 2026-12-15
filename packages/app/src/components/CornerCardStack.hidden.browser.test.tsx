import { cleanup, screen, within } from '@testing-library/react';
import { afterEach, expect, test } from 'vitest';
import { userEvent } from 'vitest/browser';
import type { StoredItem } from '@/lib/browser-storage/web-storage';
import {
  createProactiveCardsSession,
  createProactiveCardsStore,
  FEEDBACK_CARD_DELAY_MS,
} from '@/lib/proactive-cards-store';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import { CornerCardStack } from './CornerCardStack';

afterEach(cleanup);

function feedbackDueSession() {
  let value: string | null = JSON.stringify({
    doneAt: { star: Date.now() - FEEDBACK_CARD_DELAY_MS },
  });
  const item: StoredItem = {
    read: () => value,
    write(next) {
      value = next;
      return true;
    },
    remove() {
      value = null;
      return true;
    },
    watch: () => () => {},
  };
  const session = createProactiveCardsSession(createProactiveCardsStore(item));
  session.decide({ account: { kind: 'signed-out' }, now: Date.now() });
  return session;
}

test('a card hidden while the window shows a page without cards keeps its draft when it comes back', async () => {
  const session = feedbackDueSession();
  const view = renderWithI18n(<CornerCardStack session={session} />);
  const card = await screen.findByRole('region', { name: 'Share feedback' });
  await userEvent.click(within(card).getByRole('radio', { name: 'Good' }));
  await userEvent.type(
    within(card).getByPlaceholderText('Tell us more (optional)'),
    'Half written',
  );

  view.rerender(<CornerCardStack session={session} hidden />);
  expect(screen.queryByRole('region', { name: 'Share feedback' })).toBeNull();

  view.rerender(<CornerCardStack session={session} />);
  const shown = screen.getByRole('region', { name: 'Share feedback' });
  expect(within(shown).getByRole('radio', { name: 'Good' })).toBeChecked();
  expect(within(shown).getByPlaceholderText('Tell us more (optional)')).toHaveValue('Half written');
});
