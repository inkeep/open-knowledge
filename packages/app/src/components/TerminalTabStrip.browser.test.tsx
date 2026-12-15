import { cleanup, screen } from '@testing-library/react';
import { useEffect } from 'react';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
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
