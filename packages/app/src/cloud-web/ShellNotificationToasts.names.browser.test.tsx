import { act } from '@testing-library/react';
import { afterEach, expect, test } from 'vitest';
import { page } from 'vitest/browser';
import { dynamicActivate } from '@/lib/activate-locale';
import { personCredit } from '@/notifications/notifications-api.test-helper';
import { resolvedStyle } from '../../tests/foundation/resolved-style.test-helper';
import { closeShell, mention, openShellAt } from './shell-notification-toasts.test-helper';

afterEach(async () => {
  await closeShell();
  await dynamicActivate('en');
});

test('a localized mention keeps literal names in the toast and the compact read inbox row', async ({
  onTestFinished,
}) => {
  const { innerWidth, innerHeight } = window;
  onTestFinished(() => page.viewport(innerWidth, innerHeight));
  await page.viewport(480, 640);
  const shell = await openShellAt('/acme');
  await act(() => dynamicActivate('ko'));
  const actor = 'Alex <br/> “notes”';
  const title = `Research-${'roadmap'.repeat(16)}-مراجعة`;
  const notification = mention('literal', {
    title,
    actor: personCredit({ userId: 'user_alex', name: actor }),
  });
  await shell.poll(notification);

  const sentence = `${actor}이(가) ${title}에서 회원님을 언급했습니다`;
  const heading = page.getByRole('heading', { name: /Research-/ });
  await expect.element(heading).toBeVisible();
  expect(heading.element()).toHaveAccessibleName(sentence);
  const name = heading.getByText(title, { exact: true }).element();
  await document.fonts.ready;
  const range = document.createRange();
  range.selectNodeContents(name);
  const headingBounds = heading.element().getBoundingClientRect();
  expect(range.getClientRects().length).toBeGreaterThan(1);
  expect(range.getBoundingClientRect().right).toBeLessThanOrEqual(headingBounds.right + 1);
  expect(getComputedStyle(name).unicodeBidi).toBe('isolate');
  expect(Number(getComputedStyle(name).fontWeight)).toBe(
    Number(getComputedStyle(heading.element()).fontWeight) + 100,
  );

  shell.notifications.items = [{ ...notification, readAt: notification.updatedAt }];
  await page.getByTestId('notification-bell').click();
  const row = page.getByTestId('inbox-popover').getByRole('link', { name: /Alex/ });
  await expect.element(row).toBeVisible();
  expect(row.element().getAttribute('aria-label')).toContain(sentence);
  const person = row.getByText(actor, { exact: true }).element();
  const prose = person.parentElement;
  if (prose === null) throw new Error('The name has no prose host.');
  expect(getComputedStyle(prose).webkitLineClamp).toBe('2');
  const muted = resolvedStyle('color', 'var(--muted-foreground)');
  expect(muted).not.toBe(resolvedStyle('color', 'var(--foreground)'));
  expect(getComputedStyle(prose).color).toBe(muted);
  expect(getComputedStyle(person).color).toBe(getComputedStyle(prose).color);
  expect(Number(getComputedStyle(person).fontWeight)).toBe(
    Number(getComputedStyle(prose).fontWeight) + 100,
  );
});
