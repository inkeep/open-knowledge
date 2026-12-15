import { cleanup, screen, within } from '@testing-library/react';
import { afterEach, expect, onTestFinished, test, vi } from 'vitest';
import { userEvent } from 'vitest/browser';
import { BaseToaster } from '@/components/ui/base-toast';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import { FeedbackNudgeCard } from './CornerCardStack';

afterEach(cleanup);

function answerFeedback(answer: () => Response = () => Response.json({ ok: true })) {
  const realFetch = globalThis.fetch;
  const sent = vi.fn(async () => answer());
  vi.spyOn(globalThis, 'fetch').mockImplementation((input, init) =>
    String(input).endsWith('/api/feedback') ? sent() : realFetch(input, init),
  );
  onTestFinished(() => {
    vi.restoreAllMocks();
  });
  return sent;
}

async function send(rating: 'Good' | 'Not great') {
  renderWithI18n(
    <>
      <FeedbackNudgeCard onClose={() => {}} />
      <BaseToaster />
    </>,
  );
  const card = screen.getByRole('region', { name: 'Share feedback' });
  await userEvent.click(within(card).getByRole('radio', { name: rating }));
  await userEvent.click(within(card).getByRole('button', { name: 'Send' }));
  await within(card).findByText('Thanks for the feedback!');
  return card;
}

test('after Good the card thanks the person and offers X and Discord, without a toast', async () => {
  const sent = answerFeedback();
  const card = await send('Good');
  expect(within(card).getByRole('link', { name: 'Follow us on X' })).toBeVisible();
  expect(within(card).getByRole('link', { name: 'Join us on Discord' })).toBeVisible();
  expect(within(card).queryByRole('button', { name: 'Send' })).toBeNull();
  expect(document.activeElement).toBe(within(card).getByText('Thanks for the feedback!'));
  expect(
    document.querySelectorAll('[data-slot="toast-viewport"] [data-slot="notice-card"]'),
  ).toHaveLength(0);
  expect(sent).toHaveBeenCalledTimes(1);
});

test('after Not great the card only thanks the person', async () => {
  answerFeedback();
  const card = await send('Not great');
  expect(within(card).queryByRole('link')).toBeNull();
  expect(within(card).queryByRole('textbox')).toBeNull();
  expect(
    document.querySelectorAll('[data-slot="toast-viewport"] [data-slot="notice-card"]'),
  ).toHaveLength(0);
});

test('a failed send keeps the rating and the draft and asks the person to try again', async () => {
  answerFeedback(() => new Response(null, { status: 500 }));
  renderWithI18n(
    <>
      <FeedbackNudgeCard onClose={() => {}} />
      <BaseToaster />
    </>,
  );
  const card = screen.getByRole('region', { name: 'Share feedback' });
  await userEvent.click(within(card).getByRole('radio', { name: 'Not great' }));
  const note = within(card).getByRole('textbox');
  await userEvent.fill(note, 'the sync felt slow');
  await userEvent.click(within(card).getByRole('button', { name: 'Send' }));

  await screen.findByText('Something went wrong sending your feedback. Please try again.');
  expect(within(card).getByRole('radio', { name: 'Not great' })).toHaveAttribute(
    'aria-checked',
    'true',
  );
  expect(within(card).getByRole('textbox')).toHaveValue('the sync felt slow');
  expect(within(card).queryByText('Thanks for the feedback!')).toBeNull();
});
