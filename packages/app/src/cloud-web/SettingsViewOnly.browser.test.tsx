import { screen, within } from '@testing-library/react';
import { afterEach, beforeEach, expect, onTestFinished, test } from 'vitest';
import { page } from 'vitest/browser';
import { cleanupCloudWeb, renderCloudWebAt } from './cloud-web-shell.test-helper';
import { ACME, handbook } from './settings-search.test-helper';

beforeEach(async () => {
  const { innerWidth, innerHeight } = window;
  onTestFinished(() => page.viewport(innerWidth, innerHeight));
  await page.viewport(1280, 800);
});

afterEach(cleanupCloudWeb);

async function openPeople(role: 'owner' | 'editor') {
  const shell = renderCloudWebAt('/acme/handbook/?settings=people', {
    workspaces: [ACME],
    brains: [handbook(role)],
  });
  await shell.shownAt('/acme/handbook/');
  await screen.findByRole('dialog', { name: 'People and access' });
}

test('an editor sees Workspace access as text with no View only marker', async () => {
  await openPeople('editor');

  const row = await screen.findByRole('group', { name: 'Workspace access' });
  expect(within(row).queryByRole('combobox')).toBeNull();
  expect(row).not.toHaveAccessibleDescription(/View only/);
  expect(within(row).queryByText('View only')).toBeNull();
});

test('an owner who can change Workspace access sees no View only marker', async () => {
  await openPeople('owner');

  expect(await screen.findByRole('combobox', { name: 'Workspace access' })).toBeVisible();
  expect(screen.queryByText('View only')).toBeNull();
});
