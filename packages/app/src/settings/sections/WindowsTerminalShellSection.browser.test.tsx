import type {
  OkDesktopBridge,
  OkWindowsTerminalShellsResult,
} from '@inkeep/openknowledge-core/desktop-bridge';
import { createSettingsService, DEVICE_SETTINGS } from '@inkeep/openknowledge-core/settings';
import { publicApiErrorEnvelope } from '@inkeep/openknowledge-server/public-api-handler';
import { screen, within } from '@testing-library/react';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { cleanupCloudWeb } from '@/cloud-web/cloud-web-shell.test-helper';
import {
  answerDesktopAccount,
  openDesktopWindow,
} from '@/cloud-web/desktop-window/desktop-window.test-helper';
import { terminalPaneAnswers } from '@/cloud-web/desktop-window/terminal-pane-answers.test-helper';
import {
  pageNamed,
  resultsSettled,
  searchFor,
  shownPages,
} from '@/cloud-web/settings-search.test-helper';
import type { LocalEndpointStandIn } from '@/lib/data/clients/local-endpoint-stand-in.test-helper';
import { resetPageAccountForTests } from '@/lib/page-account';
import { memorySettingsStore } from '../../../../server/src/public-api/settings-store-contract.test-helper';

const AGENT_CONNECTIONS = '/~/account/agent-connections';

const EVERY_SHELL_FOUND: OkWindowsTerminalShellsResult = {
  shells: [
    { shell: 'pwsh', status: 'found' },
    { shell: 'windows_powershell', status: 'found' },
    { shell: 'cmd', status: 'found' },
    { shell: 'git_bash', status: 'found' },
  ],
};

const ONLY_BUILT_IN_SHELLS: OkWindowsTerminalShellsResult = {
  shells: [
    { shell: 'pwsh', status: 'not-found' },
    { shell: 'windows_powershell', status: 'found' },
    { shell: 'cmd', status: 'found' },
    { shell: 'git_bash', status: 'not-found' },
  ],
};

beforeEach(async () => {
  await page.viewport(1280, 800);
});

afterEach(() => {
  cleanupCloudWeb();
  resetPageAccountForTests();
});

function savedOnThisComputer(
  endpoint: LocalEndpointStandIn,
  stored: Readonly<Record<string, unknown>>,
  canChange: boolean,
  changes: unknown[],
): void {
  const device = createSettingsService({
    settings: DEVICE_SETTINGS,
    store: memorySettingsStore(stored),
  });
  endpoint.answerLocal('device.settings.get', () =>
    device.read(
      canChange ? undefined : () => ({ change: { allowed: false, reasons: ['future_policy'] } }),
    ),
  );
  endpoint.answerLocal('device.settings.update', async (request) => {
    const change: unknown = await request.json();
    changes.push(change);
    const result = await device.change(change);
    if (result.kind === 'stored' || result.kind === 'unchanged') return result.answer;
    const error = publicApiErrorEnvelope('BAD_REQUEST', 'Invalid device settings change');
    return new Response(error.body, { status: error.status, headers: error.headers });
  });
}

async function openAgentConnections({
  platform = 'win32',
  windowsShells = async () => EVERY_SHELL_FOUND,
  stored = {},
  canChange = true,
}: {
  readonly platform?: OkDesktopBridge['platform'];
  readonly windowsShells?: () => Promise<OkWindowsTerminalShellsResult>;
  readonly stored?: Readonly<Record<string, unknown>>;
  readonly canChange?: boolean;
} = {}) {
  const changes: unknown[] = [];
  const opened = await openDesktopWindow({
    windowKind: 'main',
    startAddress: AGENT_CONNECTIONS,
    members: { platform },
    terminal: { ...terminalPaneAnswers(), windowsShells },
    prepare(endpoint) {
      answerDesktopAccount(endpoint, () => false);
      savedOnThisComputer(endpoint, stored, canChange, changes);
    },
  });
  await opened.shownAt(AGENT_CONNECTIONS);
  await screen.findByRole('heading', { level: 1, name: 'Agent connections' });
  return { ...opened, changes };
}

function shellPicker(): Promise<HTMLElement> {
  return screen.findByRole('combobox', { name: 'Terminal shell' });
}

async function offeredShells(): Promise<string[]> {
  await userEvent.click(await shellPicker());
  const list = await screen.findByRole('listbox');
  const names = within(list)
    .getAllByRole('option')
    .map((option) => option.textContent ?? '');
  await userEvent.keyboard('{Escape}');
  return names;
}

test('on a Windows PC the terminal shell control offers Automatic and every shell found there, with Automatic chosen', async () => {
  await openAgentConnections();

  expect(await shellPicker()).toHaveTextContent('Automatic');
  expect(await offeredShells()).toEqual([
    'Automatic',
    'PowerShell 7',
    'Windows PowerShell',
    'Command Prompt',
    'Git Bash',
  ]);
});

test('a Windows PC without PowerShell 7 or Git Bash is offered only the shells it has', async () => {
  await openAgentConnections({ windowsShells: async () => ONLY_BUILT_IN_SHELLS });

  expect(await offeredShells()).toEqual(['Automatic', 'Windows PowerShell', 'Command Prompt']);
});

test('a saved shell that is no longer found stays shown as the current value, marked as not found, and Automatic can be picked', async () => {
  const opened = await openAgentConnections({
    windowsShells: async () => ONLY_BUILT_IN_SHELLS,
    stored: { 'terminal.windowsShell': 'git-bash' },
  });

  const picker = await shellPicker();
  expect(picker).toHaveTextContent('Git Bash (not found)');
  expect(screen.getByText('New terminal tabs use Automatic instead')).toBeVisible();
  expect(await offeredShells()).toEqual(['Automatic', 'Windows PowerShell', 'Command Prompt']);

  await userEvent.click(await shellPicker());
  await userEvent.click(await screen.findByRole('option', { name: 'Automatic' }));

  await expect
    .poll(() => opened.changes)
    .toEqual([{ set: { 'terminal.windowsShell': 'automatic' } }]);
  await expect
    .element(page.getByRole('combobox', { name: 'Terminal shell' }))
    .toHaveTextContent('Automatic');
});

test('a saved shell the PATH lookup could not check stays chosen as itself, with no not-found or fallback note', async () => {
  await openAgentConnections({
    windowsShells: async () => ({
      shells: [
        { shell: 'pwsh', status: 'found' },
        { shell: 'windows_powershell', status: 'found' },
        { shell: 'cmd', status: 'found' },
        { shell: 'git_bash', status: 'unknown' },
      ],
    }),
    stored: { 'terminal.windowsShell': 'git-bash' },
  });

  const picker = await shellPicker();
  expect(picker).toHaveTextContent('Git Bash');
  expect(picker).not.toHaveTextContent('not found');
  expect(await offeredShells()).toEqual([
    'Automatic',
    'PowerShell 7',
    'Windows PowerShell',
    'Command Prompt',
    'Git Bash',
  ]);
  expect(screen.queryByText('Git Bash (not found)')).toBeNull();
  expect(screen.queryByText('New terminal tabs use Automatic instead')).toBeNull();
});

test('picking a shell saves it for this computer, confirms it, and shows it selected when the page is opened again', async () => {
  const opened = await openAgentConnections();

  await userEvent.click(await shellPicker());
  await userEvent.click(await screen.findByRole('option', { name: 'Git Bash' }));

  await expect
    .poll(() => opened.changes)
    .toEqual([{ set: { 'terminal.windowsShell': 'git_bash' } }]);
  expect(await screen.findByText('Terminal shell set to Git Bash')).toBeVisible();

  await opened.router.navigate({ to: '/~/account/hotkeys' });
  await opened.shownAt('/~/account/hotkeys');
  await opened.router.navigate({ to: AGENT_CONNECTIONS });
  await opened.shownAt(AGENT_CONNECTIONS);
  expect(await shellPicker()).toHaveTextContent('Git Bash');
});

test('once focused, the shell control opens and picks a shell with the keyboard alone', async () => {
  const opened = await openAgentConnections();

  (await shellPicker()).focus();
  await userEvent.keyboard('{Enter}');
  const listbox = await screen.findByRole('listbox');
  await vi.waitFor(() => expect(listbox.contains(document.activeElement)).toBe(true));
  await userEvent.keyboard('{ArrowDown}{ArrowDown}{ArrowDown}{Enter}');

  await expect.poll(() => opened.changes).toEqual([{ set: { 'terminal.windowsShell': 'cmd' } }]);
  expect(await shellPicker()).toHaveTextContent('Command Prompt');
});

test('the page and its other sections show while the shell list is still being found, and a failed list keeps the saved shell in view', async () => {
  const listed = Promise.withResolvers<OkWindowsTerminalShellsResult>();
  await openAgentConnections({
    windowsShells: () => listed.promise,
    stored: { 'terminal.windowsShell': 'pwsh' },
  });

  expect(await screen.findByText('Finding the shells on this computer')).toBeVisible();
  expect(screen.getByText('PowerShell 7')).toBeVisible();
  expect(screen.getByRole('button', { name: 'Copy Cloud MCP address' })).toBeVisible();
  expect(screen.queryByRole('combobox', { name: 'Terminal shell' })).toBeNull();

  listed.reject(new Error('the shell list could not be found'));

  expect(await screen.findByText("Couldn't list the shells on this computer")).toBeVisible();
  expect(screen.getByText('PowerShell 7')).toBeVisible();
  expect(screen.queryByText('Finding the shells on this computer')).toBeNull();
});

test.each([
  { list: 'answered', windowsShells: async () => EVERY_SHELL_FOUND },
  {
    list: 'failed',
    windowsShells: (): Promise<OkWindowsTerminalShellsResult> =>
      Promise.reject(new Error('the shell list could not be found')),
  },
])(
  'a device whose settings cannot be changed shows the saved shell view-only when the shell list $list',
  async ({ windowsShells }) => {
    await openAgentConnections({
      windowsShells,
      stored: { 'terminal.windowsShell': 'cmd' },
      canChange: false,
    });

    const region = within(await screen.findByRole('region', { name: 'Terminal shell' }));
    expect(await region.findByText('Command Prompt')).toBeVisible();
    expect(region.queryByText('View only')).toBeNull();
    expect(region.queryByRole('combobox')).toBeNull();
  },
);

test('a hand-written program path in the settings file shows Automatic with the note that the saved value is not in use', async () => {
  await openAgentConnections({ stored: { 'terminal.windowsShell': 'C:\\Tools\\fish.exe' } });

  const picker = await shellPicker();
  expect(picker).toHaveTextContent('Automatic');
  expect(picker).toHaveAccessibleDescription(
    /The saved value can't be used, so the default is in effect\./,
  );
});

test.each(['Terminal shell', 'shell', 'PowerShell', 'Git Bash'])(
  'on a Windows PC Settings search for %s finds the terminal shell control',
  async (query) => {
    await openAgentConnections();
    await shellPicker();

    await searchFor(query);

    const pane = await resultsSettled();
    const connections = pageNamed(pane, 'This PC › Agent connections');
    expect(
      await within(connections).findByRole('combobox', { name: 'Terminal shell' }),
    ).toBeVisible();
  },
);

test('on a Mac the page has no terminal shell control and Settings search does not offer one', async () => {
  await openAgentConnections({ platform: 'darwin' });
  expect(await screen.findByRole('button', { name: 'Copy Cloud MCP address' })).toBeVisible();
  expect(screen.queryByRole('region', { name: 'Terminal shell' })).toBeNull();

  await searchFor('PowerShell');

  const pane = await resultsSettled();
  expect(shownPages(pane)).not.toContain('This Mac › Agent connections');
  expect(within(pane).queryByRole('combobox', { name: 'Terminal shell' })).toBeNull();
});

test('the terminal shell control sits with the other agent connection sections', async () => {
  await openAgentConnections({ windowsShells: async () => EVERY_SHELL_FOUND });
  await expect.element(page.getByRole('combobox', { name: 'Terminal shell' })).toBeVisible();
  await expect.element(page.getByRole('button', { name: 'Copy Cloud MCP address' })).toBeVisible();
  await page.screenshot({ path: 'test-results/windows-terminal-shell-settings.png' });
});
