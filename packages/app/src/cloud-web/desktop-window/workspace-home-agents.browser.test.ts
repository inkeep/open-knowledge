import type { ThreadInfo } from '@inkeep/openknowledge-core/acp/thread-protocol';
import { placeKey } from '@inkeep/openknowledge-core/names';
import {
  type PublicApiOutputs,
  workspaceCapabilities,
  workspaceCapabilityInputs,
} from '@inkeep/openknowledge-core/public-api';
import type { AcpCatalogSuccess } from '@inkeep/openknowledge-core/schemas/api';
import { act, configure, getConfig } from '@testing-library/react';
import { afterEach, expect, onTestFinished, test } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { setDetectedRegisteredAgentSuggestions } from '@/lib/acp/registered-agents';
import { getAgentThreadClient } from '@/lib/acp/thread-client';
import { appliedWindowView } from '@/lib/applied-window-report';
import { cloudBrainAnswer } from '@/lib/data/clients/cloud-answers.test-helper';
import type { OkDesktopBridge } from '@/lib/desktop-bridge-types';
import { TEAMS_PRO_PLAN } from '@/lib/plan-offers.test-helper';
import { documentContent } from '@/test-utils/document-versions-fetch.test-helper';
import { BRAIN_SERVER, serveBrainToThePage } from './brain-server-stand-in.test-helper';
import {
  type BrainThreadServerOptions,
  brainThreadServer,
} from './brain-thread-server.test-helper';
import {
  answerDesktopAccount,
  type DesktopWindowOptions,
  type OpenedDesktopWindow,
  openDesktopWindow,
} from './desktop-window.test-helper';
import {
  liveTerminalPaneAnswers,
  trackedTerminalPaneAnswers,
} from './terminal-pane-answers.test-helper';

afterEach(() => {
  localStorage.clear();
  sessionStorage.clear();
});

const WORKSPACE = {
  id: 'ws_acme',
  alias: 'acme',
  name: 'Acme',
  kind: 'team',
  role: 'member',
  description: '',
  createdAt: '2026-11-01T00:00:00.000Z',
  updatedAt: '2026-11-01T00:00:00.000Z',
  plan: TEAMS_PRO_PLAN,
  trial: null,
  basePlanId: null,
  billing: null,
  access: { state: 'full', readOnlyAt: null },
  capabilities: {
    ...workspaceCapabilities(
      workspaceCapabilityInputs({
        workspaceKind: 'team',
        permissions: { membership: 'applied', granted: new Set(['can_create_brains']) },
      }),
    ).capabilities,
    leave: { allowed: true, reasons: [] },
  },
} satisfies PublicApiOutputs['workspaces']['list']['items'][number];

const HANDBOOK = {
  ...cloudBrainAnswer({
    brainId: '0195ca00-0000-7000-8000-000000000001',
    workspaceId: WORKSPACE.id,
    alias: 'handbook',
  }),
  name: 'Handbook',
};

const CODEX = { source: 'registry', id: 'codex-acp', name: 'Codex', supported: true } as const;
const CATALOG = {
  agents: [{ ...CODEX, version: '1.0.0', featured: true }],
  stale: false,
  registryUnreachable: false,
  maxThreads: 1,
} satisfies AcpCatalogSuccess;

async function openAcmeHome({
  terminal,
  chats = [],
  createThread,
  answerMore,
}: {
  readonly terminal?: OkDesktopBridge['terminal'];
  readonly chats?: readonly ThreadInfo[];
  readonly createThread?: BrainThreadServerOptions['createThread'];
  readonly answerMore?: DesktopWindowOptions['prepare'];
} = {}) {
  const { innerWidth, innerHeight } = window;
  onTestFinished(() => page.viewport(innerWidth, innerHeight));
  await page.viewport(1280, 800);

  const threads = brainThreadServer({
    threads: chats,
    maxThreads: CATALOG.maxThreads,
    ...(createThread === undefined ? {} : { createThread }),
  });
  serveBrainToThePage({
    ThreadWebSocket: threads.WebSocket,
    answer: (url) =>
      url.pathname === '/v1/local/agents/catalog' ? Response.json(CATALOG) : undefined,
  });
  setDetectedRegisteredAgentSuggestions([CODEX]);
  onTestFinished(() => setDetectedRegisteredAgentSuggestions([]));

  const desktop = await openDesktopWindow({
    windowKind: 'main',
    startAddress: '/acme',
    ...(terminal === undefined ? {} : { terminal }),
    members: {
      platform: 'linux',
      agents: {
        endpoint: async () => {
          const view = appliedWindowView();
          return {
            brainId: null,
            ...(view?.kind === 'home' ? { homePlace: placeKey(view.place) } : {}),
            endpoint: {
              apiBase: BRAIN_SERVER,
              threadUrl: `${BRAIN_SERVER.replace('http:', 'ws:')}/collab/thread`,
              token: 'fixture',
            },
          };
        },
        catalog: async () => CATALOG,
      },
    },
    prepare(endpoint) {
      answerDesktopAccount(endpoint, () => true);
      endpoint.answerCloud('workspaces.list', () => ({ items: [WORKSPACE], nextCursor: null }));
      endpoint.answerCloud('workspaces.get', () => WORKSPACE);
      endpoint.answerCloud('brains.list', () => ({ items: [HANDBOOK], nextCursor: null }));
      endpoint.answerCloud('brains.documents.content.lookup', () =>
        Response.json(documentContent('README.md', '# Handbook')),
      );
      endpoint.answerCloud('me.invitations.list', () => ({ items: [], nextCursor: null }));
      endpoint.answerCloud('me.joinableWorkspaces.list', () => ({ items: [], nextCursor: null }));
      answerMore?.(endpoint);
    },
  });

  const home = page.getByRole('main');
  await expect.element(home.getByRole('button', { name: 'Choose a brain' })).toBeVisible();
  await expect.element(home.getByRole('button', { name: 'Ask Codex', exact: true })).toBeVisible();
  const homeChats = getAgentThreadClient();
  onTestFinished(() => homeChats.setUrl(null));
  return { desktop, threads };
}

function startedCodexChat(threadId: string): ThreadInfo {
  return {
    threadId,
    agent: { source: CODEX.source, id: CODEX.id, name: CODEX.name },
    title: CODEX.name,
    status: 'spawning',
    createdAt: 1,
    lastActivityAt: 1,
    lastSeq: -1,
    archived: false,
  };
}

const HOMES = [
  { name: 'workspace Home', path: '/acme' },
  { name: "This Mac's Home", path: '/this-device/' },
] as const;

test.for(HOMES)(
  '$name starts one chat when its empty Agents pane opens, and its header Agents button hides and shows the pane',
  async ({ path }) => {
    const { desktop, threads } = await openAcmeHome({
      createThread: () => startedCodexChat('home-chat'),
      answerMore: answerPagesBeyondHome,
    });
    if (path !== '/acme') await goTo(desktop, path);
    const pane = page.getByLabelText('Agent panel', { exact: true });
    await expect.element(pane).not.toBeVisible();
    const creates = () => threads.received().filter(({ op }) => op === 'create');

    await act(async () => desktop.sendMenuAction('toggle-agent-panel'));

    await expect.element(pane).toBeVisible();
    await expect.element(pane.getByRole('tab')).toHaveLength(1);
    expect(creates(), 'chats started by opening the pane').toHaveLength(1);
    expect(creates()[0]).toMatchObject({ agent: { source: CODEX.source, id: CODEX.id } });

    const header = page.getByRole('banner', { name: 'Application' });
    await expect.element(header).toBeVisible();
    const agentsButton = header.getByRole('button', { name: 'Agents', exact: true });
    await expect
      .poll(() => agentsButton.elements(), { message: 'Agents button in the Application header' })
      .toHaveLength(1);
    await expect.element(agentsButton).toHaveAttribute('aria-pressed', 'true');
    await agentsButton.click();

    await expect.element(pane).not.toBeVisible();
    await expect.element(agentsButton).toHaveAttribute('aria-pressed', 'false');

    await agentsButton.click();

    await expect.element(pane).toBeVisible();
    await expect.element(pane.getByRole('tab')).toHaveLength(1);
    expect(creates(), 'chats started once the pane is shown again').toHaveLength(1);
  },
);

test.for(HOMES)(
  "$name's header shows a Terminal button beside Agents that opens and closes Home's terminal",
  async ({ path }) => {
    const { terminal, requests } = trackedTerminalPaneAnswers();
    const { desktop } = await openAcmeHome({ terminal, answerMore: answerPagesBeyondHome });
    if (path !== '/acme') await goTo(desktop, path);

    const header = page.getByRole('banner', { name: 'Application' });
    const panels = header.getByRole('group', { name: 'Panels' });
    await expect
      .poll(() =>
        panels
          .getByRole('button')
          .elements()
          .map((button) => button.ariaLabel),
      )
      .toEqual(['Terminal', 'Agents']);
    const terminalButton = panels.getByRole('button', { name: 'Terminal', exact: true });
    await expect.element(terminalButton).toHaveAttribute('aria-pressed', 'false');

    await terminalButton.click();

    const input = page.getByRole('textbox', { name: 'Terminal input' });
    await expect.element(input).toBeVisible();
    const shownInput = input.element();
    await expect.element(terminalButton).toHaveAttribute('aria-pressed', 'true');
    expect(requests.create).toHaveLength(1);

    await terminalButton.click();

    await expect.element(shownInput).not.toBeVisible();
    await expect.element(terminalButton).toHaveAttribute('aria-pressed', 'false');
    await expect
      .element(page.getByRole('main').getByRole('button', { name: 'Ask Codex', exact: true }))
      .toBeVisible();
  },
);

const CODEX_AWAITING_SIGN_IN = {
  threadId: 'codex-sign-in',
  agent: { source: CODEX.source, id: CODEX.id, name: CODEX.name },
  title: 'Weekly notes',
  status: 'auth_required',
  createdAt: 1,
  lastActivityAt: 1,
  lastSeq: 0,
  archived: false,
} satisfies ThreadInfo;

test("Open terminal to sign in in a workspace Home chat opens Home's terminal running that agent's CLI", async () => {
  const { terminal, requests } = trackedTerminalPaneAnswers({ clis: true });
  const { desktop } = await openAcmeHome({
    terminal: { ...terminal, cliInstalledMap: async () => ({ codex: true }) },
    chats: [CODEX_AWAITING_SIGN_IN],
  });
  await act(async () => desktop.sendMenuAction('toggle-agent-panel'));
  await expect.element(page.getByRole('tab', { name: /^Weekly notes\b/ })).toBeVisible();
  const signIn = page.getByRole('button', { name: 'Open terminal to sign in' });
  await expect.element(signIn).toBeVisible();
  expect(requests.create).toEqual([]);

  await signIn.click();

  await expect.element(page.getByRole('textbox', { name: 'Terminal input' })).toBeVisible();
  await expect.poll(() => requests.create.map((request) => request.launchCli)).toEqual(['codex']);
  await expect
    .element(page.getByRole('main').getByRole('button', { name: 'Choose a brain' }))
    .toBeVisible();
});

test("a prompt sent from workspace Home's Ask box to a terminal CLI with no brain chosen runs in Home's terminal", async () => {
  const { terminal, requests } = trackedTerminalPaneAnswers({ clis: true });
  await openAcmeHome({ terminal: { ...terminal, cliInstalledMap: async () => ({ codex: true }) } });
  const home = page.getByRole('main');
  const agentMenu = page.getByRole('menu', { name: 'Choose agent' });
  const codexCli = agentMenu.getByRole('menuitem', { name: 'Codex CLI', exact: true });

  await home.getByRole('button', { name: 'Choose a brain' }).click();
  await page.getByRole('menuitemradio', { name: HANDBOOK.name }).click();
  await home.getByRole('button', { name: 'Choose agent' }).click();
  await expect
    .element(agentMenu.getByRole('menuitem', { name: 'Codex', exact: true }))
    .toBeVisible();
  expect(codexCli.query()).toBeNull();
  await userEvent.keyboard('{Escape}');

  await home.getByRole('button', { name: `Brain: ${HANDBOOK.name}` }).click();
  await page.getByRole('menuitemradio', { name: 'None' }).click();
  await home.getByRole('button', { name: 'Choose agent' }).click();
  await codexCli.click();
  const askBox = home.getByRole('textbox', { name: 'Ask an agent' });
  await askBox.fill('Draft the onboarding checklist');
  await home.getByRole('button', { name: 'Ask Codex CLI', exact: true }).click();

  await expect.element(page.getByRole('textbox', { name: 'Terminal input' })).toBeVisible();
  await expect.poll(() => requests.create.map((request) => request.launchCli)).toEqual(['codex']);
  const launch = requests.create[0]?.launchCommand;
  expect(typeof launch === 'object' ? launch.args.at(-1) : undefined).toContain(
    'Draft the onboarding checklist',
  );
  await expect.element(askBox).toHaveTextContent('');
});

const GLOBEX = { ...WORKSPACE, id: 'ws_globex', alias: 'globex', name: 'Globex' };

function answerPagesBeyondHome(
  endpoint: Parameters<NonNullable<DesktopWindowOptions['prepare']>>[0],
) {
  endpoint.answerCloud('workspaces.list', () => ({ items: [WORKSPACE, GLOBEX], nextCursor: null }));
  endpoint.answerCloud('workspaces.get', (request) =>
    decodeURIComponent(new URL(request.url).pathname).includes(GLOBEX.alias) ? GLOBEX : WORKSPACE,
  );
  endpoint.answerCloud('workspaces.brains.get', () => Response.json(HANDBOOK));
  for (const operation of ['me.brains.markOpened', 'brains.server.get'] as const)
    endpoint.answerCloud(operation, () => endpoint.stateAnswer('cloud_unreachable'));
  endpoint.answerLocal('cloudRelease.get', () => endpoint.stateAnswer('cloud_unreachable'));
}

async function goTo(desktop: OpenedDesktopWindow, pathname: string): Promise<void> {
  await act(async () => {
    await desktop.router.navigate({ href: pathname });
  });
  await desktop.shownAt(pathname);
}

async function openHomeShell(
  desktop: OpenedDesktopWindow,
  shells: ReturnType<typeof liveTerminalPaneAnswers>,
): Promise<Element> {
  await act(async () => desktop.sendMenuAction('toggle-terminal'));
  await expect.element(page.getByRole('tab', { name: 'Terminal 1', exact: true })).toBeVisible();
  await expect.element(page.getByRole('textbox', { name: 'Terminal input' })).toBeInTheDocument();
  await expect.poll(() => shells.requests.start).toEqual(['live-terminal-1']);
  act(() => shells.print('live-terminal-1', 'home-shell $ '));
  await expect
    .poll(() => document.querySelector('[data-terminal-status="running"]'))
    .not.toBeNull();
  const running = document.querySelector('[data-terminal-status="running"]');
  if (running === null) throw new Error("Home's terminal is not running");
  return running;
}

async function leaveHomeDock(shownTerminal: Element): Promise<void> {
  await expect.poll(() => shownTerminal.isConnected).toBe(false);
  await act(async () => {});
}

test.for([
  { from: '/acme', to: '/this-device/' },
  { from: '/this-device/', to: '/acme' },
  { from: '/acme', to: '/globex' },
  { from: '/acme', to: '/~/account' },
  { from: '/acme', to: '/acme/~/settings/general' },
])(
  'a terminal opened on the Home at $from keeps running while the window goes to $to, and that Home resumes it on return',
  async ({ from, to }) => {
    const shells = liveTerminalPaneAnswers({ clis: true });
    const { desktop } = await openAcmeHome({
      terminal: shells.terminal,
      answerMore: answerPagesBeyondHome,
    });
    if (from !== '/acme') await goTo(desktop, from);
    const shownTerminal = await openHomeShell(desktop, shells);

    await goTo(desktop, to);
    await leaveHomeDock(shownTerminal);

    expect(shells.requests.kill, `no shell is ended by going from ${from} to ${to}`).toEqual([]);

    const adoptedBeforeReturn = shells.requests.adopt.length;
    await goTo(desktop, from);

    await expect
      .poll(() => shells.requests.adopt.slice(adoptedBeforeReturn))
      .toContain('live-terminal-1');
    expect(shells.requests.kill).toEqual([]);
    expect(shells.requests.create).toHaveLength(1);
  },
);

test("Kill Terminal on a Home ends that Home's shell", async () => {
  const shells = liveTerminalPaneAnswers({ clis: true });
  const { desktop } = await openAcmeHome({ terminal: shells.terminal });
  const shownTerminal = await openHomeShell(desktop, shells);

  await act(async () => desktop.sendMenuAction('kill-terminal'));

  await expect.poll(() => shownTerminal.isConnected).toBe(false);
  await expect.poll(() => shells.requests.kill).toEqual(['live-terminal-1']);
});

test("Kill Terminal on a Home ends that Home's shell after React replays the Home's effects", async () => {
  const previous = getConfig().reactStrictMode;
  configure({ reactStrictMode: true });
  onTestFinished(() => configure({ reactStrictMode: previous }));
  const shells = liveTerminalPaneAnswers({ clis: true });
  const { desktop } = await openAcmeHome({ terminal: shells.terminal });
  await act(async () => desktop.sendMenuAction('toggle-terminal'));
  await expect.element(page.getByRole('tab', { name: 'Terminal 1', exact: true })).toBeVisible();
  await expect.element(page.getByRole('textbox', { name: 'Terminal input' })).toBeInTheDocument();
  await expect.poll(() => shells.requests.start).toHaveLength(1);
  const started = shells.requests.start[0];
  if (started === undefined) throw new Error("Home's terminal never started a shell");
  act(() => shells.print(started, 'home-shell $ '));
  await expect
    .poll(() => document.querySelector('[data-terminal-status="running"]'))
    .not.toBeNull();
  expect(shells.requests.create, 'React replayed the terminal mount').toHaveLength(2);
  expect(shells.requests.kill).not.toContain(started);

  await act(async () => desktop.sendMenuAction('kill-terminal'));

  await expect.poll(() => shells.requests.kill).toContain(started);
});

test('a terminal opened on the workspace Home keeps running while the window shows a brain, and Home resumes it on return', async () => {
  const shells = liveTerminalPaneAnswers({ clis: true });
  const { desktop } = await openAcmeHome({
    terminal: shells.terminal,
    answerMore: answerPagesBeyondHome,
  });
  const shownTerminal = await openHomeShell(desktop, shells);

  await goTo(desktop, '/acme/handbook');
  await leaveHomeDock(shownTerminal);
  const adoptedBeforeReturn = shells.requests.adopt.length;
  await goTo(desktop, '/acme');

  await expect
    .poll(() => shells.requests.adopt.slice(adoptedBeforeReturn))
    .toContain('live-terminal-1');
  expect(shells.requests.kill).toEqual([]);
  expect(shells.requests.create).toHaveLength(1);
});
