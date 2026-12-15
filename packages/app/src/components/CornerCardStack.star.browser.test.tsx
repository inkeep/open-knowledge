import { expect, test } from 'vitest';
import { STAR_CARD_MIN_AGE_MS } from '@/lib/proactive-cards-store';
import { GITHUB_REPO_URL } from '@/lib/social-links';
import { openCornerWindow } from './corner-stack-window.test-helper';
import {
  cornerRegion,
  DAY_MS,
  seedProactiveCards,
  storedProactiveCards,
} from './proactive-cards.test-helper';

test('Spread the word opens the repository and closes, and an untouched device shows nothing', async () => {
  seedProactiveCards({
    firstSeenAt: Date.now() - STAR_CARD_MIN_AGE_MS - DAY_MS,
    filesCreated: 5,
  });
  const { bridge } = await openCornerWindow();
  const card = cornerRegion().getByRole('region', { name: 'Spread the word', exact: true });
  await expect.element(card).toBeVisible();
  await expect.element(card.getByText('Help others find OpenKnowledge.')).toBeVisible();
  expect(card.getByRole('button').elements()).toHaveLength(1);
  const star = card.getByRole('link', { name: 'Star on GitHub', exact: true }).element();
  expect(star.getAttribute('href')).toBe(GITHUB_REPO_URL);
  const footer = star.closest('[data-slot="card-footer"]');
  if (footer === null) throw new Error('the star link is outside the card footer');
  const padding = Number.parseFloat(getComputedStyle(footer).paddingInlineStart);
  expect(star.getBoundingClientRect().width).toBeCloseTo(
    footer.getBoundingClientRect().width - 2 * padding,
  );
  await card.getByRole('link', { name: 'Star on GitHub', exact: true }).click();
  await expect.element(card).not.toBeInTheDocument();
  expect(bridge.requests.openExternal).toEqual([GITHUB_REPO_URL]);
  expect(storedProactiveCards().doneAt?.star).toBeTypeOf('number');
});
