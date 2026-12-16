import type { OkDesktopBridge } from '@inkeep/openknowledge-core/desktop-bridge';
import { parseCloudBrainId } from '@inkeep/openknowledge-core/names';
import { cleanup, waitFor } from '@testing-library/react';
import { expect, onTestFinished, test } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { CLAUDE_CODE_STARTUP_IN_UNTRUSTED_FOLDER } from '@/components/claude-code-startup-output.test-helper';
import {
  openPaneDocument,
  openPaneWindow,
  paneButton,
  runPaneCommand,
  shrinkTerminalPane,
} from '@/components/pane-window.test-helper';
import { queryClient } from '@/lib/data/query-client';
import { installSettingsApi, SETTINGS_API_ACCOUNT } from '@/lib/data/settings-api.test-helper';
import { installNotificationsApi } from '@/notifications/notifications-api.test-helper';
import { brainDocumentSocket } from './desktop-window/brain-document-socket.test-helper';
import {
  DESKTOP_CLOUD_SERVER,
  openDesktopWindow,
} from './desktop-window/desktop-window.test-helper';
import { liveTerminalPaneAnswers } from './desktop-window/terminal-pane-answers.test-helper';
import {
  expectTerminalTreeToContain,
  fullScreenTui,
  observeTerminalScreens,
  terminalTreeText,
} from './desktop-window/terminal-tui-screen.test-helper';

const SCREEN_READER = {
  accessibility: {
    isScreenReaderActive: (): boolean => true,
    onScreenReaderChanged: () => () => {},
  },
} satisfies Pick<OkDesktopBridge, 'accessibility'>;

async function runningTerminal() {
  await expect
    .poll(() => document.querySelector('[data-terminal-status="running"]'))
    .not.toBeNull();
}

async function typeIntoTerminal(text: string) {
  const input = document.querySelector<HTMLTextAreaElement>('.xterm-helper-textarea');
  if (input === null) throw new Error('The terminal has no input');
  input.focus();
  await userEvent.keyboard(text);
}

function brainSettings() {
  return page.getByTestId('brain-settings-dialog');
}

async function visitBrainSettingsAndTrash(firstSection = 'Files and links') {
  await page.getByRole('link', { name: 'Brain settings' }).click();
  await expect
    .element(brainSettings().getByRole('heading', { name: firstSection, level: 2 }))
    .toBeVisible();
  await brainSettings().getByRole('link', { name: 'Trash' }).click();
  await expect
    .element(brainSettings().getByRole('heading', { name: 'Trash', level: 2 }))
    .toBeVisible();
}

async function backToBrain() {
  await brainSettings().getByRole('button', { name: 'Close' }).click();
  await expect.element(brainSettings()).not.toBeInTheDocument();
  await expect.element(paneButton('Terminal')).toHaveAttribute('aria-pressed', 'true');
}

async function openLocalBrainTerminal(members = SCREEN_READER) {
  const shells = liveTerminalPaneAnswers();
  await openPaneWindow({ terminal: shells.terminal, members });
  await openPaneDocument();
  await paneButton('Terminal').click();
  await waitFor(() => expect(shells.requests.start).toEqual(['live-terminal-1']));
  await runningTerminal();
  return shells;
}

test('opening and closing the terminal keeps the new-tab composer and its draft', async () => {
  const shells = liveTerminalPaneAnswers({ clis: true });
  await openPaneWindow({ terminal: shells.terminal });
  await page.getByTestId('editor-new-tab-button').click();
  const ask = page.getByRole('textbox', { name: 'Ask an agent' });
  await ask.fill('Summarize the project notes');
  const composer = ask.element();

  await paneButton('Terminal').click();
  await waitFor(() => expect(shells.requests.start).toEqual(['live-terminal-1']));
  await runningTerminal();
  await expect.element(ask).toBeVisible();
  await expect.element(ask).toHaveTextContent('Summarize the project notes');
  expect(ask.element()).toBe(composer);

  await paneButton('Terminal').click();
  await expect.element(paneButton('Terminal')).toHaveAttribute('aria-pressed', 'false');
  await expect.element(ask).toBeVisible();
  await expect.element(ask).toHaveTextContent('Summarize the project notes');
  expect(ask.element()).toBe(composer);
});

test('a local brain terminal keeps running behind Brain settings and comes back with its output, taking input', async () => {
  const shells = await openLocalBrainTerminal();
  shells.print('live-terminal-1', 'printed before settings\r\n');
  await expectTerminalTreeToContain('printed before settings');

  await visitBrainSettingsAndTrash();
  expect(shells.requests.kill).toEqual([]);
  shells.print('live-terminal-1', 'printed behind settings\r\n');
  await backToBrain();

  await expectTerminalTreeToContain('printed behind settings');
  expect(terminalTreeText()).toContain('printed before settings');
  expect(shells.requests.kill).toEqual([]);
  expect(shells.requests.create).toHaveLength(1);
  expect(shells.requests.adopt).toEqual([]);
  await runningTerminal();
  await typeIntoTerminal('a');
  await expect.poll(() => shells.requests.input).toEqual([['live-terminal-1', 'a']]);
});

test('an agent CLI running behind Brain settings is not launched again on return', async () => {
  const shells = liveTerminalPaneAnswers({ clis: true });
  await openPaneWindow({ terminal: shells.terminal, members: SCREEN_READER });
  await openPaneDocument();
  await page.getByRole('treeitem', { name: 'note.md', exact: true }).click({ button: 'right' });
  await page.getByRole('menuitem', { name: 'Open with AI', exact: true }).click();
  await page.getByRole('menuitem', { name: 'Claude CLI', exact: true }).click();
  await waitFor(() => expect(shells.requests.start).toEqual(['live-terminal-1']));
  await runningTerminal();
  expect(shells.requests.create.map((call) => call.launchCli)).toEqual(['claude']);
  shells.print('live-terminal-1', 'Claude is working\r\n');

  await visitBrainSettingsAndTrash();
  await backToBrain();

  await expectTerminalTreeToContain('Claude is working');
  expect(shells.requests.create.map((call) => call.launchCli)).toEqual(['claude']);
  expect(shells.requests.kill).toEqual([]);
  expect(shells.requests.input).toEqual([]);
});

test('a program left in a background terminal tab behind Brain settings shows its screen as drawn when its tab is selected, and its next output in view', async () => {
  const { members, shownTerminalRows, expectShownTerminalRows } = observeTerminalScreens();
  const shells = await openLocalBrainTerminal(members);
  await expect
    .poll(() => shownTerminalRows('Terminal 1')?.length)
    .toBe(shells.size('live-terminal-1').rows);
  const program = fullScreenTui(shells.size('live-terminal-1'));
  shells.print('live-terminal-1', program.firstFrame.bytes);
  await expectShownTerminalRows('Terminal 1', program.firstFrame.screen);
  await runPaneCommand('New Terminal', 'new-terminal');
  await expect.poll(() => shells.requests.start).toEqual(['live-terminal-1', 'live-terminal-2']);
  await expect.poll(() => shownTerminalRows('Terminal 1')).toBeNull();

  await visitBrainSettingsAndTrash();
  await backToBrain();
  await page.getByRole('tab', { name: 'Terminal 1', exact: true }).click();

  await expectShownTerminalRows('Terminal 1', program.firstFrame.screen);
  const next = program.answer('written after Brain settings');
  shells.print('live-terminal-1', next.bytes);
  await expectShownTerminalRows('Terminal 1', next.screen);
  expect(shells.requests.create).toHaveLength(2);
  expect(shells.requests.kill).toEqual([]);
});

test('a program in a background terminal tab whose dock got shorter before Brain settings shows its screen at the new size when its tab is selected, and its next output in view', async () => {
  const { members, shownTerminalRows, expectShownTerminalRows } = observeTerminalScreens();
  const shells = await openLocalBrainTerminal(members);
  await expect
    .poll(() => shownTerminalRows('Terminal 1')?.length)
    .toBe(shells.size('live-terminal-1').rows);
  const drawnAt = shells.size('live-terminal-1');
  const program = fullScreenTui(drawnAt);
  shells.print('live-terminal-1', program.firstFrame.bytes);
  await expectShownTerminalRows('Terminal 1', program.firstFrame.screen);
  await runPaneCommand('New Terminal', 'new-terminal');
  await expect.poll(() => shells.requests.start).toEqual(['live-terminal-1', 'live-terminal-2']);
  await expect.poll(() => shownTerminalRows('Terminal 1')).toBeNull();

  await shrinkTerminalPane(1);
  await expect.poll(() => shells.size('live-terminal-2').rows).toBeLessThan(drawnAt.rows);
  await expect
    .poll(() => shownTerminalRows('Terminal 2')?.length)
    .toBe(shells.size('live-terminal-2').rows);
  expect(shells.size('live-terminal-1')).toEqual(drawnAt);
  await visitBrainSettingsAndTrash();
  await backToBrain();
  await page.getByRole('tab', { name: 'Terminal 1', exact: true }).click();

  const shorter = shells.size('live-terminal-2');
  await expect.poll(() => shells.size('live-terminal-1')).toEqual(shorter);
  const redrawn = program.redraw(shorter);
  shells.print('live-terminal-1', redrawn.bytes);
  await expectShownTerminalRows('Terminal 1', redrawn.screen);
  const next = program.answer('written after Brain settings');
  shells.print('live-terminal-1', next.bytes);
  await expectShownTerminalRows('Terminal 1', next.screen);
  expect(shells.requests.create).toHaveLength(2);
  expect(shells.requests.kill).toEqual([]);
});

test('a terminal brought back from Brain settings still ends when its tab is closed', async () => {
  const shells = await openLocalBrainTerminal();
  await visitBrainSettingsAndTrash();
  await backToBrain();
  expect(shells.requests.adopt).toEqual([]);
  await runningTerminal();

  await page.getByRole('button', { name: 'Close Terminal 1' }).click();

  await expect.poll(() => shells.requests.kill).toEqual(['live-terminal-1']);
});

test.each(['before Brain settings opens', 'behind Brain settings'] as const)(
  'a shell that ends %s shows as ended on return, with no shell started in its place',
  async (when) => {
    const shells = await openLocalBrainTerminal();
    const ended = page.getByRole('alert').filter({ hasText: 'The terminal session ended.' });
    if (when === 'before Brain settings opens') {
      shells.exitShell('live-terminal-1', 0);
      await expect.element(ended).toBeVisible();
    }

    await visitBrainSettingsAndTrash();
    if (when === 'behind Brain settings') shells.exitShell('live-terminal-1', 0);
    await backToBrain();

    await expect.element(ended).toBeVisible();
    expect(shells.requests.create).toHaveLength(1);
  },
);

test('a shell that exits with an error behind Brain settings shows its exit code on return', async () => {
  const shells = await openLocalBrainTerminal();

  await visitBrainSettingsAndTrash();
  shells.exitShell('live-terminal-1', 3);
  await backToBrain();

  await expect
    .element(
      page.getByRole('alert').filter({ hasText: 'The terminal session ended (exit code 3).' }),
    )
    .toBeVisible();
  expect(shells.requests.create).toHaveLength(1);
});

test('a terminal behind Brain settings acknowledges all the output it is sent', async () => {
  const shells = await openLocalBrainTerminal({
    accessibility: { ...SCREEN_READER.accessibility, isScreenReaderActive: () => false },
  });
  const drained = () =>
    shells.requests.drain
      .filter(([ptyId]) => ptyId === 'live-terminal-1')
      .reduce((sum, [, bytes]) => sum + bytes, 0);
  const before = 'printed before settings\r\n';
  shells.print('live-terminal-1', before);
  await expect.poll(drained).toBe(before.length);

  await visitBrainSettingsAndTrash();
  const behind = 'x'.repeat(64 * 1024);
  for (let chunk = 0; chunk < 4; chunk += 1) shells.print('live-terminal-1', behind);

  await expect.poll(drained).toBe(before.length + 4 * behind.length);
  expect(shells.requests.kill).toEqual([]);
});

test('an agent CLI whose request was not typed in yet gets it once after Brain settings', async () => {
  const shells = liveTerminalPaneAnswers({ clis: true });
  await openPaneWindow({
    terminal: shells.terminal,
    members: { ...SCREEN_READER, platform: 'win32' },
  });
  await openPaneDocument();
  await page.getByRole('treeitem', { name: 'note.md', exact: true }).click({ button: 'right' });
  await page.getByRole('menuitem', { name: 'Open with AI', exact: true }).click();
  await page.getByRole('menuitem', { name: 'Claude CLI', exact: true }).click();
  await waitFor(() => expect(shells.requests.start).toEqual(['live-terminal-1']));
  await runningTerminal();

  await visitBrainSettingsAndTrash();
  await backToBrain();
  expect(shells.requests.adopt).toEqual([]);
  shells.print('live-terminal-1', '\x1b[?2004h');

  await expect.poll(() => shells.requests.input, { timeout: 5000 }).toHaveLength(1);
  const [typed] = shells.requests.input;
  expect(typed?.[0]).toBe('live-terminal-1');
  expect(typed?.[1]).toContain('note.md');
  expect(shells.requests.create).toHaveLength(1);
});

test('an agent CLI request held while Claude Code asks to trust its folder is typed in once after Brain settings when the question was answered before the return', async () => {
  const shells = liveTerminalPaneAnswers({ clis: true });
  await openPaneWindow({
    terminal: shells.terminal,
    members: { ...SCREEN_READER, platform: 'win32' },
  });
  await openPaneDocument();
  await page.getByRole('treeitem', { name: 'note.md', exact: true }).click({ button: 'right' });
  await page.getByRole('menuitem', { name: 'Open with AI', exact: true }).click();
  await page.getByRole('menuitem', { name: 'Claude CLI', exact: true }).click();
  await waitFor(() => expect(shells.requests.start).toEqual(['live-terminal-1']));
  await runningTerminal();
  const { trustPrompt, afterTrustAnswered } = CLAUDE_CODE_STARTUP_IN_UNTRUSTED_FOLDER;
  for (const chunk of trustPrompt) shells.print('live-terminal-1', chunk);

  await visitBrainSettingsAndTrash();
  for (const chunk of afterTrustAnswered) shells.print('live-terminal-1', chunk);
  await backToBrain();
  expect(shells.requests.adopt).toEqual([]);

  const typedRequests = () => shells.requests.input.filter(([, data]) => data.includes('note.md'));
  await expect.poll(typedRequests, { timeout: 5000 }).toHaveLength(1);
  expect(typedRequests()[0]?.[0]).toBe('live-terminal-1');
  expect(shells.requests.create).toHaveLength(1);
});

const CLOUD_BRAIN = {
  brainId: '0195ca00-0000-7000-8000-0000000000c1',
  name: 'Plans',
  alias: 'plans',
};
const WORKSPACE = { workspaceId: 'wsp_acme', name: 'Acme', alias: 'acme' };

async function openCloudBrainTerminal() {
  await page.viewport(1600, 900);
  const brainId = parseCloudBrainId(CLOUD_BRAIN.brainId);
  if (brainId === undefined) throw new Error('The fixture Cloud brain ID must be valid');
  const socket = window.WebSocket;
  window.WebSocket = brainDocumentSocket('A note in the Cloud brain.');
  onTestFinished(() => {
    cleanup();
    window.WebSocket = socket;
    queryClient.clear();
  });
  installNotificationsApi();
  const browserFetch = window.fetch;
  window.fetch = (input, init) => {
    const address = new URL(input instanceof Request ? input.url : String(input), location.href);
    if (address.pathname === `/v1/brains/${CLOUD_BRAIN.brainId}/skills`)
      return Promise.resolve(Response.json({ skills: [], truncated: false }));
    if (address.pathname === `/v1/brains/${CLOUD_BRAIN.brainId}/server`)
      return Promise.resolve(
        Response.json({
          serverInstanceId: 'terminal-brain',
          runtimeVersion: '0.0.0-unknown',
          protocolVersion: 1,
          serves: {
            history: true,
            comments: true,
            search: true,
            uploads: true,
            trash: true,
            deleteUndo: true,
            linkGraph: true,
            agentThreads: false,
            skillMoves: false,
          },
          uploadLimits: null,
          trashRetentionDays: null,
          collaborationKeepAlive: null,
          editorOpenByteLimit: null,
        }),
      );
    return browserFetch(input, init);
  };
  onTestFinished(() => {
    window.fetch = browserFetch;
  });
  const settings = installSettingsApi({
    workspaces: [WORKSPACE],
    brains: [{ ...CLOUD_BRAIN, workspaceId: WORKSPACE.workspaceId, role: 'editor' }],
  });
  onTestFinished(settings.uninstall);
  const answerSettings = (request: Request) =>
    window.fetch(request.url, { method: request.method, headers: request.headers });
  const shells = liveTerminalPaneAnswers();
  const opened = await openDesktopWindow({
    windowKind: 'main',
    startTarget: {
      kind: 'brain',
      brain: { host: 'cloud', server: DESKTOP_CLOUD_SERVER, brainId },
    },
    beforeStart: () => {
      Object.defineProperty(window.okDesktop?.config, 'mcpLauncher', { value: 'cloud' });
    },
    terminal: shells.terminal,
    cloudFolder: { getFolderState: async () => null, onFolderState: () => () => {} },
    answers: { recentBrains: () => [] },
    members: {
      ...SCREEN_READER,
      menu: {
        dispatch: async (request) => {
          if (request.kind !== 'query') return undefined;
          return {
            spellCheckEnabled: true,
            showDevToolsMenu: false,
            canCheckForUpdates: false,
            canReconfigureMcpWiring: false,
            activeTarget: { kind: null },
            viewMenuState: {
              showHiddenFiles: false,
              canExpandAll: false,
              canCollapseAll: false,
              sidebarVisible: true,
            },
            localFs: false,
            terminalCapable: true,
          };
        },
      },
    },
    prepare: (endpoint) => {
      endpoint.answerLocal('account.get', () => ({
        kind: 'signed_in',
        cloudOrigin: DESKTOP_CLOUD_SERVER,
        accountId: SETTINGS_API_ACCOUNT.userId,
        email: null,
        saved: true,
      }));
      endpoint.answerLocal('brains.list', () => ({ items: [], nextCursor: null }));
      endpoint.answerLocal('cloudRelease.get', () => ({ kind: 'current' }));
      for (const operation of [
        'me.get',
        'me.settings.get',
        'me.settings.themes.list',
        'workspaces.list',
        'workspaces.brains.list',
        'workspaces.brains.get',
        'brains.get',
        'me.sharedDocuments.list',
        'me.invitations.list',
        'me.joinableWorkspaces.list',
        'me.notifications.list',
      ] as const)
        endpoint.answerCloud(operation, answerSettings);
    },
  });
  await opened.shownAt(`/${WORKSPACE.alias}/${CLOUD_BRAIN.alias}/`);
  const terminalButton = paneButton('Terminal');
  await expect.element(terminalButton).toBeVisible();
  if (terminalButton.element().getAttribute('aria-pressed') !== 'true')
    await terminalButton.click();
  await waitFor(() => expect(shells.requests.start).toEqual(['live-terminal-1']));
  await runningTerminal();
  return shells;
}

test('a Cloud brain terminal keeps running behind Brain settings and comes back with its output, taking input', async () => {
  const shells = await openCloudBrainTerminal();
  shells.print('live-terminal-1', 'printed before settings\r\n');
  await expectTerminalTreeToContain('printed before settings');

  await visitBrainSettingsAndTrash('General');
  expect(shells.requests.kill).toEqual([]);
  shells.print('live-terminal-1', 'printed behind settings\r\n');
  await backToBrain();

  await expectTerminalTreeToContain('printed behind settings');
  expect(terminalTreeText()).toContain('printed before settings');
  expect(shells.requests.kill).toEqual([]);
  expect(shells.requests.create).toHaveLength(1);
  await runningTerminal();
  await typeIntoTerminal('a');
  await expect.poll(() => shells.requests.input).toEqual([['live-terminal-1', 'a']]);
});
