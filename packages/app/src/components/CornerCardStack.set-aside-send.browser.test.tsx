import { QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, screen, within } from '@testing-library/react';
import { afterEach, expect, onTestFinished, test, vi } from 'vitest';
import { userEvent } from 'vitest/browser';
import type { StoredItem } from '@/lib/browser-storage/web-storage';
import { queryClient } from '@/lib/data/query-client';
import {
  createProactiveCardsSession,
  createProactiveCardsStore,
  FEEDBACK_CARD_DELAY_MS,
  NEWSLETTER_CARD_DELAY_MS,
  type ProactiveCard,
  type ProactiveCardsSession,
} from '@/lib/proactive-cards-store';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import { CornerCardStack } from './CornerCardStack';

const submitSubscribe = vi.hoisted(() => vi.fn());
vi.mock('@/lib/subscribe', () => ({ submitSubscribe }));

afterEach(() => {
  cleanup();
  queryClient.clear();
  submitSubscribe.mockReset();
  vi.restoreAllMocks();
});

function signedOutDeviceWith(saved: object) {
  let value: string | null = JSON.stringify(saved);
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
  const store = createProactiveCardsStore(item);
  const session = createProactiveCardsSession(store);
  session.decide({ account: { kind: 'signed-out' }, now: Date.now() });
  return { store, session };
}

function renderWithSeenTimerParked(session: ProactiveCardsSession) {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  onTestFinished(() => {
    vi.useRealTimers();
  });
  renderWithI18n(
    <QueryClientProvider client={queryClient}>
      <CornerCardStack session={session} />
    </QueryClientProvider>,
  );
  vi.useRealTimers();
}

function held<T>() {
  const { promise: answer, resolve: release } = Promise.withResolvers<T>();
  return { answer, release };
}

async function expectDone(
  store: ReturnType<typeof createProactiveCardsStore>,
  card: ProactiveCard,
) {
  await expect.poll(() => store.getSnapshot().doneAt[card]).not.toBeNull();
}

test('feedback sent from the corner card counts the card as done right away', async () => {
  vi.spyOn(globalThis, 'fetch').mockImplementation(async () => Response.json({ ok: true }));
  const { store, session } = signedOutDeviceWith({
    doneAt: { star: Date.now() - FEEDBACK_CARD_DELAY_MS },
  });
  expect(session.card()).toBe('feedback');
  renderWithSeenTimerParked(session);
  const card = screen.getByRole('region', { name: 'Share feedback' });
  await userEvent.click(within(card).getByRole('radio', { name: 'Not great' }));
  await userEvent.click(within(card).getByRole('button', { name: 'Send' }));

  await within(card).findByText('Thanks for the feedback!');

  expect(store.getSnapshot().doneAt.feedback).not.toBeNull();
});

test('feedback that finishes sending after the checklist set the card aside still counts the card as done', async () => {
  const response = held<Response>();
  vi.spyOn(globalThis, 'fetch').mockImplementation(() => response.answer);
  const { store, session } = signedOutDeviceWith({
    doneAt: { star: Date.now() - FEEDBACK_CARD_DELAY_MS },
  });
  expect(session.card()).toBe('feedback');
  renderWithSeenTimerParked(session);
  const card = screen.getByRole('region', { name: 'Share feedback' });
  await userEvent.click(within(card).getByRole('radio', { name: 'Not great' }));
  await userEvent.click(within(card).getByRole('button', { name: 'Send' }));
  await expect.poll(() => vi.mocked(globalThis.fetch).mock.calls.length).toBe(1);

  act(() => session.setAside());
  expect(screen.queryByRole('region', { name: 'Share feedback' })).toBeNull();
  expect(store.getSnapshot().doneAt.feedback).toBeNull();
  response.release(Response.json({ ok: true }));

  await expectDone(store, 'feedback');
});

test('a newsletter sign-up that finishes after the checklist set the card aside still counts the card as done', async () => {
  const subscribed = held<{ ok: true }>();
  submitSubscribe.mockImplementation(() => subscribed.answer);
  const shownAt = Date.now() - NEWSLETTER_CARD_DELAY_MS;
  const { store, session } = signedOutDeviceWith({
    doneAt: { star: shownAt, feedback: shownAt },
  });
  expect(session.card()).toBe('newsletter');
  renderWithSeenTimerParked(session);
  const card = screen.getByRole('region', { name: 'Stay in the loop' });
  await userEvent.fill(
    within(card).getByRole('textbox', { name: 'Email address' }),
    'reader@example.test',
  );
  await userEvent.click(within(card).getByRole('button', { name: 'Subscribe' }));
  await expect.poll(() => submitSubscribe.mock.calls.length).toBe(1);

  act(() => session.setAside());
  expect(screen.queryByRole('region', { name: 'Stay in the loop' })).toBeNull();
  expect(store.getSnapshot().doneAt.newsletter).toBeNull();
  subscribed.release({ ok: true });

  await expectDone(store, 'newsletter');
});
