import { screen, waitFor, within } from '@testing-library/react';
import { afterEach, expect, test } from 'vitest';
import { userEvent } from 'vitest/browser';
import { publicApiError } from '@/test-utils/brain-api-fetch.test-helper';
import { cleanupCloudWeb, renderCloudWebAt } from './cloud-web-shell.test-helper';

const ACME = { workspaceId: 'ws_acme', name: 'Acme', alias: 'acme' };

afterEach(cleanupCloudWeb);

test('a brain URL check the server refuses because the session ended offers to sign in again', async () => {
  const previews: string[] = [];
  const { shownAt } = renderCloudWebAt('/acme', { workspaces: [ACME], brains: [] }, (url) => {
    if (url.pathname !== `/v1/workspaces/${ACME.workspaceId}/brain-aliases/preview`)
      return undefined;
    previews.push(url.pathname);
    return Promise.resolve(publicApiError(401, 'UNAUTHORIZED', 'Sign in to continue'));
  });
  await shownAt('/acme');
  await userEvent.click(
    await waitFor(() =>
      within(screen.getByRole('main')).getByRole('button', { name: /New brain/ }),
    ),
  );
  const dialog = await screen.findByRole('dialog', { name: 'Create new brain' });

  await userEvent.type(within(dialog).getByRole('textbox', { name: 'Brain name' }), 'Roadmap');

  await waitFor(() => expect(screen.getByRole('button', { name: 'Sign in again' })).toBeTruthy());
  expect(previews.length).toBeGreaterThan(0);
  expect(screen.getByText("You're signed out")).toBeTruthy();
  expect(screen.queryByRole('dialog', { name: 'Create new brain' })).toBeNull();
});
