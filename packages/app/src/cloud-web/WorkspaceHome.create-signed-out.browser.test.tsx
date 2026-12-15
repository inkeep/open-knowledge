import { act, screen, waitFor, within } from '@testing-library/react';
import { afterEach, expect, test } from 'vitest';
import { userEvent } from 'vitest/browser';
import { showFailureToast } from '@/components/failure-toast';
import { BaseToaster } from '@/components/ui/base-toast';
import { publicApiError } from '@/test-utils/brain-api-fetch.test-helper';
import { exactTextContent } from '@/test-utils/exact-text.test-helper';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import { cleanupCloudWeb, renderCloudWebAt } from './cloud-web-shell.test-helper';

const ACME = { workspaceId: 'ws_acme', name: 'Acme', alias: 'acme' };

afterEach(cleanupCloudWeb);

test('a brain creation the server refuses because the session ended offers to sign in again', async () => {
  renderWithI18n(<BaseToaster />);
  const { shownAt } = renderCloudWebAt('/acme', { workspaces: [ACME], brains: [] }, (url, init) => {
    if (url.pathname === `/v1/workspaces/${ACME.workspaceId}/brain-aliases/preview`)
      return Promise.resolve(Response.json({ alias: 'roadmap' }));
    if (init.method === 'POST' && url.pathname === `/v1/workspaces/${ACME.workspaceId}/brains`)
      return Promise.resolve(publicApiError(401, 'UNAUTHORIZED', 'Sign in to continue'));
    return undefined;
  });
  await shownAt('/acme');
  act(() => {
    showFailureToast("We couldn't create Notes. Try again.");
  });
  const tray = screen.getByRole('region', { name: 'Notifications' });
  expect(
    within(tray).getByText(exactTextContent("We couldn't create Notes. Try again.")),
  ).toBeVisible();
  await userEvent.click(
    await waitFor(() =>
      within(screen.getByRole('main')).getByRole('button', { name: /New brain/ }),
    ),
  );
  const dialog = await screen.findByRole('dialog', { name: 'Create new brain' });
  await userEvent.type(within(dialog).getByRole('textbox', { name: 'Brain name' }), 'Roadmap');
  await waitFor(() =>
    expect(within(dialog).getByTestId('web-create-url').textContent).toContain('/acme/roadmap'),
  );

  await userEvent.click(within(dialog).getByRole('button', { name: 'Create brain' }));

  await waitFor(() => expect(screen.getByRole('button', { name: 'Sign in again' })).toBeTruthy());
  expect(screen.getByText(exactTextContent("You're signed out"))).toBeTruthy();
  expect(screen.queryByText(exactTextContent("We couldn't create Roadmap. Try again."))).toBeNull();
});
