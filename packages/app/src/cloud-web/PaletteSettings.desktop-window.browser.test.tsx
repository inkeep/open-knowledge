import type {
  BackgroundHostStatus,
  OkWindowsTerminalShellsResult,
} from '@inkeep/openknowledge-core/desktop-bridge';
import { parseDeviceBrainId } from '@inkeep/openknowledge-core/names';
import { cleanup, screen } from '@testing-library/react';
import { afterEach, beforeEach, expect, onTestFinished, test, vi } from 'vitest';
import { page } from 'vitest/browser';
import { queryClient } from '@/lib/data/query-client';
import { SIGNED_IN_SESSION_KEY } from '@/lib/data/query-roots';
import { installSettingsApi } from '@/lib/data/settings-api.test-helper';
import { brainDocumentSocket } from './desktop-window/brain-document-socket.test-helper';
import {
  BRAIN_SERVER,
  serveBrainToThePage,
  signedOutThisComputer,
} from './desktop-window/brain-server-stand-in.test-helper';
import {
  type DesktopWindowOptions,
  openDesktopWindow,
} from './desktop-window/desktop-window.test-helper';
import { terminalPaneAnswers } from './desktop-window/terminal-pane-answers.test-helper';
import { OFFERED_WHATEVER_THE_PAGE_STATE } from './palette-settings';
import {
  EVERY_VOWEL,
  misplacedHits,
  paletteAndSearchDifferences,
} from './settings-search.test-helper';

const SEARCH_NAME = /^Search(\s|$)/;

const BRAIN_ID = '3f2504e0-4f89-41d3-9a0c-0305e82c3301';

function issued<T>(value: T | undefined): T {
  if (value === undefined) throw new Error('a fixture value was refused');
  return value;
}

const LOCAL_BRAIN = { host: 'device', brainId: issued(parseDeviceBrainId(BRAIN_ID)) } as const;

interface BackgroundHost {
  readonly status: BackgroundHostStatus;
  readonly offersStartAtLogin?: boolean;
}

beforeEach(async () => {
  await page.viewport(1280, 800);
});

afterEach(() => {
  cleanup();
  queryClient.clear();
});

async function openLocalBrainSettings() {
  const desktop = await openLocalBrain({ status: 'running' });
  await desktop.router.navigate({ href: `/this-device/${BRAIN_ID}/?settings=preferences` });
  await desktop.shownAt(`/this-device/${BRAIN_ID}/`);
  await screen.findByRole('heading', { name: 'Files and links' });
  return desktop;
}

async function openLocalBrain(
  host: BackgroundHost,
  desktopWindow: Pick<DesktopWindowOptions, 'members' | 'terminal'> = {},
) {
  const brain = { WebSocket: brainDocumentSocket('A note in this brain.') };
  serveBrainToThePage(brain);
  const fake = installSettingsApi({});
  onTestFinished(() => fake.uninstall());
  const desktop = await openDesktopWindow({
    windowKind: 'main',
    startTarget: { kind: 'brain', brain: LOCAL_BRAIN },
    answers: { open: async () => ({ kind: 'ready', origin: BRAIN_SERVER }) },
    ...desktopWindow,
    prepare(endpoint) {
      signedOutThisComputer(endpoint, brain);
      endpoint.setBackgroundHostStatus(host.status);
      if (host.offersStartAtLogin === false) endpoint.serve({ offersStartAtLogin: false });
      const localFetch = endpoint.inputs.fetch;
      vi.spyOn(endpoint.inputs, 'fetch').mockImplementation((url, init) =>
        new URL(url).origin === BRAIN_SERVER && new URL(url).pathname.endsWith('/settings')
          ? fetch(url, init)
          : localFetch(url, init),
      );
    },
  });
  await desktop.shownAt(`/this-device/${BRAIN_ID}/`);
  return desktop;
}

test('typing spell in the palette lists Check spelling while typing with its trail, and choosing one opens its page with it in view', async () => {
  const desktop = await openLocalBrain({ status: 'running' });
  const search = page.getByRole('banner').getByRole('button', { name: SEARCH_NAME });
  await expect.element(search).toBeEnabled();
  await search.click();
  const palette = page.getByRole('dialog', { name: 'Workspace Command Palette' });
  await expect.element(palette).toBeVisible();

  await palette.getByRole('combobox').fill('spell');

  const check = palette.getByRole('option', {
    name: /Check spelling while typing.*This Mac › Spelling/,
  });
  await expect.element(check).toBeVisible();

  await check.click();

  await desktop.shownAt('/~/account/spelling');
  await expect.element(palette).not.toBeInTheDocument();
  const row = await screen.findByRole('switch', { name: 'Check spelling while typing' });
  await expect
    .poll(() => {
      const box = row.getBoundingClientRect();
      return box.top >= 0 && box.bottom <= window.innerHeight;
    })
    .toBe(true);
});

const GIT_BASH_FOUND: OkWindowsTerminalShellsResult = {
  shells: [
    { shell: 'pwsh', status: 'not-found' },
    { shell: 'windows_powershell', status: 'found' },
    { shell: 'cmd', status: 'found' },
    { shell: 'git_bash', status: 'found' },
  ],
};

test.each(['shell', 'Git Bash'])(
  'on a Windows PC typing %s in the palette lists Terminal shell under This PC, and choosing it opens Agent connections with the control in view',
  async (query) => {
    const desktop = await openLocalBrain(
      { status: 'running' },
      {
        members: { platform: 'win32' },
        terminal: { ...terminalPaneAnswers(), windowsShells: async () => GIT_BASH_FOUND },
      },
    );
    const search = page.getByRole('banner').getByRole('button', { name: SEARCH_NAME });
    await expect.element(search).toBeEnabled();
    await search.click();
    const palette = page.getByRole('dialog', { name: 'Workspace Command Palette' });
    await expect.element(palette).toBeVisible();

    await palette.getByRole('combobox').fill(query);

    const terminalShell = palette.getByRole('option', {
      name: /Terminal shell.*This PC › Agent connections/,
    });
    await expect.element(terminalShell).toBeVisible();

    await terminalShell.click();

    await desktop.shownAt('/~/account/agent-connections');
    await expect.element(palette).not.toBeInTheDocument();
    const row = await screen.findByRole('combobox', { name: 'Terminal shell' });
    await expect
      .poll(() => {
        const box = row.getBoundingClientRect();
        return box.top >= 0 && box.bottom <= window.innerHeight;
      })
      .toBe(true);
  },
);

test("a local brain's search finds only brain settings, each on the page its search entry declares", async () => {
  await openLocalBrainSettings();

  const { pages, misplaced } = await misplacedHits(EVERY_VOWEL, ['project/folder-sync']);

  expect(misplaced).toEqual([]);
  expect(new Set([...pages].map((page) => page.split('/')[0]))).toEqual(new Set(['project']));
});

const HOSTS = [
  { name: 'whose background host is running', status: 'running' },
  { name: 'whose background host could not start', status: 'could-not-start' },
  {
    name: 'that cannot start at login',
    status: 'running',
    offersStartAtLogin: false,
  },
] as const satisfies readonly (BackgroundHost & { readonly name: string })[];

test.each(HOSTS)(
  'for a local brain on a Mac $name, the palette offers exactly the settings the brain and account Settings searches find',
  async (host) => {
    const desktop = await openLocalBrain(host);

    const differences = await paletteAndSearchDifferences({
      queries: EVERY_VOWEL,
      offeredWhateverThePageState: OFFERED_WHATEVER_THE_PAGE_STATE,
      loadingInThisFixture: ['project/folder-sync'],
      paletteReadFilter: { queryKey: SIGNED_IN_SESSION_KEY, exact: true },
      searches: [
        {
          layers: ['project'],
          open: async () => {
            await desktop.router.navigate({
              href: `/this-device/${BRAIN_ID}/?settings=preferences`,
            });
            await desktop.shownAt(`/this-device/${BRAIN_ID}/`);
            await screen.findByRole('heading', { name: 'Files and links' });
          },
        },
        {
          layers: ['account', 'device'],
          open: async () => {
            await desktop.router.navigate({ href: '/~/account' });
            await desktop.shownAt('/~/account');
            await screen.findByRole('heading', { level: 1, name: 'Appearance and editing' });
          },
        },
      ],
    });

    expect(differences, differences.join('\n')).toEqual([]);
  },
);
