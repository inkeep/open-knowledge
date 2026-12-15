import { act, cleanup, screen, within } from '@testing-library/react';
import { afterEach, expect, test } from 'vitest';
import { userEvent } from 'vitest/browser';
import type { StoredItem } from '@/lib/browser-storage/web-storage';
import {
  createProactiveCardsSession,
  createProactiveCardsStore,
  STAR_CARD_MIN_AGE_MS,
} from '@/lib/proactive-cards-store';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import { CornerCardStack } from './CornerCardStack';

afterEach(cleanup);

function starDueSession() {
  let value: string | null = JSON.stringify({
    firstSeenAt: Date.now() - STAR_CARD_MIN_AGE_MS,
    filesCreated: 5,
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

function renderStack() {
  renderWithI18n(
    <>
      <main tabIndex={-1} aria-label="Content" />
      <a href="#elsewhere">Elsewhere</a>
      <CornerCardStack
        session={starDueSession()}
        onFocusLost={() => screen.getByRole('main', { name: 'Content' }).focus()}
      />
    </>,
  );
  return screen.findByRole('region', { name: 'Spread the word' });
}

test('closing the card from inside it hands focus to the content', async () => {
  const card = await renderStack();
  await userEvent.click(within(card).getByRole('button', { name: 'Close' }));
  expect(screen.queryByRole('region', { name: 'Spread the word' })).toBeNull();
  expect(document.activeElement).toBe(screen.getByRole('main', { name: 'Content' }));
});

test('closing the card while focus is elsewhere leaves focus where it was', async () => {
  const card = await renderStack();
  const elsewhere = screen.getByRole('link', { name: 'Elsewhere' });
  act(() => elsewhere.focus());
  act(() => within(card).getByRole('button', { name: 'Close' }).click());
  expect(screen.queryByRole('region', { name: 'Spread the word' })).toBeNull();
  expect(document.activeElement).toBe(elsewhere);
});
