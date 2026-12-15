import { expect, onTestFinished, test } from 'vitest';
import { page } from 'vitest/browser';
import { installOnboardingToastListener } from '@/lib/install-onboarding-toast';
import { openCornerWindow } from './corner-stack-window.test-helper';

test('a startup integrations toast uses the default corner and can close independently of feedback', async () => {
  const { bridge } = await openCornerWindow({
    feedback: true,
    beforeStart: () => {
      const unsubscribe = installOnboardingToastListener({ bridge: window.okDesktop });
      if (unsubscribe !== undefined) onTestFinished(unsubscribe);
    },
  });
  const corner = page.getByRole('region', { name: 'Updates and feedback', exact: true });
  const feedback = corner.getByRole('region', { name: 'Share feedback', exact: true });
  await expect.element(feedback).toBeVisible();
  const original = feedback.element();

  const summary = 'could not write shell profile';
  bridge.sendOnboardingToast({
    kind: 'startup-reclaim',
    path: { status: 'failed', summary },
  });
  const notifications = page.getByRole('region', { name: 'Notifications', exact: true });
  const toast = notifications.getByRole('dialog', {
    name: `PATH install failed: ${summary}`,
  });
  await expect.element(toast).toBeVisible();
  const toastCard = toast.element();
  await expect
    .poll(
      () => {
        const toastBox = toastCard.getBoundingClientRect();
        const cardBox = original.getBoundingClientRect();
        if (toastBox.left < cardBox.right) return false;
        return toastCard.contains(
          document.elementFromPoint(
            toastBox.x + toastBox.width / 2,
            toastBox.y + toastBox.height / 2,
          ),
        );
      },
      { message: 'the toast receives the pointer in its own corner' },
    )
    .toBe(true);
  const bounds = toastCard.getBoundingClientRect();
  expect(bounds.left).toBeGreaterThan(innerWidth / 2);
  expect(bounds.bottom).toBeGreaterThan(innerHeight / 2);

  await toast.getByRole('button', { name: 'Close toast' }).click();
  await expect.element(toast).not.toBeInTheDocument();
  await expect.element(feedback.getByRole('radio', { name: 'Good', exact: true })).toBeVisible();
  expect(feedback.element()).toBe(original);
});
