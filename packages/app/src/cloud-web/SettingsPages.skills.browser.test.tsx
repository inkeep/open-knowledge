import {
  createMemoryHistory,
  createRootRoute,
  createRouter,
  RouterProvider,
} from '@tanstack/react-router';
import { screen } from '@testing-library/react';
import { beforeEach, expect, onTestFinished, test, vi } from 'vitest';
import { page } from 'vitest/browser';
import {
  cloudBrainIdentity,
  mountSettingsSection,
} from '@/lib/data/settings-section-harness.test-helper';
import { brainSettingsRoutes, shownAddress } from './brain-settings-routes.test-helper';
import { markPageAsCloudWeb } from './cloud-web-shell.test-helper';

beforeEach(async () => {
  await page.viewport(1280, 800);
});

const WORKSPACE = { workspaceId: 'ws_acme', name: 'Acme', alias: 'acme' };
const BRAIN = {
  brainId: '7a3c1e2b-9d4f-4c6e-8b0a-2f1e3d4c5b6a',
  workspaceId: WORKSPACE.workspaceId,
  name: 'Research',
  alias: 'research',
};

function openOldSkillsAddress(host: 'desktop' | 'cloud-web') {
  if (host === 'desktop') {
    vi.stubGlobal('okDesktop', { config: { cloudServer: location.origin } });
  } else {
    vi.stubGlobal('okDesktop', undefined);
    const marker = markPageAsCloudWeb();
    onTestFinished(() => marker.remove());
  }
  const root = createRootRoute();
  const router = createRouter({
    routeTree: root.addChildren([brainSettingsRoutes(root)]),
    history: createMemoryHistory({ initialEntries: ['/acme/research/~/settings/skills'] }),
    trailingSlash: 'preserve',
  });
  mountSettingsSection(() => <RouterProvider router={router} />, {
    brainPath: '/acme/research',
    workspaces: [WORKSPACE],
    brains: [BRAIN],
    brain: cloudBrainIdentity(BRAIN.brainId),
  });
  return router;
}

test.each(['desktop', 'cloud-web'] as const)(
  "a Cloud brain's old Skills Studio settings address opens General on the %s host",
  async (host) => {
    const router = openOldSkillsAddress(host);

    expect(await screen.findByRole('dialog', { name: 'General' })).toBeVisible();
    expect(shownAddress(router)).toBe('/acme/research/?settings=general');
  },
);
