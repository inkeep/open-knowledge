import { expect, test } from 'vitest';
import { page } from 'vitest/browser';
import { openCornerWindow } from './corner-stack-window.test-helper';

const LIVE_REGION =
  '[role="status"], [role="alert"], [role="log"], [role="marquee"], [role="timer"], [aria-live]:not([aria-live="off"]), output';

test('the shell corner names its regions, leaves update failures to the toast tray and exposes only the intended polite status and validation alert', async () => {
  const opened = await openCornerWindow({ newsletter: true });
  opened.bridge.updateEvents.relaunchFailed({
    version: '9.9.9',
    downloadUrl: 'https://example.test/download',
  });
  const stack = page.getByRole('region', { name: 'Updates and feedback', exact: true });
  const tray = page.getByRole('region', { name: 'Notifications', exact: true });
  const failure = tray.getByRole('dialog').filter({ hasText: "Update to 9.9.9 didn't install." });
  await expect.element(failure).toBeVisible();
  const corner = page.getByTestId('corner-card-stack').element();
  expect(tray.elements()).toHaveLength(1);
  expect(tray.element().getAttribute('aria-label')).not.toMatch(/updates|feedback/i);
  expect(corner.contains(failure.element())).toBe(false);
  await failure.getByRole('button', { name: 'Close toast' }).click();
  await expect.element(failure).not.toBeInTheDocument();

  const newsletter = stack.getByRole('region', { name: 'Stay in the loop', exact: true });
  await expect.element(newsletter).toBeVisible();
  const [status, ...others] = stack.element().querySelectorAll(LIVE_REGION);
  expect(others).toEqual([]);
  expect(status?.textContent).toContain('Product updates in your inbox.');

  await newsletter.getByRole('textbox', { name: 'Email address' }).fill('not-an-email');
  await newsletter.getByRole('button', { name: 'Subscribe', exact: true }).click();
  const error = newsletter.getByRole('alert');
  await expect.element(error).toHaveTextContent('Please enter a valid email address.');
  expect([...stack.element().querySelectorAll(LIVE_REGION)]).toEqual([status, error.element()]);
});
