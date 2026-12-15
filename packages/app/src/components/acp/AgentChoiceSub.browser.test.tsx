import { cleanup, fireEvent, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, expect, test, vi } from 'vitest';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuTrigger,
} from '@/components/ui/base-dropdown-menu';
import { renderWithI18n } from '../../../tests/foundation/render-with-i18n.test-helper';
import { AgentChoiceSub, type ThreadAgentChoice, ThreadAgentChoiceContext } from './AgentChoiceSub';

const releasePress = vi.fn();

const CLAUDE = { source: 'registry', id: 'claude-acp', name: 'Claude' } as const;

function renderAgentRow(onConfigure: ThreadAgentChoice['onConfigure']) {
  const choice: ThreadAgentChoice = {
    agents: [CLAUDE, { source: 'registry', id: 'codex-acp', name: 'Codex' }],
    liveThreadCount: 1,
    switchingThreads: new Set(),
    onSwitch: vi.fn(),
    onOpenChat: vi.fn(),
    onPrepare: vi.fn<ThreadAgentChoice['onPrepare']>(() => releasePress),
    onConfigure,
  };
  renderWithI18n(
    <ThreadAgentChoiceContext value={choice}>
      <DropdownMenu defaultOpen>
        <DropdownMenuTrigger>Settings</DropdownMenuTrigger>
        <DropdownMenuContent>
          <AgentChoiceSub threadId="thread-1" agent={CLAUDE} inPlace uploading={false} />
        </DropdownMenuContent>
      </DropdownMenu>
    </ThreadAgentChoiceContext>,
  );
  return choice;
}

afterEach(() => {
  cleanup();
  releasePress.mockClear();
});

test('Configure agents at the end of the agent list opens the agent settings', async () => {
  const onConfigure = vi.fn();
  renderAgentRow(onConfigure);

  await userEvent.click(await screen.findByTestId('agent-thread-agent-picker'));
  await userEvent.click(await screen.findByRole('menuitem', { name: 'Configure agents' }));

  expect(onConfigure).toHaveBeenCalledTimes(1);
});

test('without a settings page the agent list offers no Configure agents', async () => {
  renderAgentRow(undefined);

  await userEvent.click(await screen.findByTestId('agent-thread-agent-picker'));
  await screen.findByRole('menuitemradio', { name: 'Codex' });

  expect(screen.queryByRole('menuitem', { name: 'Configure agents' })).toBeNull();
});

test('a primary press on another agent starts it early, and a cancel releases only what that press started', async () => {
  const choice = renderAgentRow(undefined);
  await userEvent.click(await screen.findByTestId('agent-thread-agent-picker'));
  const codex = await screen.findByRole('menuitemradio', { name: 'Codex' });
  const claude = screen.getByRole('menuitemradio', { name: 'Claude' });

  await userEvent.hover(codex);
  fireEvent.pointerDown(codex, { button: 2 });
  fireEvent.pointerDown(claude, { button: 0 });
  expect(choice.onPrepare).not.toHaveBeenCalled();
  fireEvent.pointerCancel(claude);
  expect(releasePress).not.toHaveBeenCalled();

  fireEvent.pointerDown(codex, { button: 0 });
  expect(choice.onPrepare).toHaveBeenCalledWith(expect.objectContaining({ id: 'codex-acp' }));
  expect(releasePress).not.toHaveBeenCalled();
  fireEvent.pointerCancel(codex);
  expect(releasePress).toHaveBeenCalledTimes(1);
});
