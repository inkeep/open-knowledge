import { expect, onTestFinished, test } from 'vitest';
import { page } from 'vitest/browser';
import { ONBOARDING_CARD_STORAGE_KEY, type OnboardingCardState } from '@/lib/onboarding-card-store';
import { FEEDBACK_CARD_DELAY_MS } from '@/lib/proactive-cards-store';
import { openCornerWindow } from './corner-stack-window.test-helper';
import { openPaneDocument } from './pane-window.test-helper';
import { seedProactiveCards } from './proactive-cards.test-helper';

test('the checklist sits in the workspace sidebar footer and holds back a due corner card', async () => {
  const saved = {
    initialized: true,
    steps: { brain: true, file: false, invited: false, usedAgents: false },
    dismissed: false,
    completed: false,
  } satisfies OnboardingCardState;
  localStorage.setItem(ONBOARDING_CARD_STORAGE_KEY, JSON.stringify(saved));
  onTestFinished(() => localStorage.removeItem(ONBOARDING_CARD_STORAGE_KEY));
  seedProactiveCards({ doneAt: { star: Date.now() - FEEDBACK_CARD_DELAY_MS } });
  await openCornerWindow({ terminal: true });
  await openPaneDocument();
  const fileSidebar = page.getByRole('navigation', { name: 'File sidebar', exact: true });
  const checklist = page.getByRole('region', { name: 'Get set up', exact: true });
  await expect.element(fileSidebar).toBeVisible();
  await page.getByRole('button', { name: 'Workspace sidebar' }).click();
  await expect.element(checklist).toBeVisible();

  const list = checklist.element();
  expect(list.closest('[data-slot="sidebar-footer"]')).not.toBeNull();
  expect(list.closest('[aria-label="File sidebar"]')).toBeNull();

  const lineCount = (text: string) => {
    const range = document.createRange();
    const label = checklist.getByText(text, { exact: false }).element().lastChild;
    if (label === null) throw new Error(`the checklist has no ${text} row`);
    range.selectNodeContents(label);
    return new Set([...range.getClientRects()].map((rect) => Math.round(rect.top))).size;
  };
  await expect.poll(() => lineCount('Create a file')).toBe(1);

  expect(
    document.querySelector('[data-testid="corner-card-stack-column"]')?.childElementCount,
  ).toBe(0);
});
