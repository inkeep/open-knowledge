import { cleanup } from '@testing-library/react';
import { afterEach, expect, test, vi } from 'vitest';
import { page } from 'vitest/browser';
import { formatShortcut } from '@/lib/keyboard-shortcuts';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import { OnboardingCard } from './OnboardingCard';

afterEach(cleanup);

function renderCard(props: Partial<React.ComponentProps<typeof OnboardingCard>> = {}) {
  const onDismiss = vi.fn();
  const onFinished = vi.fn();
  renderWithI18n(
    <OnboardingCard
      brain={false}
      file={false}
      invited={false}
      usedAgents={false}
      shortcuts={{ file: false, agents: false }}
      onDismiss={onDismiss}
      onFinished={onFinished}
      {...props}
    />,
  );
  return { onDismiss, onFinished };
}

const rows = () =>
  page
    .getByRole('listitem')
    .elements()
    .map((row) => row.textContent);

test('lists each step, says which are done, and offers no buttons for them', async () => {
  renderCard({ brain: true, usedAgents: true });
  await expect.element(page.getByText('2 / 4')).toBeVisible();
  expect(rows()).toEqual([
    'Completed: Create a brain',
    'Create a file',
    'Invite someone',
    'Completed: Use with agents',
  ]);
  expect(page.getByRole('button').elements()).toHaveLength(1);
});

test('leaves Invite someone off where nobody can be invited', async () => {
  renderCard({ brain: true, invited: null });
  await expect.element(page.getByText('1 / 3')).toBeVisible();
  expect(rows()).toEqual(['Completed: Create a brain', 'Create a file', 'Use with agents']);
});

test('shows shortcuts only where they work', async () => {
  renderCard({ shortcuts: { file: true, agents: true } });
  await expect.element(page.getByText(formatShortcut('new-item'))).toBeVisible();
  await expect.element(page.getByText(formatShortcut('open-ask-ai'))).toBeVisible();
  cleanup();
  renderCard({ shortcuts: { file: false, agents: true } });
  await expect.element(page.getByText(formatShortcut('open-ask-ai'))).toBeVisible();
  expect(page.getByText(formatShortcut('new-item')).query()).toBeNull();
  cleanup();
  renderCard({ shortcuts: { file: false, agents: false } });
  await expect.element(page.getByText('Use with agents')).toBeVisible();
  expect(page.getByText(formatShortcut('new-item')).query()).toBeNull();
  expect(page.getByText(formatShortcut('open-ask-ai')).query()).toBeNull();
});

test('Dismiss dismisses', async () => {
  const { onDismiss } = renderCard();
  await page.getByRole('button', { name: 'Dismiss' }).click();
  expect(onDismiss).toHaveBeenCalledOnce();
});

test('says so once every step is done, then finishes', async () => {
  const { onFinished } = renderCard({
    brain: true,
    file: true,
    invited: null,
    usedAgents: true,
    lingerMs: 20,
  });
  await expect.element(page.getByRole('status')).toHaveTextContent("You're all set up!");
  expect(page.getByRole('list').query()).toBeNull();
  await expect.poll(() => onFinished.mock.calls.length).toBe(1);
});
