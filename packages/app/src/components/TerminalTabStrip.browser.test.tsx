import { act, cleanup, fireEvent, screen, within } from '@testing-library/react';
import { useEffect } from 'react';
import { afterEach, assert, describe, expect, onTestFinished, test, vi } from 'vitest';
import { commands, page, userEvent } from 'vitest/browser';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import { withAppStylesheet } from '../../tests/foundation/theme-cases.test-helper';
import { type TerminalTabDescriptor, TerminalTabStrip } from './TerminalTabStrip';
import { TooltipProvider } from './ui/base-tooltip';

afterEach(cleanup);

const SESSIONS = [
  { id: 's1', label: 'Terminal 1' },
  { id: 's2', label: 'Terminal 2' },
  { id: 's3', label: 'Terminal 3' },
];

describe('TerminalTabStrip keyboard selection', () => {
  test('an arrow key moves to the next session and selects it', async () => {
    const onSelect = vi.fn((_id: string) => {});
    renderWithI18n(
      <TooltipProvider>
        <TerminalTabStrip
          sessions={SESSIONS}
          activeSessionId="s1"
          onSelect={onSelect}
          onClose={() => {}}
          sessionKind="terminal"
          edge="bottom"
          onPlacementChange={() => {}}
        />
      </TooltipProvider>,
    );

    screen.getByRole('tab', { name: 'Terminal 1' }).focus();
    await userEvent.keyboard('{ArrowRight}');

    expect(document.activeElement).toBe(screen.getByRole('tab', { name: 'Terminal 2' }));
    expect(onSelect).toHaveBeenCalledWith('s2');
  });
});

function renderChatStrip(sessions: readonly TerminalTabDescriptor[]) {
  renderWithI18n(
    <TooltipProvider>
      <button type="button">Before the strip</button>
      <TerminalTabStrip
        sessions={sessions}
        activeSessionId={sessions[0]?.id ?? ''}
        onSelect={() => {}}
        onClose={() => {}}
        sessionKind="agent"
      />
      <div data-testid="away" style={{ height: 40 }} />
    </TooltipProvider>,
  );
}

function describedByText(trigger: HTMLElement): string | null {
  const id = trigger.getAttribute('aria-describedby');
  return id === null ? null : (document.getElementById(id)?.getAttribute('aria-label') ?? null);
}

describe('TerminalTabStrip tab tooltips', () => {
  test('a tab tooltip mounts its content once, only while open, and describes the tab with the time it opened', async () => {
    const mounts = vi.fn();
    function Peek() {
      useEffect(() => {
        mounts();
      }, []);
      return <span>Peek body</span>;
    }
    renderChatStrip([
      { id: 's1', label: 'Chat', tooltip: <Peek />, tooltipDescription: (at) => `Opened at ${at}` },
    ]);
    expect(mounts).not.toHaveBeenCalled();

    const before = Date.now();
    const tab = screen.getByRole('tab', { name: 'Chat' });
    await userEvent.hover(tab);
    await expect.element(page.getByRole('tooltip')).toHaveTextContent('Peek body');

    expect(mounts).toHaveBeenCalledTimes(1);
    const description = describedByText(tab);
    expect(Number(description?.replace('Opened at ', ''))).toBeGreaterThanOrEqual(before);
    await expect.element(tab).toHaveAccessibleDescription(description ?? '');
  });

  test('moving from one tab tooltip to the next shows only the next one', async () => {
    renderChatStrip([
      { id: 's1', label: 'First chat', tooltip: <span>First peek</span> },
      { id: 's2', label: 'Second chat', tooltip: <span>Second peek</span> },
    ]);
    const first = screen.getByRole('tab', { name: 'First chat' });
    await userEvent.hover(first);
    await expect.element(page.getByRole('tooltip')).toHaveTextContent('First peek');

    screen.getByRole('button', { name: 'Before the strip' }).focus();
    await userEvent.tab();
    await expect.element(first).toHaveFocus();
    await userEvent.keyboard('{ArrowRight}');
    await expect.element(screen.getByRole('tab', { name: 'Second chat' })).toHaveFocus();

    await expect
      .poll(() =>
        [...document.querySelectorAll('[data-slot="tooltip-content"]')].map(
          (popup) =>
            `${popup.textContent} ${popup.hasAttribute('data-closed') ? 'closed' : 'open'}`,
        ),
      )
      .toEqual(['Second peek open']);
  });

  test('a tab tooltip closes and unmounts its content on Escape or when focus leaves', async () => {
    const unmounts = vi.fn();
    function Peek() {
      useEffect(() => unmounts, []);
      return <span>Peek body</span>;
    }
    renderChatStrip([
      { id: 's1', label: 'Chat', tooltip: <Peek />, tooltipDescription: () => 'Opened' },
      { id: 's2', label: 'Other chat' },
    ]);
    const tab = screen.getByRole('tab', { name: 'Chat' });

    await userEvent.hover(tab);
    await expect.element(page.getByRole('tooltip')).toBeInTheDocument();
    await userEvent.keyboard('{Escape}');
    await expect.poll(() => document.querySelector('[data-slot="tooltip-content"]')).toBeNull();
    expect(unmounts).toHaveBeenCalledTimes(1);

    await userEvent.hover(screen.getByTestId('away'));
    screen.getByRole('button', { name: 'Before the strip' }).focus();
    await userEvent.tab();
    await expect.element(tab).toHaveFocus();
    await expect.element(page.getByRole('tooltip')).toBeInTheDocument();
    await userEvent.tab();
    await expect.element(tab).not.toHaveFocus();
    await expect.poll(() => document.querySelector('[data-slot="tooltip-content"]')).toBeNull();
    expect(unmounts).toHaveBeenCalledTimes(2);
  });
});

function stubNewButton(onClick: () => void) {
  return (
    <button type="button" aria-label="New session" onClick={onClick}>
      +
    </button>
  );
}

function renderStrip(props?: {
  sessions?: readonly TerminalTabDescriptor[];
  activeSessionId?: string;
  edge?: 'bottom' | 'right';
  sessionKind?: 'terminal' | 'agent';
  draggable?: boolean;
  renameDisabled?: boolean;
  withTrailing?: boolean;
  width?: number;
  reorder?: boolean;
}) {
  const onSelect = vi.fn((_id: string) => {});
  const onTabActivate = vi.fn((_id: string) => {});
  const onNewButtonClick = vi.fn(() => {});
  const onClose = vi.fn((_id: string) => {});
  const onRename = vi.fn((_id: string, _label: string) => {});
  const onPlacementChange = vi.fn((_placement: 'bottom' | 'right') => {});
  const onReorder = vi.fn<(_ids: readonly string[]) => void>();
  const onDragActiveChange = vi.fn<(_active: boolean) => void>();
  const container = document.createElement('div');
  if (props?.width !== undefined) container.style.width = `${props.width}px`;
  document.body.append(container);
  const view = renderWithI18n(
    <TooltipProvider>
      <TerminalTabStrip
        sessions={props?.sessions ?? SESSIONS}
        activeSessionId={props?.activeSessionId ?? 's1'}
        onSelect={onSelect}
        onTabActivate={onTabActivate}
        newButton={stubNewButton(onNewButtonClick)}
        trailingControls={
          props?.withTrailing ? (
            <button type="button" aria-label="Reopen a past chat">
              H
            </button>
          ) : undefined
        }
        onClose={onClose}
        onReorder={props?.reorder ? onReorder : undefined}
        onDragActiveChange={onDragActiveChange}
        onRename={props?.renameDisabled ? undefined : onRename}
        sessionKind={props?.sessionKind ?? (props?.edge === 'right' ? 'agent' : 'terminal')}
        edge={props?.draggable ? undefined : (props?.edge ?? 'bottom')}
        onPlacementChange={props?.draggable ? undefined : onPlacementChange}
        draggable={props?.draggable}
      />
    </TooltipProvider>,
    { container },
  );
  return {
    onSelect,
    onTabActivate,
    onNewButtonClick,
    onReorder,
    onDragActiveChange,
    onClose,
    onRename,
    onPlacementChange,
    rerender: view.rerender,
  };
}

function stripRow(): HTMLElement {
  const row = document.querySelector('[data-terminal-tab-row]');
  assert.instanceOf(row, HTMLElement);
  return row;
}

function tabSurface(element: Element) {
  const style = getComputedStyle(element);
  return { background: style.backgroundColor, foreground: style.color };
}

function themeSurface(row: HTMLElement, surface: 'hover' | 'selected') {
  const probe = document.createElement('span');
  probe.style.backgroundColor = `var(--sidebar-${surface})`;
  probe.style.color = `var(--sidebar-${surface}-foreground)`;
  row.append(probe);
  onTestFinished(() => probe.remove());
  return tabSurface(probe);
}

function centerOf(element: Element) {
  const { left, top, width, height } = element.getBoundingClientRect();
  return { x: left + width / 2, y: top + height / 2 };
}

describe('TerminalTabStrip', () => {
  withAppStylesheet();

  test('a hovered session tab pairs the hover fill with its own foreground', async () => {
    renderStrip({ activeSessionId: 's2' });
    await commands.parkPointerOutsideViewport();
    const row = stripRow();
    row.style.setProperty('--sidebar-hover', 'rgb(20, 40, 60)');
    row.style.setProperty('--sidebar-hover-foreground', 'rgb(240, 220, 200)');
    const tab = page.getByRole('tab', { name: 'Terminal 1' });
    const expected = themeSurface(row, 'hover');
    expect(tabSurface(tab.element())).not.toEqual(expected);

    await tab.hover();

    await expect.poll(() => tabSurface(tab.element())).toEqual(expected);
  });

  test('the active session tab uses the selected surface at rest and when hovered', async () => {
    renderStrip({ activeSessionId: 's2' });
    await commands.parkPointerOutsideViewport();
    const row = stripRow();
    const tab = page.getByRole('tab', { name: 'Terminal 2' });
    const expected = themeSurface(row, 'selected');

    await expect.poll(() => tabSurface(tab.element())).toEqual(expected);

    await tab.hover();

    await expect.poll(() => tabSurface(tab.element())).toEqual(expected);
  });

  test('renders one tab per session inside a labeled tablist', () => {
    renderStrip();
    const tablist = screen.getByRole('tablist', { name: 'Terminal sessions' });
    const tabs = within(tablist).getAllByRole('tab');
    expect(tabs.map((tab) => tab.textContent)).toEqual(['Terminal 1', 'Terminal 2', 'Terminal 3']);
  });

  test('keeps accessible close controls outside the tablist ownership tree', () => {
    renderStrip();
    const tablist = screen.getByRole('tablist', { name: 'Terminal sessions' });

    expect(within(tablist).getAllByRole('tab')).toHaveLength(3);
    for (const label of ['Terminal 1', 'Terminal 2', 'Terminal 3']) {
      const closeButton = screen.getByRole('button', { name: `Close ${label}` });
      expect(tablist.contains(closeButton)).toBe(false);
    }
  });

  test('names the tablist for its own panel so two open panels are distinguishable', () => {
    renderStrip({ edge: 'right' });
    expect(screen.getByRole('tablist', { name: 'Agent chats' })).toBeTruthy();
    expect(screen.queryByRole('tablist', { name: 'Terminal sessions' })).toBeNull();

    cleanup();
    renderStrip({ edge: 'bottom' });
    expect(screen.getByRole('tablist', { name: 'Terminal sessions' })).toBeTruthy();
    expect(screen.queryByRole('tablist', { name: 'Agent chats' })).toBeNull();
  });

  test('keeps terminal identity when its panel occupies the right edge', () => {
    renderStrip({ edge: 'right', sessionKind: 'terminal' });

    expect(screen.getByRole('tablist', { name: 'Terminal sessions' })).toBeTruthy();
    expect(screen.queryByRole('tablist', { name: 'Agent chats' })).toBeNull();
  });

  test('hovering a tab surfaces the full (untruncated) title in a tooltip', async () => {
    const longTitle =
      'claude — refactor the terminal dock reveal affordance across every view kind';
    renderStrip({ sessions: [{ id: 's1', label: longTitle }], activeSessionId: 's1' });

    await commands.parkPointerOutsideViewport();
    await page.getByRole('tab', { name: longTitle }).hover();

    const tooltip = await screen.findByRole('tooltip');
    expect(tooltip.textContent).toContain(longTitle);
  });

  test('marks the active session as selected and leaves others unselected', () => {
    renderStrip({ activeSessionId: 's2' });
    expect(screen.getByRole('tab', { name: 'Terminal 2' }).getAttribute('aria-selected')).toBe(
      'true',
    );
    expect(screen.getByRole('tab', { name: 'Terminal 1' }).getAttribute('aria-selected')).toBe(
      'false',
    );
    expect(screen.getByRole('tab', { name: 'Terminal 3' }).getAttribute('aria-selected')).toBe(
      'false',
    );
  });

  test('scrolls the selected tab into view without changing tab order', () => {
    renderStrip({ activeSessionId: 's3', width: 305 });
    const tablist = screen.getByRole('tablist', { name: 'Terminal sessions' });
    const scroller = tablist.parentElement;
    assert.instanceOf(scroller, HTMLElement);
    const tabs = within(tablist).getAllByRole('tab');
    expect(tabs.map((tab) => tab.textContent)).toEqual(['Terminal 1', 'Terminal 2', 'Terminal 3']);
    const selected = within(tablist).getByRole('tab', { selected: true });
    const port = scroller.getBoundingClientRect();
    const selectedBox = selected.getBoundingClientRect();
    expect(scroller.scrollLeft).toBeGreaterThan(0);
    expect(selectedBox.left).toBeGreaterThanOrEqual(port.left - 1);
    expect(selectedBox.right).toBeLessThanOrEqual(port.right + 1);
  });

  test('is fully controlled: clicking a tab reports onSelect without changing its own selection', async () => {
    const { onSelect } = renderStrip({ activeSessionId: 's1' });

    await page.getByRole('tab', { name: 'Terminal 2' }).click();

    expect(onSelect).toHaveBeenCalledWith('s2');
    expect(screen.getByRole('tab', { name: 'Terminal 1' }).getAttribute('aria-selected')).toBe(
      'true',
    );
    expect(screen.getByRole('tab', { name: 'Terminal 2' }).getAttribute('aria-selected')).toBe(
      'false',
    );
  });

  test('reports onTabActivate with the session id on click, but not on arrow-key nav', async () => {
    const { onTabActivate } = renderStrip({ activeSessionId: 's1' });

    await page.getByRole('tab', { name: 'Terminal 2' }).click();
    expect(onTabActivate).toHaveBeenCalledWith('s2');

    onTabActivate.mockClear();
    act(() => screen.getByRole('tab', { name: 'Terminal 2' }).focus());
    await userEvent.keyboard('{ArrowRight}');
    expect(onTabActivate).not.toHaveBeenCalled();
  });

  test('renders the host-provided New button and forwards its clicks unchanged', async () => {
    const { onNewButtonClick, onSelect } = renderStrip();

    await page.getByRole('button', { name: 'New session' }).click();

    expect(onNewButtonClick).toHaveBeenCalledTimes(1);
    expect(onSelect).not.toHaveBeenCalled();
  });

  test('the New button hugs the last tab when the tabs fit, preceding the placement control', () => {
    renderStrip({ width: 520 });
    const tablist = screen.getByRole('tablist', { name: 'Terminal sessions' });
    const scroller = tablist.parentElement;
    assert.instanceOf(scroller, HTMLElement);
    expect(scroller.scrollWidth).toBe(scroller.clientWidth);
    const newButton = screen.getByRole('button', { name: 'New session' }).getBoundingClientRect();
    const last = within(tablist).getByRole('tab', { name: 'Terminal 3' }).getBoundingClientRect();
    const placement = screen
      .getByRole('button', { name: 'Move Terminal to right' })
      .getBoundingClientRect();
    expect(newButton.left).toBeGreaterThanOrEqual(last.right);
    expect(newButton.left - last.right).toBeLessThan(8);
    expect(newButton.right).toBeLessThan(placement.left);
  });

  test('trailing controls render at the far right, immediately left of the placement control', () => {
    renderStrip({ withTrailing: true });
    const trailing = screen
      .getByRole('button', { name: 'Reopen a past chat' })
      .getBoundingClientRect();
    const newButton = screen.getByRole('button', { name: 'New session' }).getBoundingClientRect();
    const placement = screen
      .getByRole('button', { name: 'Move Terminal to right' })
      .getBoundingClientRect();
    expect(newButton.right).toBeLessThan(trailing.left);
    expect(trailing.right).toBeLessThanOrEqual(placement.left);
    expect(placement.left - trailing.right).toBeLessThan(8);
  });

  test('neither strip offers an in-pane collapse control; the header buttons and shortcuts hide the panes', () => {
    renderStrip({ edge: 'bottom', sessionKind: 'terminal', withTrailing: true });
    expect(screen.queryByRole('button', { name: /^Collapse/ })).toBeNull();
    cleanup();
    renderStrip({ edge: 'right', sessionKind: 'agent', withTrailing: true });
    expect(screen.queryByRole('button', { name: /^Collapse/ })).toBeNull();
    const buttons = screen.getAllByRole('button');
    expect(buttons.at(-1)).toBe(screen.getByRole('button', { name: 'Reopen a past chat' }));
  });

  test('a tab close control reports onClose with that session id only', async () => {
    const { onClose, onSelect, onNewButtonClick } = renderStrip({ activeSessionId: 's1' });

    await page.getByRole('button', { name: 'Close Terminal 2' }).click();

    expect(onClose).toHaveBeenCalledTimes(1);
    expect(onClose).toHaveBeenCalledWith('s2');
    expect(onSelect).not.toHaveBeenCalled();
    expect(onNewButtonClick).not.toHaveBeenCalled();
  });

  test('the bottom Terminal context menu contains one placement action that moves it right', async () => {
    const { onPlacementChange } = renderStrip({ edge: 'bottom', sessionKind: 'terminal' });

    await page.getByRole('tab', { name: 'Terminal 1' }).click({ button: 'right' });

    const menu = await screen.findByRole('menu');
    const placementAction = within(menu).getByRole('menuitem', {
      name: 'Move to right panel',
    });
    expect(within(menu).getAllByRole('menuitem')).toHaveLength(1);

    expect(placementAction).toBeDefined();
    await page.getByRole('menuitem', { name: 'Move to right panel' }).click();

    expect(onPlacementChange).toHaveBeenCalledWith('right');
  });

  test('while a tab is being renamed, right-click and the context-menu keys in the field keep the native text menu and leave the rename open', async () => {
    const { onRename } = renderStrip({ edge: 'bottom', sessionKind: 'terminal' });
    await page.getByRole('tab', { name: 'Terminal 2' }).dblClick();
    const input = screen.getByRole('textbox', { name: 'Rename Terminal 2' });

    expect(fireEvent.contextMenu(input)).toBe(true);
    expect(fireEvent.keyDown(input, { key: 'F10', shiftKey: true })).toBe(true);
    expect(fireEvent.keyDown(input, { key: 'ContextMenu' })).toBe(true);

    expect(screen.queryByRole('menu')).toBeNull();
    expect(input).toBe(document.activeElement);
    expect(onRename).not.toHaveBeenCalled();

    await userEvent.keyboard('{Escape}');
    await page.getByRole('tab', { name: 'Terminal 1' }).click({ button: 'right' });
    expect(await screen.findByRole('menuitem', { name: 'Move to right panel' })).toBeDefined();
  });

  test('the right Terminal header has a named 24px dock control that moves it bottom', async () => {
    const { onPlacementChange } = renderStrip({ edge: 'right', sessionKind: 'terminal' });
    const dock = page.getByRole('button', { name: 'Move Terminal to bottom' });
    const dockButton = dock.element();

    expect(dockButton.getBoundingClientRect().width).toBe(24);
    expect(dockButton.getBoundingClientRect().height).toBe(24);
    await userEvent.tab();
    act(() => dockButton.focus());
    expect(dockButton.matches(':focus-visible')).toBe(true);
    expect(getComputedStyle(dockButton).boxShadow).not.toBe('none');

    await dock.click();

    expect(onPlacementChange).toHaveBeenCalledWith('bottom');
  });

  test('the bottom Terminal header has a named 24px dock control that moves it right', async () => {
    const { onPlacementChange } = renderStrip({ edge: 'bottom', sessionKind: 'terminal' });
    const dock = page.getByRole('button', { name: 'Move Terminal to right' });
    const dockButton = dock.element();

    expect(dockButton.getBoundingClientRect().width).toBe(24);
    expect(dockButton.getBoundingClientRect().height).toBe(24);
    await userEvent.tab();
    act(() => dockButton.focus());
    expect(dockButton.matches(':focus-visible')).toBe(true);
    expect(getComputedStyle(dockButton).boxShadow).not.toBe('none');

    await dock.click();

    expect(onPlacementChange).toHaveBeenCalledWith('right');
  });

  test('the agent strip keeps independent names and controls without Terminal placement actions', () => {
    renderStrip({ edge: 'right', sessionKind: 'agent' });

    expect(screen.getByRole('tablist', { name: 'Agent chats' })).toBeDefined();
    expect(screen.queryByRole('button', { name: /Move Terminal/ })).toBeNull();

    fireEvent.contextMenu(screen.getByRole('tablist', { name: 'Agent chats' }));
    expect(screen.queryByRole('menu')).toBeNull();
  });

  test('no drag-to-dock grip is rendered (dragging was removed)', () => {
    renderStrip();
    expect(screen.queryByRole('button', { name: 'Drag to dock the terminal' })).toBeNull();
  });

  test('every strip-owned icon-only control exposes an accessible name', () => {
    renderStrip();
    expect(screen.getByRole('button', { name: 'Move Terminal to right' })).toBeDefined();
    for (const label of ['Terminal 1', 'Terminal 2', 'Terminal 3']) {
      expect(screen.getByRole('button', { name: `Close ${label}` })).toBeDefined();
    }
  });

  test('window mode marks the bar as the draggable macOS title region; dock mode does not', () => {
    renderStrip({ draggable: true });
    expect(document.querySelector('[data-electron-drag]')).not.toBeNull();
    expect(screen.getByRole('button', { name: 'New session' })).toBeDefined();
    cleanup();
    renderStrip();
    expect(document.querySelector('[data-electron-drag]')).toBeNull();
  });

  test('window mode keeps the tab controls interactive (no-drag opt-out works)', async () => {
    const { onNewButtonClick, onClose } = renderStrip({ activeSessionId: 's1', draggable: true });

    await page.getByRole('button', { name: 'New session' }).click();
    await page.getByRole('button', { name: 'Close Terminal 1' }).click();

    expect(onNewButtonClick).toHaveBeenCalledTimes(1);
    expect(onClose).toHaveBeenCalledWith('s1');
  });

  test('double-clicking a tab opens an inline rename input, prefilled and focused', async () => {
    renderStrip({ activeSessionId: 's2' });

    await page.getByRole('tab', { name: 'Terminal 2' }).dblClick();

    const input = screen.getByRole('textbox', { name: 'Rename Terminal 2' });
    expect(input).toBe(document.activeElement);
    expect((input as HTMLInputElement).value).toBe('Terminal 2');
    expect(screen.getByRole('tab', { name: 'Terminal 2' })).toBeDefined();
    expect(screen.getByRole('tab', { name: 'Terminal 1' })).toBeDefined();
    expect(input.closest('[role="tab"]')).toBeNull();
    expect(screen.getByRole('tablist', { name: 'Terminal sessions' }).contains(input)).toBe(false);
  });

  test('double-click that opens rename fires onTabActivate at most once (second click suppressed)', async () => {
    const { onTabActivate } = renderStrip({ activeSessionId: 's1' });

    await page.getByRole('tab', { name: 'Terminal 2' }).dblClick();

    expect(onTabActivate).toHaveBeenCalledTimes(1);
    expect(onTabActivate).toHaveBeenCalledWith('s2');
    expect(screen.getByRole('textbox', { name: 'Rename Terminal 2' })).toBe(document.activeElement);
  });

  test('F2 on a focused tab trigger opens the rename input (keyboard entry)', async () => {
    renderStrip({ activeSessionId: 's1' });
    const tab = screen.getByRole('tab', { name: 'Terminal 1' });
    act(() => tab.focus());

    await userEvent.keyboard('{F2}');

    expect(screen.getByRole('textbox', { name: 'Rename Terminal 1' })).toBe(document.activeElement);
  });

  test('Enter commits the trimmed new name via onRename and exits rename mode', async () => {
    const { onRename } = renderStrip({ activeSessionId: 's2' });

    await page.getByRole('tab', { name: 'Terminal 2' }).dblClick();
    const input = screen.getByRole('textbox', { name: 'Rename Terminal 2' });
    await userEvent.fill(input, '  build  ');
    await userEvent.keyboard('{Enter}');

    expect(onRename).toHaveBeenCalledTimes(1);
    expect(onRename).toHaveBeenCalledWith('s2', 'build');
    expect(screen.queryByRole('textbox', { name: /Rename/ })).toBeNull();
    expect(screen.getByRole('tab', { name: 'Terminal 2' })).toBeDefined();
  });

  test('blurring the rename input commits the value', async () => {
    const { onRename } = renderStrip({ activeSessionId: 's2' });

    await page.getByRole('tab', { name: 'Terminal 2' }).dblClick();
    const input = screen.getByRole('textbox', { name: 'Rename Terminal 2' });
    await userEvent.fill(input, 'logs');
    await page.getByRole('button', { name: 'New session' }).click();

    expect(onRename).toHaveBeenCalledWith('s2', 'logs');
  });

  test('Escape cancels without committing and restores the tab trigger', async () => {
    const { onRename } = renderStrip({ activeSessionId: 's2' });

    await page.getByRole('tab', { name: 'Terminal 2' }).dblClick();
    const input = screen.getByRole('textbox', { name: 'Rename Terminal 2' });
    await userEvent.fill(input, 'discard-me');
    await userEvent.keyboard('{Escape}');

    expect(onRename).not.toHaveBeenCalled();
    expect(screen.queryByRole('textbox', { name: /Rename/ })).toBeNull();
    expect(screen.getByRole('tab', { name: 'Terminal 2' })).toBeDefined();
  });

  test('an empty commit clears the custom label (onRename with empty string)', async () => {
    const { onRename } = renderStrip({
      activeSessionId: 's2',
      sessions: [{ id: 's2', label: 'my build' }],
    });

    await page.getByRole('tab', { name: 'my build' }).dblClick();
    const input = screen.getByRole('textbox', { name: 'Rename my build' });
    await userEvent.fill(input, '');
    await userEvent.keyboard('{Enter}');

    expect(onRename).toHaveBeenCalledWith('s2', '');
  });

  test('a whitespace-only commit trims to empty and clears the custom label', async () => {
    const { onRename } = renderStrip({
      activeSessionId: 's2',
      sessions: [{ id: 's2', label: 'my build' }],
    });

    await page.getByRole('tab', { name: 'my build' }).dblClick();
    const input = screen.getByRole('textbox', { name: 'Rename my build' });
    await userEvent.fill(input, '   ');
    await userEvent.keyboard('{Enter}');

    expect(onRename).toHaveBeenCalledWith('s2', '');
  });

  test('a tab that disappears mid-rename auto-cancels the input', async () => {
    const { rerender } = renderStrip({ activeSessionId: 's3' });

    await page.getByRole('tab', { name: 'Terminal 3' }).dblClick();
    expect(screen.getByRole('textbox', { name: 'Rename Terminal 3' })).toBeDefined();

    rerender(
      <TooltipProvider>
        <TerminalTabStrip
          sessions={[
            { id: 's1', label: 'Terminal 1' },
            { id: 's2', label: 'Terminal 2' },
          ]}
          sessionKind="terminal"
          activeSessionId="s1"
          onSelect={() => {}}
          newButton={stubNewButton(() => {})}
          onClose={() => {}}
          onRename={() => {}}
          edge="bottom"
        />
      </TooltipProvider>,
    );

    expect(screen.queryByRole('textbox', { name: /Rename/ })).toBeNull();
  });

  test('without an onRename handler the rename affordance is inert', async () => {
    renderStrip({ activeSessionId: 's2', renameDisabled: true });

    await page.getByRole('tab', { name: 'Terminal 2' }).dblClick();

    expect(screen.queryByRole('textbox', { name: /Rename/ })).toBeNull();
    expect(screen.getByRole('tab', { name: 'Terminal 2' })).toBeDefined();
  });

  test('dragging a tab reports the new order while all sessions remain tabs', async () => {
    const { onReorder, onDragActiveChange } = renderStrip({ reorder: true });
    const tablist = screen.getByRole('tablist', { name: 'Terminal sessions' });
    const tabs = within(tablist).getAllByRole('tab');
    expect(tabs).toHaveLength(3);
    expect(within(tablist).queryAllByRole('button', { name: /^Terminal/ })).toHaveLength(0);

    const start = centerOf(within(tablist).getByRole('tab', { name: 'Terminal 1' }));
    const end = centerOf(within(tablist).getByRole('tab', { name: 'Terminal 3' }));
    onTestFinished(async () => {
      await userEvent.pointer({ keys: '[/MouseLeft]' });
    });
    await userEvent.pointer([
      { keys: '[MouseLeft>]', coords: start },
      { coords: { x: start.x + 16, y: start.y } },
    ]);
    await expect.poll(() => onDragActiveChange.mock.lastCall).toEqual([true]);
    const destination = within(tablist).getByRole('tab', { name: 'Terminal 3' });
    await userEvent.pointer({ coords: end });
    await expect.poll(() => centerOf(destination).x).toBeLessThan(end.x);
    await userEvent.pointer({ keys: '[/MouseLeft]' });

    expect(onReorder).toHaveBeenCalledExactlyOnceWith(['s2', 's3', 's1']);
    expect(within(tablist).getAllByRole('tab')).toEqual(tabs);
  });
});

describe('TerminalTabStrip as a card top bar', () => {
  withAppStylesheet();

  test('a docked strip is a 44px top bar with no hairline, matching the tab row', () => {
    renderStrip({ edge: 'right', sessionKind: 'agent' });
    const row = stripRow();
    expect(row.getBoundingClientRect().height).toBe(44);
    expect(getComputedStyle(row).boxShadow).toBe('none');
    expect(getComputedStyle(row).getPropertyValue('-webkit-app-region')).toBe('none');
    expect(row.hasAttribute('data-electron-drag')).toBe(false);
  });

  test('the detached terminal window keeps its 62px title strip', () => {
    renderStrip({ edge: 'bottom', sessionKind: 'terminal', draggable: true });
    const row = stripRow();
    expect(row.getBoundingClientRect().height).toBe(62);
    expect(getComputedStyle(row).getPropertyValue('-webkit-app-region')).toBe('drag');
  });

  test('on desktop the docked strip opts its empty space into the window drag region while every control opts out', () => {
    vi.stubGlobal('okDesktop', { config: { mode: 'editor' } });
    onTestFinished(() => {
      vi.unstubAllGlobals();
    });
    renderStrip({ edge: 'bottom', sessionKind: 'terminal', withTrailing: true });
    const row = stripRow();
    expect(row.hasAttribute('data-electron-drag')).toBe(true);
    expect(getComputedStyle(row).getPropertyValue('-webkit-app-region')).toBe('drag');
    expect(row.getBoundingClientRect().height).toBe(44);
    for (const control of [
      screen.getByRole('button', { name: 'Move Terminal to right' }),
      screen.getByRole('button', { name: 'Reopen a past chat' }),
      screen.getByRole('tab', { name: 'Terminal 1' }),
      screen.getByRole('button', { name: 'New session' }),
      screen.getByRole('button', { name: 'Close Terminal 1' }),
    ]) {
      let region: Element = control;
      while (
        region !== row &&
        getComputedStyle(region).getPropertyValue('-webkit-app-region') !== 'no-drag'
      ) {
        assert.instanceOf(region.parentElement, HTMLElement);
        region = region.parentElement;
      }
      expect(region).not.toBe(row);
    }
  });
});
