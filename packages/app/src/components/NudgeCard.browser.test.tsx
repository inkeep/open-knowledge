import { act, cleanup, screen } from '@testing-library/react';
import { afterEach, expect, test, vi } from 'vitest';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import { NudgeCard, THANKS_AUTO_CLOSE_MS } from './NudgeCard';

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

function card(thanked: boolean, onClose: () => void) {
  return (
    <NudgeCard
      label="Card"
      title="Title"
      onClose={onClose}
      thanks={thanked ? { title: 'Thanks' } : null}
    />
  );
}

test('the thank-you state closes the card a minute after it appears, and the asking state never does', () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  const onClose = vi.fn();
  const { rerender } = renderWithI18n(card(false, onClose));
  vi.advanceTimersByTime(THANKS_AUTO_CLOSE_MS * 2);
  expect(onClose).not.toHaveBeenCalled();

  rerender(card(true, onClose));
  expect(screen.getByText('Thanks')).toBeVisible();
  vi.advanceTimersByTime(THANKS_AUTO_CLOSE_MS - 1);
  expect(onClose).not.toHaveBeenCalled();
  rerender(card(true, onClose));
  vi.advanceTimersByTime(1);
  expect(onClose).toHaveBeenCalledTimes(1);
  expect(THANKS_AUTO_CLOSE_MS).toBe(60_000);
});

test('the thank-you title takes focus when focus was in the card, and leaves focus elsewhere alone', () => {
  const inCard = renderWithI18n(card(false, () => {}));
  screen.getByRole('button', { name: 'Close' }).focus();
  inCard.rerender(card(true, () => {}));
  expect(document.activeElement).toBe(screen.getByText('Thanks'));
  cleanup();

  const elsewhere = renderWithI18n(
    <>
      <a href="#doc">Doc</a>
      {card(false, () => {})}
    </>,
  );
  const doc = screen.getByRole('link', { name: 'Doc' });
  act(() => doc.focus());
  elsewhere.rerender(
    <>
      <a href="#doc">Doc</a>
      {card(true, () => {})}
    </>,
  );
  expect(document.activeElement).toBe(doc);
});

test('the thank-you title leaves focus outside the card where it was when the form was sent', () => {
  const view = (thanked: boolean) => (
    <>
      <a href="#doc">Doc</a>
      <NudgeCard
        label="Card"
        title="Title"
        onClose={() => {}}
        thanks={thanked ? { title: 'Thanks' } : null}
      >
        <form aria-label="Answer" onSubmit={(event) => event.preventDefault()} />
      </NudgeCard>
    </>
  );
  const rendered = renderWithI18n(view(false));
  const doc = screen.getByRole('link', { name: 'Doc' });
  act(() => doc.focus());
  act(() => screen.getByRole('form', { name: 'Answer' }).requestSubmit());
  rendered.rerender(view(true));
  expect(document.activeElement).toBe(doc);
});

test('the thank-you title leaves focus where the person moved it while the send was in flight', () => {
  const view = (thanked: boolean) => (
    <>
      <a href="#doc">Doc</a>
      <NudgeCard
        label="Card"
        title="Title"
        onClose={() => {}}
        thanks={thanked ? { title: 'Thanks' } : null}
      >
        <form aria-label="Answer" onSubmit={(event) => event.preventDefault()}>
          <a href="#send">Send</a>
        </form>
      </NudgeCard>
    </>
  );
  const rendered = renderWithI18n(view(false));
  const send = screen.getByRole('link', { name: 'Send' });
  act(() => send.focus());
  act(() => screen.getByRole('form', { name: 'Answer' }).requestSubmit());
  const doc = screen.getByRole('link', { name: 'Doc' });
  act(() => doc.focus());
  rendered.rerender(view(true));
  expect(document.activeElement).toBe(doc);
});
