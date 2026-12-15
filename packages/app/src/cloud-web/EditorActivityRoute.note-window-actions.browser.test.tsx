import type { ThreadInfo } from '@inkeep/openknowledge-core/acp/thread-protocol';
import type {
  OkDesktopBridge,
  OkNoteWindowMainAction,
} from '@inkeep/openknowledge-core/desktop-bridge';
import { parseCloudBrainId } from '@inkeep/openknowledge-core/names';
import { cleanup } from '@testing-library/react';
import { beforeAll, expect, onTestFinished, test } from 'vitest';
import { page } from 'vitest/browser';
import { openBrainWindow } from '@/components/brain-window.test-helper';
import { composeTerminalSelectionPaste } from '@/components/handoff/compose-terminal-selection';
import { openPaneDocument, openPaneWindow, paneButton } from '@/components/pane-window.test-helper';
import { registerAgent, reloadRegisteredAgentsFromStorage } from '@/lib/acp/registered-agents';
import { queryClient } from '@/lib/data/query-client';
import { installSettingsApi, SETTINGS_API_ACCOUNT } from '@/lib/data/settings-api.test-helper';
import { installNotificationsApi } from '@/notifications/notifications-api.test-helper';
import { brainDocumentSocket } from './desktop-window/brain-document-socket.test-helper';
import { brainThreadServer } from './desktop-window/brain-thread-server.test-helper';
import {
  DESKTOP_CLOUD_SERVER,
  openDesktopWindow,
} from './desktop-window/desktop-window.test-helper';
import { liveTerminalPaneAnswers } from './desktop-window/terminal-pane-answers.test-helper';
import { expectTerminalTreeToContain } from './desktop-window/terminal-tui-screen.test-helper';

beforeAll(async () => {
  await import('@/components/TerminalPanel');
});

const SCREEN_READER: Pick<OkDesktopBridge, 'accessibility'> = {
  accessibility: { isScreenReaderActive: () => true, onScreenReaderChanged: () => () => {} },
};

const CLAUDE_PICK: OkNoteWindowMainAction = {
  kind: 'terminal-launch',
  prompt: 'Summarize this brain for the weekly review',
  cli: 'claude',
  stage: false,
};

type Shells = ReturnType<typeof liveTerminalPaneAnswers>;

function mainWindowNoteWindowBridge() {
  const listeners = new Set<(action: OkNoteWindowMainAction) => void>();
  const noteWindow: OkDesktopBridge['noteWindow'] = {
    open: async () => ({ ok: true, outcome: 'created' }),
    dispatchToMain: async () => ({ ok: true }),
    onMainAction: (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
  return {
    noteWindow,
    sendFromNoteWindow(action: OkNoteWindowMainAction) {
      for (const listener of listeners) listener(action);
    },
  };
}

function claudeStarts(shells: Shells) {
  return shells.requests.create.filter((call) => call.launchCli === 'claude');
}

function launchTextOf(start: Shells['requests']['create'][number]): string | undefined {
  const launch = start.launchCommand;
  return typeof launch === 'object' ? launch.args.at(-1) : undefined;
}

async function runningTerminal() {
  await expect
    .poll(() => document.querySelector('[data-terminal-status="running"]'))
    .not.toBeNull();
}

function brainSettings() {
  return page.getByTestId('brain-settings-dialog');
}

async function openBrainSettings(firstSection: string) {
  await page.getByRole('link', { name: 'Brain settings' }).click();
  await expect
    .element(brainSettings().getByRole('heading', { name: firstSection, level: 2 }))
    .toBeVisible();
}

async function backToBrain() {
  await brainSettings().getByRole('button', { name: 'Close' }).click();
  await expect.element(brainSettings()).not.toBeInTheDocument();
  await expect.element(page.getByRole('group', { name: 'Panels', exact: true })).toBeVisible();
}

async function expectOneClaudeStartWithThePick(shells: Shells) {
  await expect.poll(() => claudeStarts(shells).length).toBe(1);
  const [start] = claudeStarts(shells);
  if (start === undefined) throw new Error('The Claude pick started nothing');
  expect(launchTextOf(start)).toContain(CLAUDE_PICK.prompt);
}

async function expectNotStartedAgainOnALaterReturn(shells: Shells, firstSection: string) {
  await runningTerminal();
  shells.print('live-terminal-1', 'Claude is working\r\n');
  await expectTerminalTreeToContain('Claude is working');

  await openBrainSettings(firstSection);
  await backToBrain();

  await expectTerminalTreeToContain('Claude is working');
  expect(shells.requests.create.map((call) => call.launchCli)).toEqual(['claude']);
  expect(shells.requests.kill).toEqual([]);
}

async function openLocalBrain() {
  const shells = liveTerminalPaneAnswers({ clis: true });
  const bridge = mainWindowNoteWindowBridge();
  await openPaneWindow({
    terminal: shells.terminal,
    members: { ...SCREEN_READER, noteWindow: bridge.noteWindow },
  });
  await openPaneDocument();
  expect(shells.requests.create).toEqual([]);
  return { shells, bridge };
}

test('a terminal CLI picked in a note window while the main window shows the editor starts once there', async () => {
  const { shells, bridge } = await openLocalBrain();

  bridge.sendFromNoteWindow(CLAUDE_PICK);

  await expectOneClaudeStartWithThePick(shells);
});

test('a terminal CLI picked in a note window while the main window of a local brain shows Brain settings has started once by the time the person is back', async () => {
  const { shells, bridge } = await openLocalBrain();
  await openBrainSettings('Files and links');

  bridge.sendFromNoteWindow(CLAUDE_PICK);
  await backToBrain();

  await expectOneClaudeStartWithThePick(shells);
  await expectNotStartedAgainOnALaterReturn(shells, 'Files and links');
});

const OTHER_BRAIN_ID = '5f3b2a1c-0d9e-4c8b-a7f6-1e2d3c4b5a69';

const OTHER_BRAIN_PICK: OkNoteWindowMainAction = {
  kind: 'terminal-launch',
  prompt: 'List the open questions in this brain',
  cli: 'claude',
  stage: false,
};

test('a terminal CLI picked in a note window while the main window shows Brain settings starts in that brain and is not started again in the brain the window switches to', async () => {
  const shells = liveTerminalPaneAnswers({ clis: true });
  const bridge = mainWindowNoteWindowBridge();
  const opened = await openPaneWindow({
    terminal: shells.terminal,
    members: { ...SCREEN_READER, noteWindow: bridge.noteWindow },
  });
  await openPaneDocument();
  await openBrainSettings('Files and links');

  bridge.sendFromNoteWindow(CLAUDE_PICK);
  await expect.poll(() => shells.requests.start, { timeout: 10_000 }).toEqual(['live-terminal-1']);
  await runningTerminal();
  await expectOneClaudeStartWithThePick(shells);
  await opened.router.navigate({
    to: '/this-device/$brainId/',
    params: { brainId: OTHER_BRAIN_ID },
    search: { settings: 'preferences' },
  });
  await opened.shownAt(`/this-device/${OTHER_BRAIN_ID}/`);
  await expect
    .element(brainSettings().getByRole('heading', { name: 'Files and links', level: 2 }))
    .toBeVisible();
  await backToBrain();
  await expect.element(page.getByRole('treeitem', { name: 'note.md', exact: true })).toBeVisible();

  bridge.sendFromNoteWindow(OTHER_BRAIN_PICK);

  await expect
    .poll(() =>
      claudeStarts(shells).some((start) => launchTextOf(start)?.includes(OTHER_BRAIN_PICK.prompt)),
    )
    .toBe(true);
  expect(claudeStarts(shells).map(launchTextOf)).toEqual([
    expect.stringContaining(CLAUDE_PICK.prompt),
    expect.stringContaining(OTHER_BRAIN_PICK.prompt),
  ]);
});

test('a selection a note window sends to a new agent CLI tab while the main window shows Brain settings reaches a CLI started once by the time the person is back', async () => {
  const { shells, bridge } = await openLocalBrain();
  await openBrainSettings('Files and links');
  const passage = 'The launch moved to the second week of March.';

  bridge.sendFromNoteWindow({
    kind: 'active-input',
    text: `${composeTerminalSelectionPaste('note', passage)}\n\n`,
    newTab: true,
    submit: false,
  });
  await backToBrain();

  await expect.poll(() => claudeStarts(shells).length).toBe(1);
  await runningTerminal();
  shells.print('live-terminal-1', '\x1b[?2004h');
  const sentToClaude = () =>
    shells.requests.input.filter(
      ([ptyId, data]) => ptyId === 'live-terminal-1' && data.includes(passage),
    );
  await expect.poll(() => sentToClaude().length, { timeout: 5000 }).toBe(1);
  await openBrainSettings('Files and links');
  await backToBrain();
  await runningTerminal();
  expect(sentToClaude()).toHaveLength(1);
  expect(shells.requests.create.map((call) => call.launchCli)).toEqual(['claude']);
});

const CLAUDE_AGENT = { source: 'registry', id: 'claude-acp', name: 'Claude Agent' } as const;

function chatStarted(threadId: string): ThreadInfo {
  return {
    threadId,
    agent: CLAUDE_AGENT,
    title: CLAUDE_AGENT.name,
    status: 'spawning',
    createdAt: 4,
    lastActivityAt: 4,
    lastSeq: -1,
    archived: false,
  };
}

test('a chat started from a note window while the main window shows Brain settings has started once by the time the person is back', async () => {
  registerAgent(CLAUDE_AGENT);
  onTestFinished(() => {
    localStorage.clear();
    reloadRegisteredAgentsFromStorage();
  });
  let created = 0;
  const server = brainThreadServer({
    threads: [],
    maxThreads: 8,
    createThread: () => {
      created += 1;
      return chatStarted(`note-window-chat-${created}`);
    },
  });
  const bridge = mainWindowNoteWindowBridge();
  await openBrainWindow({
    viewport: { width: 1600, height: 900 },
    documents: ['note'],
    threadServer: server,
    members: { ...SCREEN_READER, noteWindow: bridge.noteWindow },
  });
  await openPaneDocument();
  await openBrainSettings('Files and links');

  bridge.sendFromNoteWindow({
    kind: 'agent-thread',
    agentSource: 'registry',
    agentId: CLAUDE_AGENT.id,
    prompt: 'Which pages mention the launch date?',
    docName: 'note',
    titleHint: null,
  });
  await backToBrain();

  const chatsStarted = () =>
    server
      .received()
      .filter(
        (frame) => frame.op === 'create' && frame.prompt === 'Which pages mention the launch date?',
      );
  await expect.poll(() => chatsStarted().length).toBe(1);
  await expect
    .element(
      page
        .getByRole('region', { name: 'Agent panel', exact: true })
        .getByRole('tab', { name: /^Claude Agent\b/ }),
    )
    .toHaveAttribute('aria-selected', 'true');
  await openBrainSettings('Files and links');
  await backToBrain();
  await expect
    .element(page.getByRole('region', { name: 'Agent panel', exact: true }))
    .toBeVisible();
  expect(chatsStarted()).toHaveLength(1);
});

test("a note window's request to show a page's comments while the main window shows Brain settings shows them in the main window", async () => {
  const { bridge } = await openLocalBrain();
  await openBrainSettings('Files and links');

  bridge.sendFromNoteWindow({ kind: 'reveal-comments', docName: 'note', scope: 'doc' });

  await expect.element(brainSettings()).not.toBeInTheDocument();

  await expect
    .element(
      page
        .getByRole('tablist', { name: 'Document panels' })
        .getByRole('tab', { name: 'Comments', exact: true }),
    )
    .toHaveAttribute('aria-selected', 'true');
});

const CLOUD_BRAIN = {
  brainId: '0195ca00-0000-7000-8000-0000000000c1',
  name: 'Plans',
  alias: 'plans',
};
const WORKSPACE = { workspaceId: 'wsp_acme', name: 'Acme', alias: 'acme' };

async function openCloudBrainWithoutFolderSync() {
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
  const shells = liveTerminalPaneAnswers({ clis: true });
  const bridge = mainWindowNoteWindowBridge();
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
      noteWindow: bridge.noteWindow,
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
  await expect.element(paneButton('Terminal')).toBeVisible();
  expect(shells.requests.create).toEqual([]);
  return { shells, bridge };
}

test('a terminal CLI picked in a note window while the main window of a Cloud brain without folder sync shows Brain settings has started once by the time the person is back', async () => {
  const { shells, bridge } = await openCloudBrainWithoutFolderSync();
  await openBrainSettings('General');

  bridge.sendFromNoteWindow(CLAUDE_PICK);
  await backToBrain();

  await expectOneClaudeStartWithThePick(shells);
  await expectNotStartedAgainOnALaterReturn(shells, 'General');
});
