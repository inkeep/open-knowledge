import { act, cleanup, render, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, test } from 'vitest';
import { userEvent } from 'vitest/browser';
import { HeaderPaneButtons, useHeaderPaneButtonSet } from '@/components/HeaderPaneButtons';
import { TooltipProvider } from '@/components/ui/base-tooltip';
import {
  __resetPaneVisibilityStoreForTests,
  type PaneVisibility,
  type PaneVisibilityRequest,
  paneVisibilityStore,
} from '@/lib/pane-visibility-store';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';

const HIDDEN: PaneVisibility = { open: false, onScreen: false };
const SHOWN: PaneVisibility = { open: true, onScreen: true };
const OPEN_OFF_SCREEN: PaneVisibility = { open: true, onScreen: false };

const ORIGINAL_PLATFORM = globalThis.navigator.platform;

function setPlatform(platform: string): void {
  Object.defineProperty(globalThis.navigator, 'platform', {
    value: platform,
    configurable: true,
  });
}

function renderButtons() {
  return renderWithI18n(
    <TooltipProvider>
      <HeaderPaneButtons />
    </TooltipProvider>,
  );
}

function paneButtonNames(): string[] {
  return within(screen.getByRole('group', { name: 'Panels' }))
    .getAllByRole('button')
    .map((button) => button.getAttribute('aria-label') ?? '');
}

function recordRequests(): PaneVisibilityRequest[] {
  const requests: PaneVisibilityRequest[] = [];
  paneVisibilityStore.subscribeRequests((request) => requests.push(request));
  return requests;
}

function PaneSetProbe() {
  return <output data-testid="pane-set">{useHeaderPaneButtonSet().join(',')}</output>;
}

afterEach(async () => {
  await userEvent.unhover(document.body);
  cleanup();
  __resetPaneVisibilityStoreForTests();
  setPlatform(ORIGINAL_PLATFORM);
});

describe('HeaderPaneButtons', () => {
  test('lists Editor, Terminal, then Agents inside a group named Panels, after a divider', () => {
    paneVisibilityStore.publish({ editor: SHOWN, agents: HIDDEN, terminal: HIDDEN }, true);
    renderButtons();

    expect(paneButtonNames()).toEqual(['Editor', 'Terminal', 'Agents']);
    const group = screen.getByRole('group', { name: 'Panels' });
    const divider = screen.getByTestId('header-pane-divider');
    expect(divider.getAttribute('data-orientation')).toBe('vertical');
    expect(divider.compareDocumentPosition(group) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(divider.contains(group)).toBe(false);
  });

  test('the Agents button shows its name as text and Terminal stays icon-only', () => {
    paneVisibilityStore.publish({ editor: null, agents: HIDDEN, terminal: HIDDEN });
    renderButtons();

    const agentsButton = screen.getByRole('button', { name: 'Agents' });
    expect(agentsButton).toBeVisible();
    expect(agentsButton).toHaveTextContent('Agents');
    expect(agentsButton.getAttribute('data-testid')).toBe('header-pane-button-agents');
    expect(screen.getByRole('button', { name: 'Terminal' }).textContent).toBe('');
  });

  test('pressed state follows whether each pane is on screen and flips when the store publishes', () => {
    paneVisibilityStore.publish({ editor: null, agents: HIDDEN, terminal: SHOWN });
    renderButtons();

    const agentsButton = screen.getByRole('button', { name: 'Agents' });
    const terminal = screen.getByRole('button', { name: 'Terminal' });
    expect(agentsButton.getAttribute('aria-pressed')).toBe('false');
    expect(terminal.getAttribute('aria-pressed')).toBe('true');

    act(() => {
      paneVisibilityStore.publish({ editor: null, agents: SHOWN, terminal: HIDDEN });
    });

    expect(screen.getByRole('button', { name: 'Agents' })).toBe(agentsButton);
    expect(agentsButton.getAttribute('aria-pressed')).toBe('true');
    expect(terminal.getAttribute('aria-pressed')).toBe('false');
  });

  test('a pane that is open but collapsed to zero size reads off, and a click asks to show it', async () => {
    const requests = recordRequests();
    paneVisibilityStore.publish({
      editor: null,
      agents: OPEN_OFF_SCREEN,
      terminal: OPEN_OFF_SCREEN,
    });
    renderButtons();

    const agentsButton = screen.getByRole('button', { name: 'Agents' });
    const terminal = screen.getByRole('button', { name: 'Terminal' });
    expect(agentsButton.getAttribute('aria-pressed')).toBe('false');
    expect(terminal.getAttribute('aria-pressed')).toBe('false');

    await userEvent.click(agentsButton);
    await userEvent.click(terminal);

    expect(requests).toEqual([
      { pane: 'agents', open: true, reason: 'user' },
      { pane: 'terminal', open: true, reason: 'user' },
    ]);
  });

  test('renders only Agents when no terminal can exist', () => {
    paneVisibilityStore.publish({ editor: null, agents: HIDDEN, terminal: null });
    renderButtons();

    expect(paneButtonNames()).toEqual(['Agents']);
    expect(screen.queryByTestId('header-pane-button-terminal')).toBeNull();
  });

  test('renders nothing, divider included, when the editor is the only pane that can show', () => {
    paneVisibilityStore.publish({ editor: SHOWN, agents: null, terminal: null }, true);
    const { container } = renderButtons();

    expect(container.childElementCount).toBe(0);
    expect(screen.queryByTestId('header-pane-divider')).toBeNull();
    expect(screen.queryByRole('group', { name: 'Panels' })).toBeNull();
  });

  test('brings the Editor button back with a second pane to switch to', () => {
    paneVisibilityStore.publish({ editor: SHOWN, agents: null, terminal: null }, true);
    renderButtons();
    expect(screen.queryByRole('group', { name: 'Panels' })).toBeNull();

    act(() => {
      paneVisibilityStore.publish({ editor: SHOWN, agents: HIDDEN, terminal: null }, true);
    });
    expect(paneButtonNames()).toEqual(['Editor', 'Agents']);
  });

  test('renders nothing, divider included, when the snapshot has no panes', () => {
    const { container } = renderButtons();

    expect(container.childElementCount).toBe(0);
    expect(screen.queryByTestId('header-pane-divider')).toBeNull();
    expect(screen.queryByRole('group', { name: 'Panels' })).toBeNull();

    act(() => {
      paneVisibilityStore.publish({ editor: null, agents: HIDDEN, terminal: null });
    });
    expect(screen.getByTestId('header-pane-divider')).toBeTruthy();
  });

  test('a click asks for the opposite of the shown state and leaves focus on the button', async () => {
    const requests = recordRequests();
    paneVisibilityStore.publish({ editor: null, agents: HIDDEN, terminal: SHOWN });
    renderButtons();

    const agentsButton = screen.getByRole('button', { name: 'Agents' });
    const terminal = screen.getByRole('button', { name: 'Terminal' });
    await userEvent.click(agentsButton);
    await expect.element(agentsButton).toHaveFocus();
    await userEvent.click(terminal);
    await expect.element(terminal).toHaveFocus();

    expect(requests).toEqual([
      { pane: 'agents', open: true, reason: 'user' },
      { pane: 'terminal', open: false, reason: 'user' },
    ]);
  });

  test('hiding a pane keeps focus on the button even when the pane hands focus elsewhere as it hides', async () => {
    paneVisibilityStore.publish({ editor: null, agents: HIDDEN, terminal: SHOWN });
    renderButtons();
    const elsewhere = document.createElement('div');
    elsewhere.tabIndex = -1;
    document.body.append(elsewhere);
    paneVisibilityStore.subscribeRequests(({ open }) => {
      if (!open) elsewhere.focus();
    });

    const terminal = screen.getByRole('button', { name: 'Terminal' });
    await userEvent.click(terminal);

    await expect.element(terminal).toHaveFocus();
    elsewhere.remove();
  });

  test('each click acts on the state shown at that moment, not a local toggle', async () => {
    const requests = recordRequests();
    paneVisibilityStore.publish({ editor: null, agents: HIDDEN, terminal: null });
    renderButtons();

    const agentsButton = screen.getByRole('button', { name: 'Agents' });
    await userEvent.click(agentsButton);
    await userEvent.click(agentsButton);
    act(() => {
      paneVisibilityStore.publish({ editor: null, agents: SHOWN, terminal: null });
    });
    await userEvent.click(agentsButton);

    expect(requests.map(({ open }) => open)).toEqual([true, true, false]);
  });

  test('Enter and Space on a focused button send the same request as a click', async () => {
    const requests = recordRequests();
    paneVisibilityStore.publish({ editor: null, agents: SHOWN, terminal: HIDDEN });
    renderButtons();

    const agentsButton = screen.getByRole('button', { name: 'Agents' });
    const terminal = screen.getByRole('button', { name: 'Terminal' });
    act(() => agentsButton.focus());
    await userEvent.keyboard('{Enter}');
    act(() => terminal.focus());
    await userEvent.keyboard(' ');

    expect(requests).toEqual([
      { pane: 'agents', open: false, reason: 'user' },
      { pane: 'terminal', open: true, reason: 'user' },
    ]);
    await expect.element(terminal).toHaveFocus();
  });

  test.each([
    { platform: 'MacIntel', agents: '⌘ L', terminal: '⌘ J' },
    { platform: 'Win32', agents: 'Ctrl L', terminal: 'Ctrl J' },
    { platform: 'Linux x86_64', agents: 'Ctrl L', terminal: 'Ctrl J' },
  ])(
    'tooltips name the button and its $platform shortcut, the same in both states',
    async ({ platform, agents, terminal }) => {
      setPlatform(platform);
      paneVisibilityStore.publish({ editor: null, agents: SHOWN, terminal: HIDDEN });
      renderButtons();

      await userEvent.tab();
      await expect.element(screen.getByRole('button', { name: 'Terminal' })).toHaveFocus();
      const terminalTooltip = await screen.findByRole('tooltip', { name: /^Terminal/ });
      expect(terminalTooltip.textContent).toBe(`Terminal ${terminal}`);

      await userEvent.tab();
      await expect.element(screen.getByRole('button', { name: 'Agents' })).toHaveFocus();
      const agentsTooltip = await screen.findByRole('tooltip', { name: /^Agents/ });
      expect(agentsTooltip.textContent).toBe(`Agents ${agents}`);
      expect(agentsTooltip.querySelector('[data-slot="kbd"]')?.textContent).toBe(agents);

      act(() => {
        paneVisibilityStore.publish({ editor: null, agents: HIDDEN, terminal: SHOWN });
      });
      expect((await screen.findByRole('tooltip', { name: /^Agents/ })).textContent).toBe(
        `Agents ${agents}`,
      );
    },
  );

  test('with one pane shown at a time Agents shows its icon only, a press on the shown pane asks for nothing and a press on another shows it', async () => {
    paneVisibilityStore.publish({ editor: SHOWN, agents: HIDDEN, terminal: null }, true);
    const requests = recordRequests();
    renderButtons();

    const group = screen.getByRole('group', { name: 'Panels' });
    const shown = screen.getByRole('button', { name: 'Editor' });
    const idle = screen.getByRole('button', { name: 'Agents' });
    expect(group.hasAttribute('data-pane-switcher')).toBe(true);
    expect(shown.getAttribute('aria-pressed')).toBe('true');
    expect(idle.getAttribute('aria-pressed')).toBe('false');
    expect(idle.textContent, 'the one-pane switcher shows Agents as an icon').toBe('');

    await userEvent.click(shown);
    expect(requests).toEqual([]);
    await userEvent.click(idle);
    expect(requests).toEqual([{ pane: 'agents', open: true, reason: 'user' }]);

    act(() => {
      paneVisibilityStore.publish({ editor: null, agents: HIDDEN, terminal: null }, false);
    });
    expect(group.hasAttribute('data-pane-switcher')).toBe(false);
    expect(idle).toHaveTextContent('Agents');
  });

  test('useHeaderPaneButtonSet lists the panes to render in header order', () => {
    render(<PaneSetProbe />);
    const probe = screen.getByTestId('pane-set');
    expect(probe.textContent).toBe('');

    act(() => {
      paneVisibilityStore.publish({ editor: null, agents: HIDDEN, terminal: null });
    });
    expect(probe.textContent).toBe('agents');

    act(() => {
      paneVisibilityStore.publish({ editor: null, agents: SHOWN, terminal: HIDDEN });
    });
    expect(probe.textContent).toBe('terminal,agents');

    act(() => {
      paneVisibilityStore.publish({ editor: SHOWN, agents: null, terminal: null }, true);
    });
    expect(probe.textContent).toBe('');
  });
});

describe('the Editor header button', () => {
  test('no Editor button appears where the snapshot has no editor pane', () => {
    paneVisibilityStore.publish({ editor: null, agents: HIDDEN, terminal: HIDDEN });
    renderButtons();

    expect(screen.queryByRole('button', { name: 'Editor' })).toBeNull();
  });

  test('its pressed state follows whether the editor is shown and it keeps its name', () => {
    paneVisibilityStore.publish({ editor: SHOWN, agents: HIDDEN, terminal: null }, true);
    renderButtons();
    const editor = screen.getByRole('button', { name: 'Editor' });
    expect(editor.getAttribute('aria-pressed')).toBe('true');

    act(() => {
      paneVisibilityStore.publish({ editor: HIDDEN, agents: HIDDEN, terminal: null }, true);
    });
    expect(editor.getAttribute('aria-pressed')).toBe('false');
    expect(editor).toHaveAccessibleName('Editor');
  });

  test('its tooltip names it with no shortcut on keyboard focus', async () => {
    setPlatform('MacIntel');
    paneVisibilityStore.publish({ editor: SHOWN, agents: HIDDEN, terminal: null }, true);
    renderButtons();

    await userEvent.tab();
    await expect.element(screen.getByRole('button', { name: 'Editor' })).toHaveFocus();
    const tooltip = await screen.findByRole('tooltip', { name: /^Editor/ });
    expect(tooltip.textContent).toBe('Editor');
    expect(tooltip.querySelector('[data-slot="kbd"]')).toBeNull();
  });
});
