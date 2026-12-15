import type { OkTerminalDockState } from '@inkeep/openknowledge-core/desktop-bridge';
import { expect, test } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { trackedTerminalPaneAnswers } from '@/cloud-web/desktop-window/terminal-pane-answers.test-helper';
import { openPaneDocument, openPaneWindow } from './pane-window.test-helper';

const SAVED_AT_QUIT: OkTerminalDockState = {
  terminalVisible: true,
  agentPanelVisible: false,
  terminalSnapshot: {
    tabs: [
      {
        ordinal: 1,
        customLabel: null,
        cwd: '/brain/drafts',
        launch: { kind: 'cli', cli: 'claude' },
      },
      { ordinal: 2, customLabel: 'Shell', cwd: '/brain/notes' },
    ],
    activeOrdinal: 1,
  },
};

test('switching terminal tabs shows only the selected session, in the same frame as the click', async () => {
  const { terminal } = trackedTerminalPaneAnswers({
    dockState: async () => SAVED_AT_QUIT,
    clis: true,
  });
  await openPaneWindow({ terminal });
  const panels = () => [...document.querySelectorAll<HTMLElement>('[data-terminal-session]')];
  const displayed = () =>
    panels()
      .filter((panel) => getComputedStyle(panel).display !== 'none')
      .map((panel) => panel.dataset.terminalSession);
  const interactive = () =>
    panels()
      .filter((panel) => !panel.hasAttribute('inert'))
      .map((panel) => panel.dataset.terminalSession);
  await expect.poll(() => panels().length).toBe(2);
  await expect.poll(displayed).toHaveLength(1);
  const [before] = displayed();
  const observed: (string | undefined)[][] = [];
  const observer = new MutationObserver(() => observed.push(displayed()));
  observer.observe(document.body, { attributes: true, subtree: true });

  await userEvent.click(page.getByRole('tab', { name: 'Shell' }));
  await expect.poll(displayed).toEqual([expect.not.stringMatching(`^${before}$`)]);
  observer.disconnect();

  expect(observed.filter((ids) => ids.length > 1)).toEqual([]);
  expect(interactive()).toEqual(displayed());
});

test('after a relaunch each tab reopens as a shell in its folder, and an agent tab offers to run again', async () => {
  const { terminal, requests } = trackedTerminalPaneAnswers({
    dockState: async () => SAVED_AT_QUIT,
    clis: true,
  });
  await openPaneWindow({ terminal });

  const notice = page.getByRole('status').filter({
    hasText: 'This tab ran Claude before it closed.',
  });
  await expect.element(notice).toBeVisible();
  await expect
    .poll(() => requests.create.map((call) => ({ cwd: call.cwd, launchCli: call.launchCli })))
    .toEqual(
      expect.arrayContaining([
        { cwd: '/brain/drafts', launchCli: undefined },
        { cwd: '/brain/notes', launchCli: undefined },
      ]),
    );
  expect(requests.create).toHaveLength(2);
  expect(requests.create.every((call) => call.launchCommand === undefined)).toBe(true);
  await expect
    .poll(() => requests.meta.map(([, update]) => update).filter((update) => 'launch' in update))
    .toEqual([
      expect.objectContaining({ launch: { kind: 'cli', cli: 'claude' }, rerunOffered: true }),
    ]);
  await expect
    .poll(() => {
      const last = requests.dockState.findLast((write) => write.surface === 'terminal');
      return last?.terminalSnapshot.tabs[0];
    })
    .toEqual({
      ordinal: 1,
      customLabel: null,
      cwd: '/brain/drafts',
      launch: { kind: 'cli', cli: 'claude' },
    });

  await notice.getByRole('button', { name: 'Run again', exact: true }).click();

  await expect
    .poll(() => requests.create.filter((call) => call.launchCli === 'claude'))
    .toEqual([expect.objectContaining({ cwd: '/brain/drafts', launchCli: 'claude' })]);
  await expect.element(notice).not.toBeInTheDocument();
  await expect
    .poll(() => {
      const last = requests.dockState.findLast((write) => write.surface === 'terminal');
      return last?.terminalSnapshot.tabs;
    })
    .toEqual([
      {
        ordinal: 1,
        customLabel: null,
        cwd: '/brain/drafts',
        launch: { kind: 'cli', cli: 'claude' },
      },
      { ordinal: 2, customLabel: 'Shell', cwd: '/brain/notes' },
    ]);
});

test('an offer still pending when the window reloads comes back, and typing then forgets the agent', async () => {
  const { terminal, requests } = trackedTerminalPaneAnswers({
    dockState: async () => SAVED_AT_QUIT,
    clis: true,
    survivors: [
      {
        ptyId: 'restored-1',
        customLabel: null,
        ordinal: 1,
        folder: '/brain',
        cwd: '/brain/drafts',
        launch: { kind: 'cli', cli: 'claude' },
        rerunOffered: true,
      },
    ],
  });
  await openPaneWindow({ terminal });

  const notice = page.getByRole('status').filter({
    hasText: 'This tab ran Claude before it closed.',
  });
  await expect.element(notice).toBeVisible();
  expect(requests.adopt).toContain('restored-1');
  await page.getByRole('textbox', { name: 'Terminal input' }).first().click();
  await userEvent.keyboard('ls');

  await expect.element(notice).not.toBeInTheDocument();
  await expect
    .poll(() => {
      const last = requests.dockState.findLast((write) => write.surface === 'terminal');
      return last?.terminalSnapshot.tabs[0];
    })
    .toEqual({ ordinal: 1, customLabel: null, cwd: '/brain/drafts' });
  expect(requests.meta).toContainEqual(['restored-1', { launch: null }]);
});

test('a reloaded tab whose agent has no offer pending comes back without the Run again notice', async () => {
  const { terminal, requests } = trackedTerminalPaneAnswers({
    dockState: async () => SAVED_AT_QUIT,
    clis: true,
    survivors: [
      {
        ptyId: 'restored-1',
        customLabel: null,
        ordinal: 1,
        folder: '/brain',
        cwd: '/brain/drafts',
        launch: { kind: 'cli', cli: 'claude' },
      },
    ],
  });
  await openPaneWindow({ terminal });

  await expect
    .poll(() => document.querySelector('[data-terminal-status="running"]'))
    .not.toBeNull();
  expect(requests.adopt).toEqual(['restored-1']);
  await expect
    .element(page.getByRole('status').filter({ hasText: 'This tab ran Claude before it closed.' }))
    .not.toBeInTheDocument();
  expect(requests.create).toEqual([]);
});

test('Run again on an offer that came back after a window reload starts the agent in a new shell in its folder', async () => {
  const { terminal, requests } = trackedTerminalPaneAnswers({
    dockState: async () => SAVED_AT_QUIT,
    clis: true,
    survivors: [
      {
        ptyId: 'restored-1',
        customLabel: null,
        ordinal: 1,
        folder: '/brain',
        cwd: '/brain/drafts',
        launch: { kind: 'cli', cli: 'claude' },
        rerunOffered: true,
      },
    ],
  });
  await openPaneWindow({ terminal });

  const notice = page.getByRole('status').filter({
    hasText: 'This tab ran Claude before it closed.',
  });
  await expect.element(notice).toBeVisible();
  const adoptsBefore = requests.adopt.length;
  await notice.getByRole('button', { name: 'Run again', exact: true }).click();

  await expect
    .poll(() => requests.create)
    .toEqual([expect.objectContaining({ cwd: '/brain/drafts', launchCli: 'claude' })]);
  expect(requests.adopt).toHaveLength(adoptsBefore);
  await expect.element(notice).not.toBeInTheDocument();
});

test('dismissing the offer keeps the shell in its folder and forgets the agent it ran', async () => {
  const { terminal, requests } = trackedTerminalPaneAnswers({
    dockState: async () => SAVED_AT_QUIT,
    clis: true,
  });
  await openPaneWindow({ terminal });

  const notice = page.getByRole('status').filter({
    hasText: 'This tab ran Claude before it closed.',
  });
  await expect.element(notice).toBeVisible();
  await notice.getByRole('button', { name: 'Dismiss', exact: true }).click();

  await expect.element(notice).not.toBeInTheDocument();
  await expect.element(page.getByRole('textbox', { name: 'Terminal input' }).first()).toHaveFocus();
  await expect
    .poll(() => {
      const last = requests.dockState.findLast((write) => write.surface === 'terminal');
      return last?.terminalSnapshot.tabs[0];
    })
    .toEqual({ ordinal: 1, customLabel: null, cwd: '/brain/drafts' });
  expect(requests.create.filter((call) => call.launchCli !== undefined)).toEqual([]);
});

test('typing into the restored shell withdraws the offer, so it cannot replace a shell in use', async () => {
  const { terminal, requests } = trackedTerminalPaneAnswers({
    dockState: async () => SAVED_AT_QUIT,
    clis: true,
  });
  await openPaneWindow({ terminal });

  const notice = page.getByRole('status').filter({
    hasText: 'This tab ran Claude before it closed.',
  });
  await expect.element(notice).toBeVisible();
  await page.getByRole('textbox', { name: 'Terminal input' }).first().click();
  await userEvent.keyboard('{Shift}{Meta>}c{/Meta}{Control>}{Shift>}c{/Shift}{/Control}');
  await expect.element(notice).toBeVisible();
  await userEvent.keyboard('ls');

  await expect.element(notice).not.toBeInTheDocument();
  await expect
    .poll(() => {
      const last = requests.dockState.findLast((write) => write.surface === 'terminal');
      return last?.terminalSnapshot.tabs[0];
    })
    .toEqual({ ordinal: 1, customLabel: null, cwd: '/brain/drafts' });
  expect(requests.create.filter((call) => call.launchCli !== undefined)).toEqual([]);
});

test('a tab opened with Claude is saved with that launch so a relaunch can offer it again', async () => {
  const { terminal, requests } = trackedTerminalPaneAnswers({ clis: true });
  await openPaneWindow({ terminal });
  await openPaneDocument();
  await page.getByRole('treeitem', { name: 'note.md', exact: true }).click({ button: 'right' });
  await page.getByRole('menuitem', { name: 'Open with AI', exact: true }).click();
  await page.getByRole('menuitem', { name: 'Claude CLI', exact: true }).click();

  await expect
    .poll(() => {
      const last = requests.dockState.findLast((write) => write.surface === 'terminal');
      return last?.terminalSnapshot.tabs;
    })
    .toEqual([expect.objectContaining({ launch: { kind: 'cli', cli: 'claude' } })]);
});
