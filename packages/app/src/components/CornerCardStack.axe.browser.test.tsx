import axe from 'axe-core';
import { expect, test } from 'vitest';
import { page } from 'vitest/browser';
import { openCornerWindow } from './corner-stack-window.test-helper';

const rules = {
  runOnly: { type: 'tag' as const, values: ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa'] },
};

test('the shell newsletter card has no serious accessibility violations', async () => {
  await openCornerWindow({ newsletter: true });
  const stack = page.getByRole('region', { name: 'Updates and feedback', exact: true });
  const newsletter = stack.getByRole('region', { name: 'Stay in the loop', exact: true });
  await expect.element(newsletter).toBeVisible();
  const subscription = await axe.run(stack.element(), rules);
  expect(subscription.passes.length).toBeGreaterThan(0);
  expect(
    subscription.violations.filter(
      (violation) => violation.impact === 'serious' || violation.impact === 'critical',
    ),
  ).toEqual([]);
  const invalidImage = document.createElement('img');
  invalidImage.src =
    'data:image/svg+xml,%3Csvg xmlns="http://www.w3.org/2000/svg" width="16" height="16"/%3E';
  newsletter.element().append(invalidImage);
  try {
    const control = await axe.run(stack.element(), rules);
    expect(control.violations.map((violation) => violation.id)).toContain('image-alt');
  } finally {
    invalidImage.remove();
  }
});
