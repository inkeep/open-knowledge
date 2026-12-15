import type { OkDesktopBridge } from '@inkeep/openknowledge-core/desktop-bridge';
import { useState } from 'react';
import { afterEach, describe, expect, test } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { trackedTerminalPaneAnswers } from '@/cloud-web/desktop-window/terminal-pane-answers.test-helper';
import { installDesktop, uninstallDesktop } from '@/components/CloudFolderBadge.test-helper';
import { PaneCard } from '@/components/ui/pane-card';
import { TooltipProvider } from '@/components/ui/tooltip';
import { dockPaneMinExtent } from '@/lib/dock-layout';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import type { TerminalLaunchIntent } from './handoff/terminal-launch-events';
import { SessionsHost } from './SessionsHost';

type Terminal = OkDesktopBridge['terminal'];

const TERMINAL_MIN = dockPaneMinExtent('terminal');
const BOTTOM_DOCK_WIDTH = 1000;
const FULL_HEIGHT = 760;
const PROMPT_AND_OUTPUT = ['$ ls', 'notes.md  drafts', '$'];

afterEach(() => {
  uninstallDesktop();
});

interface PaneSize {
  readonly width: number;
  readonly height: number;
}

function TerminalPane({
  bridge,
  size,
  launch,
  installedClis,
}: {
  readonly bridge: OkDesktopBridge;
  readonly size: PaneSize;
  readonly launch: TerminalLaunchIntent | null;
  readonly installedClis: Record<string, boolean>;
}) {
  const [container, setContainer] = useState<HTMLDivElement | null>(null);
  return (
    <TooltipProvider>
      <PaneCard pane="terminal" style={size}>
        <div ref={setContainer} className="flex min-h-0 flex-1 flex-col overflow-hidden" />
      </PaneCard>
      <SessionsHost
        surface="terminal-dock"
        bridge={bridge}
        terminalCapable
        visible
        onVisibleChange={() => {}}
        installedClis={installedClis}
        launch={launch}
        container={container}
        isShowing={container != null}
        onRequestEditorFocus={() => {}}
      />
    </TooltipProvider>
  );
}

function echoingShell(): Partial<Terminal> {
  const listeners = new Set<(data: { ptyId: string; data: string }) => void>();
  return {
    input: (ptyId, data) => {
      const echoed = data === '\r' ? '\r\nnotes.md  drafts\r\n$ ' : data;
      for (const listener of listeners) listener({ ptyId, data: echoed });
    },
    onData: (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
}

async function openFolderlessCloudTerminal(
  size: PaneSize,
  { agent = false }: { readonly agent?: boolean } = {},
): Promise<HTMLElement> {
  await page.viewport(1280, 800);
  installDesktop(null);
  const desktop = window.okDesktop;
  if (desktop === undefined) throw new Error('the desktop fixture was not installed');
  const { terminal } = trackedTerminalPaneAnswers(agent ? { clis: true } : {});
  const bridge = {
    ...desktop,
    config: { ...desktop.config, e2eSmoke: true },
    terminal: { ...terminal, ...echoingShell() },
    shell: { openExternal: async () => {} },
    editor: { notifyViewMenuStateChanged: () => {} },
    getPathForFile: () => null,
  } as unknown as OkDesktopBridge;
  renderWithI18n(
    <TerminalPane
      bridge={bridge}
      size={size}
      launch={agent ? { prompt: null, cli: 'claude', nonce: 1 } : null}
      installedClis={agent ? { claude: true } : {}}
    />,
  );
  await expect
    .element(
      page
        .elementLocator(document.body)
        .locator('[data-terminal-session] [data-terminal-status="running"]'),
    )
    .toBeInTheDocument();
  const panel = runningPanel();
  if (panel === undefined) throw new Error('no terminal panel is running');
  if (agent) {
    await expect
      .element(page.elementLocator(panel).getByTestId('terminal-connection-check-failed-banner'))
      .toBeInTheDocument();
  }
  await expect.element(page.elementLocator(panel).locator('.xterm-rows')).toHaveTextContent('$');
  return panel;
}

function runningPanel(): HTMLElement | undefined {
  return [...document.querySelectorAll<HTMLElement>('[data-terminal-session]')].find(
    (panel) =>
      panel.querySelector<HTMLElement>('[data-terminal-status]')?.dataset.terminalStatus ===
      'running',
  );
}

function dropAFileOn(panel: HTMLElement): void {
  const target = panel.querySelector('[data-terminal-status]');
  if (target === null) throw new Error('the terminal left its panel');
  const dataTransfer = new DataTransfer();
  dataTransfer.items.add(new File(['x'], 'notes.md', { type: 'text/markdown' }));
  target.dispatchEvent(new DragEvent('drop', { dataTransfer, bubbles: true, cancelable: true }));
}

function scrollportOf(el: Element): HTMLElement {
  for (let node = el.parentElement; node !== null; node = node.parentElement) {
    const { overflowY } = getComputedStyle(node);
    if (overflowY === 'auto' || overflowY === 'scroll') return node;
  }
  throw new Error('the control is not inside a scrolling banner stack');
}

function shownWhole(control: Element): boolean {
  if (!seenByPerson(control)) return false;
  const box = control.getBoundingClientRect();
  for (const bounds of [paneBox(), scrollportOf(control).getBoundingClientRect()]) {
    if (!liesWithin(box, bounds)) return false;
    if (box.left < bounds.left - 0.5 || box.right > bounds.right + 0.5) return false;
  }
  const middle = box.top + box.height / 2;
  return [box.left + 1, box.right - 1].every((x) => {
    const hit = document.elementFromPoint(x, middle);
    return hit !== null && (hit === control || control.contains(hit));
  });
}

function fadedMaskStopsOver(control: Element): string[] {
  const mask = getComputedStyle(scrollportOf(control)).maskImage;
  return [...mask.matchAll(/rgba\(0, 0, 0, ([\d.]+)\)/g)].map(([stop]) => stop);
}

function terminalAreaOf(panel: HTMLElement): HTMLElement {
  const area = panel.querySelector<HTMLElement>('[data-terminal-status]')?.parentElement;
  if (area == null) throw new Error('the terminal left its panel');
  return area;
}

function paneBox(): DOMRect {
  const pane = document.querySelector('[data-slot="pane-card"]');
  if (pane === null) throw new Error('the pane is not mounted');
  return pane.getBoundingClientRect();
}

function liesWithin(inner: DOMRect, outer: DOMRect): boolean {
  return inner.top >= outer.top - 0.5 && inner.bottom <= outer.bottom + 0.5;
}

function paintedAt(el: Element, box: DOMRect): boolean {
  const hit = document.elementFromPoint(
    box.left + Math.min(4, box.width / 2),
    box.top + box.height / 2,
  );
  if (hit === null) return false;
  const layer = el.closest('.xterm-screen') ?? el;
  return hit === el || el.contains(hit) || layer.contains(hit);
}

function seenByPerson(el: Element): boolean {
  const box = el.getBoundingClientRect();
  if (box.width === 0 || box.height === 0) return false;
  return liesWithin(box, paneBox()) && paintedAt(el, box);
}

function rowsSeenIn(panel: HTMLElement): string[] {
  const area = terminalAreaOf(panel).getBoundingClientRect();
  return [...panel.querySelectorAll<HTMLElement>('.xterm-rows > div')]
    .filter((row) => seenByPerson(row) && liesWithin(row.getBoundingClientRect(), area))
    .map((row) => row.textContent?.trimEnd() ?? '');
}

function lastRowsSeenIn(panel: HTMLElement): string[] {
  return rowsSeenIn(panel)
    .filter((row) => row !== '')
    .slice(-PROMPT_AND_OUTPUT.length);
}

function scrolledAncestorsOf(el: Element): string[] {
  const scrolled: string[] = [];
  for (let node = el.parentElement; node !== null; node = node.parentElement) {
    if (node.scrollTop !== 0) scrolled.push(`<${node.tagName.toLowerCase()}> ${node.scrollTop}`);
  }
  return scrolled;
}

function scrolledAboveTheBannerStack(panel: HTMLElement): string[] {
  return scrolledAncestorsOf(terminalAreaOf(panel));
}

async function focusedTerminalInput(panel: HTMLElement): Promise<void> {
  await expect
    .poll(() => document.activeElement?.getAttribute('aria-label'))
    .toBe('Terminal input');
  expect(panel.contains(document.activeElement)).toBe(true);
}

describe('a shell terminal at the bottom dock minimum height', () => {
  const size = { width: BOTTOM_DOCK_WIDTH, height: TERMINAL_MIN.height };

  test('keeps its prompt row in view', async () => {
    const panel = await openFolderlessCloudTerminal(size);

    expect(rowsSeenIn(panel)).toContain('$');
  });

  test('shows what the person types without scrolling anything above the banner stack', async () => {
    const panel = await openFolderlessCloudTerminal(size);
    await focusedTerminalInput(panel);

    await userEvent.keyboard('ls');

    await expect.poll(() => rowsSeenIn(panel)).toContain('$ ls');
    expect(scrolledAboveTheBannerStack(panel)).toEqual([]);

    await userEvent.keyboard('{Enter}');

    await expect.poll(() => lastRowsSeenIn(panel)).toEqual(PROMPT_AND_OUTPUT);
    expect(scrolledAboveTheBannerStack(panel)).toEqual([]);
  });
});

describe('an agent terminal with its connection banner at the bottom dock minimum height', () => {
  const size = { width: BOTTOM_DOCK_WIDTH, height: TERMINAL_MIN.height };

  test('shows the connection banner with terminal rows still in view', async () => {
    const panel = await openFolderlessCloudTerminal(size, { agent: true });
    const banner = page
      .elementLocator(panel)
      .getByTestId('terminal-connection-check-failed-banner')
      .element();

    expect(seenByPerson(banner)).toBe(true);
    expect(rowsSeenIn(panel).length).toBeGreaterThan(0);
    expect(scrolledAboveTheBannerStack(panel)).toEqual([]);
  });

  test('a banner below it can be scrolled into view and dismissed while terminal rows stay in view', async () => {
    const panel = await openFolderlessCloudTerminal(size, { agent: true });
    dropAFileOn(panel);
    const notice = page.elementLocator(panel).getByTestId('terminal-path-drop-notice-banner');
    await expect.element(notice).toBeInTheDocument();
    const dismiss = notice.getByRole('button', { name: 'Dismiss' }).element();

    expect(rowsSeenIn(panel).length).toBeGreaterThan(0);
    await expect.poll(() => fadedMaskStopsOver(dismiss)).not.toEqual([]);
    await userEvent.wheel(
      page.elementLocator(panel).getByTestId('terminal-connection-check-failed-banner'),
      { delta: { y: 200 } },
    );
    await expect.poll(() => shownWhole(dismiss)).toBe(true);
    await expect.poll(() => fadedMaskStopsOver(dismiss)).toEqual([]);
    expect(rowsSeenIn(panel).length).toBeGreaterThan(0);
    expect(scrolledAboveTheBannerStack(panel)).toEqual([]);

    await userEvent.click(dismiss);

    await expect.element(notice).not.toBeInTheDocument();
  });
});

test('at the right dock minimum width and full height the terminal shows a prompt and its output', async () => {
  const panel = await openFolderlessCloudTerminal({
    width: TERMINAL_MIN.width,
    height: FULL_HEIGHT,
  });
  await focusedTerminalInput(panel);

  await userEvent.keyboard('ls');
  await userEvent.keyboard('{Enter}');

  await expect.poll(() => lastRowsSeenIn(panel)).toEqual(PROMPT_AND_OUTPUT);
  expect(scrolledAboveTheBannerStack(panel)).toEqual([]);
});
