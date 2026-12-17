import type { TerminalCli } from '@inkeep/openknowledge-core';
import { screen } from '@testing-library/react';
import { describe, expect, test, vi } from 'vitest';
import { page } from 'vitest/browser';
import { TooltipProvider } from '@/components/ui/tooltip';
import type { NewSessionChoice } from '@/lib/new-session-choice';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import { TerminalNewChatButton } from './TerminalNewChatButton';

function renderButton(overrides: Partial<React.ComponentProps<typeof TerminalNewChatButton>> = {}) {
  const onLaunchSelected = vi.fn(() => {});
  const onPickCli = vi.fn((_cli: TerminalCli) => {});
  const onPickTerminal = vi.fn(() => {});
  const selected: NewSessionChoice = overrides.selected ?? { kind: 'cli', cli: 'claude' };
  renderWithI18n(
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
    </TooltipProvider>,
  );
  return { onLaunchSelected, onPickCli, onPickTerminal };
}

describe('TerminalNewChatButton (merged sessions-dock New button)', () => {
  test('the primary launches the current selection (a CLI) without changing it', async () => {
    const { onLaunchSelected, onPickCli } = renderButton({
      selected: { kind: 'cli', cli: 'codex' },
    });

    await page.getByRole('button', { name: 'New Codex chat' }).click();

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
    const { onLaunchSelected } = renderButton({ selected: { kind: 'terminal' } });

    await page.getByRole('button', { name: 'New terminal' }).click();

    expect(onLaunchSelected).toHaveBeenCalledTimes(1);
  });

  test('lists only the CLIs in visibleClis (Claude + detected), hiding the rest', async () => {
    renderButton({ visibleClis: ['claude', 'codex'] });

    await page.getByRole('button', { name: 'Choose what a new tab starts' }).click();

    expect(await screen.findByRole('menuitem', { name: 'Claude CLI' })).toBeDefined();
    expect(screen.getByRole('menuitem', { name: 'Codex CLI' })).toBeDefined();
    expect(screen.queryByRole('menuitem', { name: 'OpenCode CLI' })).toBeNull();
    expect(screen.queryByRole('menuitem', { name: 'GitHub Copilot CLI' })).toBeNull();
    expect(screen.queryByRole('menuitem', { name: 'Antigravity CLI' })).toBeNull();
    expect(screen.queryByRole('menuitem', { name: 'Cursor CLI' })).toBeNull();
    expect(screen.getByRole('menuitem', { name: 'Terminal' })).toBeDefined();
  });

  test('picking a CLI switches the default (persist + launch), not the primary', async () => {
    const { onPickCli, onLaunchSelected, onPickTerminal } = renderButton();

    await page.getByRole('button', { name: 'Choose what a new tab starts' }).click();
    await page.getByRole('menuitem', { name: 'OpenCode CLI' }).click();

    expect(onPickCli).toHaveBeenCalledTimes(1);
    expect(onPickCli).toHaveBeenCalledWith('opencode');
    expect(onLaunchSelected).not.toHaveBeenCalled();
    expect(onPickTerminal).not.toHaveBeenCalled();
  });

  test('picking Terminal switches the default to a bare shell', async () => {
    const { onPickTerminal, onPickCli, onLaunchSelected } = renderButton();

    await page.getByRole('button', { name: 'Choose what a new tab starts' }).click();
    await page.getByRole('menuitem', { name: 'Terminal' }).click();

    expect(onPickTerminal).toHaveBeenCalledTimes(1);
    expect(onPickCli).not.toHaveBeenCalled();
    expect(onLaunchSelected).not.toHaveBeenCalled();
  });
});
