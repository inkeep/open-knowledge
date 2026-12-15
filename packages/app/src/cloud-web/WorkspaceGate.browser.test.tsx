import { act, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { page } from 'vitest/browser';
import { queryClient } from '@/lib/data/query-client';
import { SETTINGS_API_ACCOUNT } from '@/lib/data/settings-api.test-helper';
import { cleanupCloudWeb, renderCloudWebAt } from './cloud-web-shell.test-helper';
import { shellQueries } from './shell-data';
import { INVITATION_TO_NORTHWIND } from './workspace-join.test-helper';

beforeEach(async () => {
  await page.viewport(1280, 800);
});

const ACME = { workspaceId: 'ws_acme', name: 'Acme', alias: 'acme' };
const DOCS = { workspaceId: 'ws_docs', name: 'Docs', alias: 'docs' };

afterEach(cleanupCloudWeb);

describe('a workspace you lose access to while you use the app', () => {
  test('still gets the lost-access advice after you went to another workspace and came back', async () => {
    const shell = renderCloudWebAt('/acme', { workspaces: [ACME, DOCS] });
    await shell.shownAt('/acme');
    await screen.findByRole('button', { name: /^Workspace: Acme/ });

    await shell.router.navigate({ to: '/$workspace', params: { workspace: 'docs' } });
    await shell.shownAt('/docs');
    await screen.findByRole('button', { name: /^Workspace: Docs/ });
    shell.fake.workspaces = shell.fake.workspaces.filter((entry) => entry.id !== ACME.workspaceId);
    await act(() =>
      queryClient.refetchQueries({
        queryKey: shellQueries(SETTINGS_API_ACCOUNT.userId).workspaces().queryKey,
        exact: true,
      }),
    );

    await shell.router.navigate({ to: '/$workspace', params: { workspace: 'acme' } });
    await shell.shownAt('/acme');

    expect(
      await screen.findByRole('heading', {
        level: 1,
        name: 'You no longer have access to this workspace',
      }),
    ).toBeTruthy();
    expect(screen.queryByText("This page isn't available")).toBeNull();
  });

  test('offers a new invitation to a workspace you lost access to instead of the lost-access advice', async () => {
    const shell = renderCloudWebAt('/acme', {
      workspaces: [ACME, DOCS],
      invitationsForYou: [
        {
          ...INVITATION_TO_NORTHWIND,
          id: 'inv-ws_acme',
          workspaceId: ACME.workspaceId,
          workspaceAlias: 'acme',
          workspaceName: 'Acme',
        },
      ],
    });
    await shell.shownAt('/acme');
    await screen.findByRole('button', { name: /^Workspace: Acme/ });
    await shell.router.navigate({ to: '/$workspace', params: { workspace: 'docs' } });
    await shell.shownAt('/docs');
    await screen.findByRole('button', { name: /^Workspace: Docs/ });
    shell.fake.workspaces = shell.fake.workspaces.filter((entry) => entry.id !== ACME.workspaceId);
    await act(() =>
      queryClient.refetchQueries({
        queryKey: shellQueries(SETTINGS_API_ACCOUNT.userId).workspaces().queryKey,
        exact: true,
      }),
    );

    await shell.router.navigate({ to: '/$workspace', params: { workspace: 'acme' } });
    await shell.shownAt('/acme');

    expect(await screen.findByRole('heading', { level: 1, name: 'Join Acme' })).toBeTruthy();
    expect(screen.queryByText('You no longer have access to this workspace')).toBeNull();
  });

  test('a workspace you never had open in this session says the page is not available', async () => {
    const shell = renderCloudWebAt('/acme', { workspaces: [DOCS] });
    await shell.shownAt('/acme');

    expect(
      await screen.findByRole('heading', { level: 1, name: "This page isn't available" }),
    ).toBeTruthy();
  });
});
