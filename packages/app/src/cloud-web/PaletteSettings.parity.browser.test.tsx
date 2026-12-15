import { screen } from '@testing-library/react';
import { afterEach, beforeEach, expect, onTestFinished, test } from 'vitest';
import { page } from 'vitest/browser';
import { switchBrainScope } from '@/lib/brain-scope';
import {
  SETTINGS_API_ACCOUNT,
  type SettingsApiBrainSeed,
  type SettingsApiWorkspaceSeed,
} from '@/lib/data/settings-api.test-helper';
import { cleanupCloudWeb, renderCloudWebAt } from './cloud-web-shell.test-helper';
import { OFFERED_WHATEVER_THE_PAGE_STATE } from './palette-settings';
import {
  ACME,
  EVERY_VOWEL,
  GLOBEX,
  HANDBOOK_ID,
  paletteAndSearchDifferences,
} from './settings-search.test-helper';

const SAM: SettingsApiWorkspaceSeed = {
  workspaceId: 'ws_sam',
  name: 'Sam',
  alias: 'sam',
  role: 'owner',
  kind: 'personal',
};

function brain(workspace: SettingsApiWorkspaceSeed, role: 'owner' | 'editor' | 'viewer') {
  return {
    brainId: HANDBOOK_ID,
    workspaceId: workspace.workspaceId,
    name: 'Handbook',
    alias: 'handbook',
    role,
  } satisfies SettingsApiBrainSeed;
}

beforeEach(async () => {
  const { innerWidth, innerHeight } = window;
  onTestFinished(() => page.viewport(innerWidth, innerHeight));
  await page.viewport(1280, 800);
});

afterEach(() => {
  cleanupCloudWeb();
  switchBrainScope({ brainPath: null });
});

function answerBrainSearch(url: URL): Promise<Response> | undefined {
  if (!url.pathname.endsWith(`/v1/brains/${HANDBOOK_ID}/search`)) return undefined;
  return Promise.resolve(Response.json({ items: [] }));
}

const CASES = [
  {
    name: 'a team brain owner with a Google picture',
    path: '/acme/handbook/',
    workspaces: [ACME, GLOBEX],
    seededBrain: brain(ACME, 'owner'),
    account: {
      ...SETTINGS_API_ACCOUNT,
      image: 'https://localhost/avatars/sam.png',
      imageSource: 'sign_in' as const,
    },
  },
  {
    name: 'a team brain viewer who is a workspace admin',
    path: '/acme/handbook/',
    workspaces: [{ ...ACME, role: 'admin' }],
    seededBrain: brain(ACME, 'viewer'),
    account: SETTINGS_API_ACCOUNT,
  },
  {
    name: 'a Personal brain owner',
    path: '/sam/handbook/',
    workspaces: [SAM],
    seededBrain: brain(SAM, 'owner'),
    account: SETTINGS_API_ACCOUNT,
  },
] as const;

test.each(CASES)(
  'for $name, the palette offers exactly the settings the brain and workspace Settings searches find',
  async ({ path, workspaces, seededBrain, account }) => {
    const workspaceSettings = `/${workspaces[0].alias}/~/settings/general`;
    const shell = renderCloudWebAt(
      path,
      { workspaces, brains: [seededBrain], account },
      answerBrainSearch,
    );
    await shell.shownAt(path);

    const differences = await paletteAndSearchDifferences({
      queries: EVERY_VOWEL,
      offeredWhateverThePageState: OFFERED_WHATEVER_THE_PAGE_STATE,
      searches: [
        {
          layers: ['project'],
          open: async () => {
            await shell.router.navigate({ href: `${path}?settings=general` });
            await shell.shownAt(path);
            await screen.findByRole('heading', { name: 'General' });
          },
        },
        {
          layers: ['workspace', 'account'],
          open: async () => {
            await shell.router.navigate({ href: workspaceSettings });
            await shell.shownAt(workspaceSettings);
            await screen.findByRole('heading', { level: 1, name: 'General' });
          },
        },
      ],
    });

    expect(differences, differences.join('\n')).toEqual([]);
  },
);
