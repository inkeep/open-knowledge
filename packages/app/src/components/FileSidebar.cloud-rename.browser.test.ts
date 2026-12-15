import { afterEach, expect, test, vi } from 'vitest';
import { page } from 'vitest/browser';
import { cleanupCloudWeb, renderCloudWebAt } from '@/cloud-web/cloud-web-shell.test-helper';
import { brainDocumentSocket } from '@/cloud-web/desktop-window/brain-document-socket.test-helper';
import { shellQueries } from '@/cloud-web/shell-data';
import { queryClient } from '@/lib/data/query-client';
import { SETTINGS_API_ACCOUNT } from '@/lib/data/settings-api.test-helper';
import { namespaceListingResponse, parseNamespaceRequest } from './file-tree-namespace.test-helper';

afterEach(cleanupCloudWeb);

async function openBrainEditor() {
  const workspace = { workspaceId: 'ws_garden', name: 'Garden', alias: 'garden' };
  const brain = {
    brainId: '2b1e2c34-5d6f-4a8b-9c0d-1e2f3a4b5c61',
    workspaceId: workspace.workspaceId,
    name: 'Garden Notes',
    alias: 'notes',
  };
  const sibling = {
    brainId: '1a0d9c8b-7e6f-4a5b-8c3d-2e1f0a9b8c71',
    workspaceId: workspace.workspaceId,
    name: 'Herb Ledger',
    alias: 'herbs',
  };
  const address = '/garden/notes/';

  await page.viewport(1280, 800);
  vi.stubGlobal('WebSocket', brainDocumentSocket('A note for the garden.'));
  const { fake, router } = renderCloudWebAt(
    address,
    { workspaces: [workspace], brains: [sibling, brain] },
    (url, init) => {
      if (url.pathname.endsWith('/api/config')) {
        return Promise.resolve(
          Response.json({
            projectId: brain.brainId,
            collabUrl: `${location.origin.replace(/^http/, 'ws')}/brains/${brain.brainId}/collab`,
            runtimeProfile: 'store-backed',
            singleFile: false,
          }),
        );
      }
      if (url.pathname.endsWith('/api/server-info'))
        return Promise.resolve(Response.json({ serverInstanceId: 'garden-notes' }));
      if (url.pathname.endsWith(`/v1/brains/${brain.brainId}/skills`))
        return Promise.resolve(
          Response.json({ items: [], nextCursor: null, etag: null, hostAliases: {} }),
        );
      const listing = parseNamespaceRequest(url.href, init);
      return listing === undefined
        ? undefined
        : Promise.resolve(namespaceListingResponse(listing, []));
    },
  );

  const files = page.getByRole('navigation', { name: 'File sidebar' });
  const brains = shellQueries(SETTINGS_API_ACCOUNT.userId).brains(workspace.workspaceId);
  return {
    address,
    brain,
    fake,
    files,
    projects: brains,
    queryKey: brains.queryKey,
    router,
    sibling,
  };
}

test('the Files heading shows a renamed Cloud brain without reopening it', async () => {
  const {
    address,
    brain,
    fake,
    files,
    projects: brains,
    queryKey,
    router,
    sibling,
  } = await openBrainEditor();
  const renamed = 'Orchard Notes';
  const before = files.getByRole('button', { name: brain.name, exact: true });
  const after = files.getByRole('button', { name: renamed, exact: true });
  await expect.element(before).toBeVisible();
  const listed = await queryClient.ensureQueryData(brains);
  expect(listed.items.map((item) => item.name).toSorted()).toEqual(
    [sibling.name, brain.name].toSorted(),
  );

  const listedBrain = fake.brains.get(brain.brainId) ?? expect.unreachable('Missing test brain');
  listedBrain.brain = { ...listedBrain.brain, name: renamed };
  await queryClient.invalidateQueries({ queryKey, exact: true }, { throwOnError: true });

  const topBar = page.getByRole('banner', { name: 'Application' });
  await expect
    .element(topBar.getByRole('button', { name: `Search ${renamed}`, exact: true }))
    .toBeVisible();
  expect(router.state.location.pathname).toBe(address);
  await expect.element(before.or(after)).toHaveAccessibleName(renamed);
});

test('the Files heading keeps the entered name when the Cloud brain is missing from the list', async () => {
  const { address, brain, fake, files, queryKey, router } = await openBrainEditor();
  const heading = files.getByRole('button', { name: brain.name, exact: true });
  await expect.element(heading).toBeVisible();

  const toggle = page.getByRole('button', { name: 'Workspace sidebar' });
  if (toggle.element().getAttribute('aria-expanded') === 'false') await toggle.click();
  fake.replaceEveryAnswer('brains.list', { items: [], nextCursor: null });
  await queryClient.invalidateQueries({ queryKey, exact: true }, { throwOnError: true });
  await expect.element(page.getByText('No brains yet.', { exact: true })).toBeVisible();
  expect(router.state.location.pathname).toBe(address);
  await expect.element(heading).toBeVisible();
});
