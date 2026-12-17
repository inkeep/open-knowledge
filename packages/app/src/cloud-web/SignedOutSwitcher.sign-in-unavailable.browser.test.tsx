import { screen, within } from '@testing-library/react';
import { beforeEach, expect, test, vi } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import {
  expectSwitcherClosed,
  renderSignedOutSwitcher,
  signInAction,
  switcherList,
} from './this-computer-switchers.test-helper';

beforeEach(async () => {
  await page.viewport(1280, 800);
});

test('while sign-in is not available, Workspaces says so and offers Try again in place of Sign in', async () => {
  const tryAgain = vi.fn<() => void>();
  const signIn = signInAction({ unavailable: { tryAgain } });
  renderSignedOutSwitcher({ signIn });
  await userEvent.click(await screen.findByRole('button', { name: 'This Mac. Switch workspace' }));
  const list = await switcherList();

  const retry = await within(list).findByRole('menuitem', {
    name: 'Try again',
    description: "Sign-in isn't available right now",
  });
  expect(
    within(within(list).getByRole('group', { name: 'Workspaces' })).getByText(
      "Sign-in isn't available right now",
    ),
  ).toBeVisible();
  expect(within(list).queryByRole('menuitem', { name: 'Sign in' })).toBeNull();

  await userEvent.click(retry);

  await expectSwitcherClosed();
  expect(tryAgain).toHaveBeenCalledTimes(1);
  expect(signIn.start).not.toHaveBeenCalled();
  expect(signIn.stopWaiting).not.toHaveBeenCalled();
});
