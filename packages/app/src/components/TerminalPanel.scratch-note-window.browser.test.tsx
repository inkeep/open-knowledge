import {
  composeTerminalBareLaunchPrompt,
  type TerminalScratchNote,
} from '@inkeep/openknowledge-core';
import { isMacOS } from '@tiptap/core';
import { beforeAll, expect, onTestFinished, test } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import {
  liveTerminalPaneAnswers,
  trackedTerminalPaneAnswers,
} from '@/cloud-web/desktop-window/terminal-pane-answers.test-helper';
import { saveStickyAgent, terminalCliId } from '@/lib/unified-agent-store';
import { dispatchNoteWindowMainAction } from './NoteWindowMainActionReceiver';
import { openPaneDocument, openPaneWindow, paneButton } from './pane-window.test-helper';

beforeAll(async () => {
  await import('./TerminalPanel');
});

const SCRATCH_NOTE: TerminalScratchNote = {
  note:
    'The user\'s brain is "Wine", stored in OpenKnowledge. Your working folder is a scratch workbench, not the brain. ' +
    'When the user asks about their files, documents, or brain, they mean this brain: read and change it with the ' +
    '`openknowledge-cloud` command, which is already pinned to it, so leave out `--brain`; "Wine" is a display name, ' +
    'not a value for `--brain`.',
};

const CLOUD_COMMAND = 'openknowledge-cloud';

type TrackedRequests = ReturnType<typeof trackedTerminalPaneAnswers>['requests'];

async function launchTextSent(requests: TrackedRequests, cli: string, count: number) {
  await expect
    .poll(() => requests.create.filter((call) => call.launchCli === cli).length)
    .toBe(count);
  const launch = requests.create.filter((call) => call.launchCli === cli).at(-1)?.launchCommand;
  if (typeof launch !== 'object') throw new Error(`No ${cli} launch was sent`);
  return launch.args.at(-1);
}

async function openWithClaude() {
  await page.getByRole('treeitem', { name: 'note.md', exact: true }).click({ button: 'right' });
  await page.getByRole('menuitem', { name: 'Open with AI', exact: true }).click();
  await page.getByRole('menuitem', { name: 'Claude CLI', exact: true }).click();
  await expect.element(paneButton('Terminal')).toHaveAttribute('aria-pressed', 'true');
}

test('Open with AI in a window whose agent CLIs start in a session folder sends the brain note first and reads the page with the command', async () => {
  const { terminal, requests } = trackedTerminalPaneAnswers({
    clis: true,
    scratchNote: SCRATCH_NOTE,
  });
  await openPaneWindow({ terminal, members: { cliCommandName: CLOUD_COMMAND } });
  await openPaneDocument();

  await openWithClaude();

  const text = await launchTextSent(requests, 'claude', 1);
  expect(text?.startsWith(`${SCRATCH_NOTE.note}\n\n`)).toBe(true);
  expect(text).toContain('Read `note.md` with the `openknowledge-cloud` command, then stop.');
  expect(text).not.toContain('MCP');
});

test('Open with AI in a window of a brain with a folder sends the launch text unchanged', async () => {
  const { terminal, requests } = trackedTerminalPaneAnswers({ clis: true });
  await openPaneWindow({ terminal });
  await openPaneDocument();

  await openWithClaude();

  expect(await launchTextSent(requests, 'claude', 1)).toBe(
    composeTerminalBareLaunchPrompt('note.md'),
  );
});

test('a CLI launch forwarded from a note window starts in the main window with the brain note ahead of its launch text', async () => {
  const { terminal, requests } = trackedTerminalPaneAnswers({
    clis: true,
    scratchNote: SCRATCH_NOTE,
  });
  await openPaneWindow({ terminal });
  await openPaneDocument();

  dispatchNoteWindowMainAction(
    { kind: 'terminal-launch', prompt: 'Summarize this brain', cli: 'codex', stage: false },
    window,
  );

  expect(await launchTextSent(requests, 'codex', 1)).toBe(
    `${SCRATCH_NOTE.note}\n\nSummarize this brain`,
  );
});

test('a note window forwards the command-worded launch text, which the main window sends to a session folder', async () => {
  const { terminal, requests } = trackedTerminalPaneAnswers({
    clis: true,
    scratchNote: SCRATCH_NOTE,
  });
  await openPaneWindow({ terminal });
  await openPaneDocument();
  const routed = composeTerminalBareLaunchPrompt('note.md', {
    kind: 'command',
    command: CLOUD_COMMAND,
  });

  dispatchNoteWindowMainAction(
    {
      kind: 'terminal-launch',
      prompt: composeTerminalBareLaunchPrompt('note.md'),
      scratchPrompt: routed,
      cli: 'codex',
      stage: false,
    },
    window,
  );

  expect(await launchTextSent(requests, 'codex', 1)).toBe(`${SCRATCH_NOTE.note}\n\n${routed}`);
});

const LONG_PASSAGE = 'Plan the launch with the field team before the review. '.repeat(80).trim();

async function stageLongSelectionInANewClaudeSession(
  options: { readonly scratchNote?: TerminalScratchNote } = {},
) {
  const shells = liveTerminalPaneAnswers({ clis: true, ...options });
  await openPaneWindow({
    terminal: shells.terminal,
    documentText: () => LONG_PASSAGE,
    members: { cliCommandName: CLOUD_COMMAND },
  });
  saveStickyAgent(terminalCliId('claude'));
  onTestFinished(() => localStorage.clear());
  await page.getByRole('treeitem', { name: 'note.md', exact: true }).click();
  const passage = page.getByText(LONG_PASSAGE, { exact: true });
  await expect.element(passage).toBeVisible();

  await userEvent.tripleClick(passage.element());
  window.dispatchEvent(
    new KeyboardEvent('keydown', {
      key: 'j',
      shiftKey: true,
      metaKey: isMacOS(),
      ctrlKey: !isMacOS(),
      bubbles: true,
      cancelable: true,
    }),
  );

  await expect.poll(() => shells.requests.create.map((call) => call.launchCli)).toEqual(['claude']);
  await expect
    .poll(() => document.querySelector('[data-terminal-status="running"]'))
    .not.toBeNull();
  shells.print('live-terminal-1', '\x1b[?2004h');
  await expect.poll(() => shells.requests.input, { timeout: 5000 }).toHaveLength(1);
  const [typed] = shells.requests.input;
  expect(typed?.[0]).toBe('live-terminal-1');
  return typed?.[1] ?? '';
}

test('a long selection staged in a new agent CLI that starts in a session folder follows the brain note and reads the passage with the command', async () => {
  const typed = await stageLongSelectionInANewClaudeSession({ scratchNote: SCRATCH_NOTE });

  expect(typed).toContain(SCRATCH_NOTE.note);
  expect(typed).toContain('Plan the launch with the field team');
  expect(typed).toContain(
    'Read the full passage from @note.md with the `openknowledge-cloud` command before editing.',
  );
  expect(typed).not.toContain('MCP');
});

test('a long selection staged in a new agent CLI for a brain with a folder reads the passage through the MCP server', async () => {
  const typed = await stageLongSelectionInANewClaudeSession();

  expect(typed).toContain('Plan the launch with the field team');
  expect(typed).toContain(
    'Read the full passage from @note.md via the OpenKnowledge MCP server before editing.',
  );
  expect(typed).not.toContain(CLOUD_COMMAND);
});
