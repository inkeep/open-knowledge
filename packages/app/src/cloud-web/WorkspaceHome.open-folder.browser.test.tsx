import { screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import type {
  SettingsApiBrainSeed,
  SettingsApiWorkspaceSeed,
} from '@/lib/data/settings-api.test-helper';
import { installDesktopBridgeStandIn } from '@/lib/desktop-bridge-stand-in.test-helper';
import { cleanupCloudWeb, renderCloudWebAt } from './cloud-web-shell.test-helper';

beforeEach(async () => {
  await page.viewport(1280, 800);
});

afterEach(cleanupCloudWeb);

const ACME: SettingsApiWorkspaceSeed = {
  workspaceId: 'ws_acme',
  name: 'Acme',
  alias: 'acme',
  kind: 'team',
};
const HANDBOOK: SettingsApiBrainSeed = {
  brainId: 'b0000014-0000-4000-8000-000000000087',
  workspaceId: ACME.workspaceId,
  name: 'Handbook',
  alias: 'handbook',
  role: 'editor',
};

const HOME_ACTIONS = ['New file', 'New brain', 'Open folder', 'Invite people'];

function home() {
  return within(screen.getByRole('main', { hidden: true }));
}

function offered(): string[] {
  return home()
    .queryAllByRole('button')
    .flatMap((button) => HOME_ACTIONS.filter((name) => button.textContent?.startsWith(name)));
}

async function workspaceHome(
  window: 'desktop main window' | 'browser',
  {
    workspace = ACME,
    brains = [HANDBOOK],
  }: {
    readonly workspace?: SettingsApiWorkspaceSeed;
    readonly brains?: readonly SettingsApiBrainSeed[];
  } = {},
) {
  if (window === 'desktop main window')
    installDesktopBridgeStandIn({
      windowKind: 'main',
      otherMembers: {
        platform: 'darwin',
        signalThemeApplied: () => {},
        editor: {
          notifyActiveTargetChanged: () => {},
          notifyViewMenuStateChanged: () => {},
          notifyServerCapabilitiesChanged: () => {},
          notifyBackgroundThrottle: () => {},
        },
      },
    });
  const shell = renderCloudWebAt(
    `/${workspace.alias}`,
    { workspaces: [workspace], brains },
    undefined,
    undefined,
    window === 'desktop main window' ? { windowKind: 'main' } : {},
  );
  await shell.shownAt(`/${workspace.alias}`);
  await waitFor(() => expect(offered()).not.toEqual([]));
}

async function openFolderDialog(): Promise<HTMLElement> {
  return screen.findByRole('dialog', { name: 'Open a folder' });
}

describe('Open folder on a workspace Home in a desktop main window', () => {
  test('follows New brain in the action row and opens Open a folder that names the workspace and says what happens next', async () => {
    await workspaceHome('desktop main window');

    await waitFor(() =>
      expect(offered()).toEqual(['New file', 'New brain', 'Open folder', 'Invite people']),
    );
    await userEvent.click(home().getByRole('button', { name: 'Open folder' }));

    const dialog = within(await openFolderDialog());
    const description = dialog.getByText(/Turn an existing folder/);
    expect(description.textContent).toBe(
      'Turn an existing folder on your computer into a brain in Acme. Everyone in Acme can open it.',
    );
    expect(dialog.getByRole('button', { name: 'Browse' })).toHaveAccessibleDescription(
      'Nothing uploads until you confirm. The folder stays where it is and keeps syncing with the brain, so edits in either place change these files.',
    );
    expect(dialog.getByRole('button', { name: 'Continue' })).toBeDisabled();
    expect(dialog.queryByRole('button', { name: 'Open folder' })).toBeNull();

    await userEvent.click(dialog.getByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(home().getByRole('button', { name: 'Open folder' })).toHaveFocus());
  });

  test('sits after New brain as a card on an empty workspace Home and opens the same dialog', async () => {
    await workspaceHome('desktop main window', { brains: [] });

    await waitFor(() => expect(offered()).toEqual(['New brain', 'Open folder', 'Invite people']));
    const card = home().getByRole('button', { name: /^Open folder/ });
    expect(card.textContent).toBe(
      'Open folderTurn a folder on this computer into a brain in this workspace.',
    );
    await userEvent.click(card);

    const dialog = within(await openFolderDialog());
    expect(dialog.getByText(/Turn an existing folder/).textContent).toBe(
      'Turn an existing folder on your computer into a brain in Acme. Everyone in Acme can open it.',
    );
    expect(dialog.getByRole('button', { name: 'Continue' })).toBeVisible();

    await userEvent.click(dialog.getByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(card).toHaveFocus());
  });

  test.each([
    ['a Home listing brains', [HANDBOOK]],
    ['an empty Home', []],
  ] as const)(
    'is not offered on %s to someone who cannot create brains there',
    async (_view, brains) => {
      await workspaceHome('desktop main window', {
        workspace: { ...ACME, role: 'member', canCreateBrains: false, canInviteMembers: true },
        brains,
      });

      await waitFor(() => expect(offered()).toContain('Invite people'));
      expect(offered()).not.toContain('Open folder');
    },
  );
});

describe('Open folder on a workspace Home in a browser', () => {
  test.each([
    ['a Home listing brains', [HANDBOOK]],
    ['an empty Home', []],
  ] as const)('is not offered on %s', async (_view, brains) => {
    await workspaceHome('browser', { brains });

    await waitFor(() => expect(offered()).toContain('Invite people'));
    expect(offered()).not.toContain('Open folder');
  });
});
