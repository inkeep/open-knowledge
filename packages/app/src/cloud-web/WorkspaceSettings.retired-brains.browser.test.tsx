import { screen } from '@testing-library/react';
import { afterEach, expect, test } from 'vitest';
import { cleanupCloudWeb, renderCloudWebAt } from './cloud-web-shell.test-helper';
import { ACME } from './settings-search.test-helper';

afterEach(cleanupCloudWeb);

test.each([
  '/acme/~/settings/projects',
  '/acme/~/settings/projects/',
  '/acme/~/settings/brains',
  '/acme/~/settings/brains/',
])(
  'the old Brains tab address %s opens Storage in its place, which lists the brains to members who cannot edit the workspace',
  async (address) => {
    const shell = renderCloudWebAt(address, {
      workspaces: [{ ...ACME, role: 'member' }],
      brains: [],
    });

    await shell.shownAt('/acme/~/settings/storage');
    expect(shell.router.history.length).toBe(1);
    expect(await screen.findByRole('heading', { level: 1, name: 'Storage' })).toBeVisible();
  },
);
