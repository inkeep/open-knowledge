import type { CloudFolderState } from '@inkeep/openknowledge-core/desktop-bridge';
import {
  createMemoryHistory,
  createRootRoute,
  createRouter,
  RouterProvider,
} from '@tanstack/react-router';
import { act, screen, within } from '@testing-library/react';
import { beforeEach, expect, onTestFinished, test, vi } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { CloudFolderBadge } from '@/components/CloudFolderBadge';
import {
  BRAIN_ID,
  folderState,
  showCloudBrain,
  stuckDoc,
} from '@/components/CloudFolderBadge.test-helper';
import { _resetAppliedWindowView } from '@/lib/applied-window-report';
import { _resetCloudFolderState } from '@/lib/cloud-folder-state';
import {
  cloudBrainIdentity,
  mountSettingsSection,
} from '@/lib/data/settings-section-harness.test-helper';
import { BrainShown } from './BrainShown';
import { brainSettingsRoutes, shownAddress } from './brain-settings-routes.test-helper';
import { markPageAsCloudWeb } from './cloud-web-shell.test-helper';
import { shellBrainPath } from './shell-paths';

beforeEach(async () => {
  await page.viewport(1280, 800);
});

function mount(
  host: 'desktop-cloud' | 'web-cloud' | 'desktop-opening',
  page: 'general' | 'folder-sync' | 'editor',
  linked: CloudFolderState | null = null,
) {
  const marker = markPageAsCloudWeb();
  onTestFinished(() => marker.remove());
  onTestFinished(_resetCloudFolderState);
  onTestFinished(_resetAppliedWindowView);
  const getFolderState = vi.fn(async () => linked);
  if (host !== 'web-cloud') {
    vi.stubGlobal('okDesktop', {
      platform: 'darwin',
      windowKind: 'main',
      config: { cloudServer: location.origin },
      cloud: {
        getFolderState,
        onFolderState: () => () => {},
        onFolderBranchRequest: () => () => {},
      },
    });
  }
  const root = createRootRoute();
  const initialEntry =
    page === 'editor' ? '/team/field-notes/' : `/team/field-notes/?settings=${page}`;
  const router = createRouter({
    routeTree: root.addChildren([
      brainSettingsRoutes(root, function Editor() {
        return (
          <>
            <BrainShown brainPath={shellBrainPath('team', 'field-notes')} alias="field-notes" />
            <CloudFolderBadge />
          </>
        );
      }),
    ]),
    history: createMemoryHistory({ initialEntries: [initialEntry] }),
    trailingSlash: 'preserve',
  });
  const { user } = mountSettingsSection(() => <RouterProvider router={router} />, {
    brainPath: '/team/field-notes',
    workspaces: [{ workspaceId: 'workspace', name: 'Team', alias: 'team' }],
    brains: [
      {
        brainId: BRAIN_ID,
        workspaceId: 'workspace',
        name: 'Field notes',
        alias: 'field-notes',
      },
    ],
    brain: cloudBrainIdentity(BRAIN_ID),
  });
  if (host === 'desktop-cloud') act(showCloudBrain);
  return { router, user, getFolderState };
}

function sections() {
  return within(screen.getByRole('navigation', { name: 'Brain settings' }));
}

test("the desktop Cloud brain's settings open their Folder sync section", async () => {
  const { router, user, getFolderState } = mount('desktop-cloud', 'general');
  await screen.findByRole('dialog', { name: 'General' });
  await user.click(await sections().findByRole('link', { name: 'Folder sync' }));
  expect(await screen.findByRole('dialog', { name: 'Folder sync' })).toBeVisible();
  expect(await screen.findByRole('button', { name: 'Choose folder' })).toBeVisible();
  expect(shownAddress(router)).toBe('/team/field-notes/?settings=folder-sync');
  expect(getFolderState.mock.calls).toEqual([
    [{ projectUrl: `https://ok.example.com/brains/${BRAIN_ID}` }],
  ]);
});

test('pressing Enter on the folder badge link opens Folder sync over the open brain, with focus in it', async () => {
  const { router } = mount(
    'desktop-cloud',
    'editor',
    folderState({ phase: 'needs-attention', stuck: [stuckDoc()] }),
  );
  await userEvent.click(await screen.findByTestId('cloud-folder-badge'));
  const link = await screen.findByRole('link', { name: 'Folder settings' });
  link.focus();
  expect(link).toHaveFocus();

  await userEvent.keyboard('{Enter}');
  const dialog = await screen.findByRole('dialog', { name: 'Folder sync' });
  await vi.waitFor(() => expect(dialog.contains(document.activeElement)).toBe(true));
  expect(shownAddress(router)).toBe('/team/field-notes/?settings=folder-sync');
});

test('Cloud web omits Folder sync and sends its address to General', async () => {
  const { router } = mount('web-cloud', 'folder-sync');
  expect(await screen.findByRole('dialog', { name: 'General' })).toBeVisible();
  expect(sections().getByRole('link', { name: 'General' })).toBeVisible();
  expect(sections().queryByRole('link', { name: 'Folder sync' })).toBeNull();
  await vi.waitFor(() => expect(shownAddress(router)).toBe('/team/field-notes/?settings=general'));
});

test('the section list offers Folder sync once the desktop finishes opening the Cloud brain', async () => {
  const { router } = mount('desktop-opening', 'general');
  await screen.findByRole('dialog', { name: 'General' });
  expect(sections().queryByRole('link', { name: 'Folder sync' })).toBeNull();

  act(showCloudBrain);

  expect(await sections().findByRole('link', { name: 'Folder sync' })).toBeVisible();
  expect(shownAddress(router)).toBe('/team/field-notes/?settings=general');
});
