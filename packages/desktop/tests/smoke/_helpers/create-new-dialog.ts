import { APP_SHELL_ORIGIN } from '@inkeep/openknowledge-core';
import type { Page } from '@playwright/test';
import { expect } from './smoke-test';

export const THIS_MAC_HOME_ADDRESS = `${APP_SHELL_ORIGIN}/this-device/`;

export function homeNewBrainButton(page: Page) {
  return page.getByRole('main').getByRole('button', { name: /^New brain/ });
}

export async function typeBrainName(page: Page, name: string): Promise<void> {
  const nameInput = page.getByTestId('create-name');
  await expect(nameInput).toBeVisible({ timeout: 5_000 });
  await nameInput.fill(name);
}
