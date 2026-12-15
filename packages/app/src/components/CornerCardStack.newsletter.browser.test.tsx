import { expect, onTestFinished, test, vi } from 'vitest';
import { openCornerWindow } from './corner-stack-window.test-helper';
import { cornerRegion, DAY_MS, seedProactiveCards } from './proactive-cards.test-helper';

test('Stay in the loop shows only the email field, then thanks and Follow us on X and Discord', async () => {
  seedProactiveCards({
    doneAt: { star: Date.now() - 30 * DAY_MS, feedback: Date.now() - 8 * DAY_MS },
  });
  const realFetch = globalThis.fetch;
  const subscribe = vi.fn(async () => Response.json({ ok: true }));
  vi.spyOn(globalThis, 'fetch').mockImplementation((input, init) =>
    String(input).endsWith('/api/subscribe') ? subscribe() : realFetch(input, init),
  );
  onTestFinished(() => vi.restoreAllMocks());
  await openCornerWindow();
  const card = cornerRegion().getByRole('region', { name: 'Stay in the loop', exact: true });
  await expect.element(card).toBeVisible();
  expect(card.element().textContent).not.toContain('Follow us on');
  expect(card.element().textContent).not.toContain('Release notes');

  await card.getByRole('textbox', { name: 'Email address' }).fill('reader@example.test');
  await card.getByRole('button', { name: 'Subscribe' }).click();
  await expect.element(card.getByText('Thanks for subscribing!')).toBeVisible();
  await expect.element(card.getByText('Watch your inbox for product updates.')).toBeVisible();
  await expect.element(card.getByRole('link', { name: 'Follow us on X' })).toBeVisible();
  await expect.element(card.getByRole('link', { name: 'Join us on Discord' })).toBeVisible();
  expect(card.element().querySelector('a[href*="github"]')).toBeNull();
  expect(subscribe).toHaveBeenCalledTimes(1);
});
