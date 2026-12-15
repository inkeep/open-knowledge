import type { TerminalCli } from '@inkeep/openknowledge-core';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { TooltipProvider } from '@/components/ui/tooltip';
import type { NewSessionChoice } from '@/lib/new-session-choice';
import { TerminalNewChatButton } from './TerminalNewChatButton';

function renderButton(overrides: Partial<React.ComponentProps<typeof TerminalNewChatButton>> = {}) {
  const onLaunchSelected = vi.fn(() => {});
  const onPickCli = vi.fn((_cli: TerminalCli) => {});
  const onPickTerminal = vi.fn(() => {});
  const selected: NewSessionChoice = overrides.selected ?? { kind: 'cli', cli: 'claude' };
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={queryClient}>
      <TooltipProvider>
        <TerminalNewChatButton
          selected={selected}
          onLaunchSelected={onLaunchSelected}
          showClis={overrides.showClis ?? true}
          onPickCli={onPickCli}
          onPickTerminal={onPickTerminal}
          visibleClis={overrides.visibleClis}
          presentation={overrides.presentation}
        />
      </TooltipProvider>
    </QueryClientProvider>,
  );
  return { onLaunchSelected, onPickCli, onPickTerminal };
}

describe('TerminalNewChatButton (merged sessions-dock New button)', () => {
  afterEach(() => cleanup());

  test('the primary launches the current selection (a CLI) without changing it', async () => {
    const user = userEvent.setup();
    const { onLaunchSelected, onPickCli } = renderButton({
      selected: { kind: 'cli', cli: 'codex' },
    });

    await user.click(screen.getByRole('button', { name: 'New Codex chat' }));

    expect(onLaunchSelected).toHaveBeenCalledTimes(1);
    expect(onPickCli).not.toHaveBeenCalled();
  });

  test.each([
    [{ kind: 'cli', cli: 'codex' } as NewSessionChoice, 'New Codex chat', 'New Codex chat'],
    [{ kind: 'terminal' } as NewSessionChoice, 'New terminal', 'New terminal'],
  ])(
    'the panel primary names its target and a user can read that name on the control',
    (selected, accessibleName, visibleName) => {
      renderButton({ presentation: 'panel', selected });

      const primary = screen.getByRole('button', { name: accessibleName });
      expect(primary.getAttribute('data-testid')).toBe('terminal-new-chat');
      expect(primary.textContent).toContain(visibleName);
    },
  );

  test('when Terminal is the selection the primary opens a bare terminal', async () => {
    const user = userEvent.setup();
    const { onLaunchSelected } = renderButton({ selected: { kind: 'terminal' } });

    await user.click(screen.getByRole('button', { name: 'New terminal' }));

    expect(onLaunchSelected).toHaveBeenCalledTimes(1);
  });

  test('lists only the CLIs in visibleClis (Claude + detected), hiding the rest', async () => {
    const user = userEvent.setup();
    renderButton({ visibleClis: ['claude', 'codex'] });

    await user.click(screen.getByRole('button', { name: 'Choose what a new tab starts' }));

    expect(await screen.findByRole('menuitem', { name: 'Claude CLI' })).toBeDefined();
    expect(screen.getByRole('menuitem', { name: 'Codex CLI' })).toBeDefined();
    expect(screen.queryByRole('menuitem', { name: 'OpenCode CLI' })).toBeNull();
    expect(screen.queryByRole('menuitem', { name: 'GitHub Copilot CLI' })).toBeNull();
    expect(screen.queryByRole('menuitem', { name: 'Antigravity CLI' })).toBeNull();
    expect(screen.queryByRole('menuitem', { name: 'Cursor CLI' })).toBeNull();
    expect(screen.getByRole('menuitem', { name: 'Terminal' })).toBeDefined();
  });

  test('picking a CLI switches the default (persist + launch), not the primary', async () => {
    const user = userEvent.setup();
    const { onPickCli, onLaunchSelected, onPickTerminal } = renderButton();

    await user.click(screen.getByRole('button', { name: 'Choose what a new tab starts' }));
    await user.click(await screen.findByRole('menuitem', { name: 'OpenCode CLI' }));

    expect(onPickCli).toHaveBeenCalledTimes(1);
    expect(onPickCli).toHaveBeenCalledWith('opencode');
    expect(onLaunchSelected).not.toHaveBeenCalled();
    expect(onPickTerminal).not.toHaveBeenCalled();
  });

  test('picking Terminal switches the default to a bare shell', async () => {
    const user = userEvent.setup();
    const { onPickTerminal, onPickCli, onLaunchSelected } = renderButton();

    await user.click(screen.getByRole('button', { name: 'Choose what a new tab starts' }));
    await user.click(await screen.findByRole('menuitem', { name: 'Terminal' }));

    expect(onPickTerminal).toHaveBeenCalledTimes(1);
    expect(onPickCli).not.toHaveBeenCalled();
    expect(onLaunchSelected).not.toHaveBeenCalled();
  });
});
