import type { OkDesktopBridge, OkPtyListEntry } from '@inkeep/openknowledge-core/desktop-bridge';
import { act } from '@testing-library/react';
import { useState } from 'react';
import { afterEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { trackedTerminalPaneAnswers } from '@/cloud-web/desktop-window/terminal-pane-answers.test-helper';
import { installDesktop, uninstallDesktop } from '@/components/CloudFolderBadge.test-helper';
import { BaseToaster } from '@/components/ui/base-toast';
import { PaneCard } from '@/components/ui/pane-card';
import { TooltipProvider } from '@/components/ui/tooltip';
import { toast } from '@/lib/toast';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';

class MockWebglAddon {
  dispose() {}
}
vi.doMock('@xterm/addon-webgl', async (importOriginal) => {
  const actualWebgl = await importOriginal<object>();
  return { ...actualWebgl, WebglAddon: MockWebglAddon };
});
const { SessionsHost } = await import('./SessionsHost');

type Terminal = OkDesktopBridge['terminal'];

afterEach(() => {
  uninstallDesktop();
});

function TerminalPane({
  bridge,
  agent,
}: {
  readonly bridge: OkDesktopBridge;
  readonly agent: boolean;
}) {
  const [container, setContainer] = useState<HTMLDivElement | null>(null);
  return (
    <TooltipProvider>
      <PaneCard pane="terminal" style={{ width: 1000, height: 600 }}>
        <div ref={setContainer} className="flex min-h-0 flex-1 flex-col overflow-hidden" />
      </PaneCard>
      <SessionsHost
        surface="terminal-dock"
        bridge={bridge}
        terminalCapable
        visible
        onVisibleChange={() => {}}
        installedClis={agent ? { claude: true } : {}}
        launch={agent ? { prompt: null, cli: 'claude', nonce: 1 } : null}
        container={container}
        isShowing={container != null}
        onRequestEditorFocus={() => {}}
      />
      <BaseToaster />
    </TooltipProvider>
  );
}

function recordingShell(
  ptyInput: string[],
  exitListeners: Set<Parameters<Terminal['onExit']>[0]>,
): Partial<Terminal> {
  const listeners = new Set<(data: { ptyId: string; data: string }) => void>();
  return {
    input: (ptyId, data) => {
      ptyInput.push(data);
      for (const listener of listeners) listener({ ptyId, data: data === '\r' ? '\r\n$ ' : '' });
    },
    onData: (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    onExit: (listener) => {
      exitListeners.add(listener);
      return () => {
        exitListeners.delete(listener);
      };
    },
  };
}

const RESTORED_CLAUDE_TAB: OkPtyListEntry = {
  ptyId: 'restored-1',
  customLabel: null,
  ordinal: 1,
  folder: '/brain',
  cwd: '/brain/drafts',
  launch: { kind: 'cli', cli: 'claude' },
  rerunOffered: true,
};

async function openFocusedTerminal(
  screenReader: boolean,
  agent: boolean,
  failRestart = false,
  { holdRelaunch = false, restoredAgentOffer = false } = {},
) {
  await page.viewport(1280, 800);
  installDesktop(null);
  const desktop = window.okDesktop;
  if (desktop === undefined) throw new Error('the desktop fixture was not installed');
  const ptyInput: string[] = [];
  const exitListeners = new Set<Parameters<Terminal['onExit']>[0]>();
  const tracked = trackedTerminalPaneAnswers({
    clis: agent || restoredAgentOffer,
    survivors: restoredAgentOffer ? [RESTORED_CLAUDE_TAB] : undefined,
  });
  const { requests } = tracked;
  const heldRelaunches: (() => void)[] = [];
  onTestFinished(() => {
    for (const release of heldRelaunches) release();
  });
  const terminal: Terminal = failRestart
    ? {
        ...tracked.terminal,
        create: async (request) => {
          if (!restoredAgentOffer && requests.create.length === 0) {
            return tracked.terminal.create(request);
          }
          if (holdRelaunch) {
            const released = Promise.withResolvers<void>();
            heldRelaunches.push(released.resolve);
            await released.promise;
          }
          return { ok: false, reason: 'agent-folder-unavailable' };
        },
      }
    : tracked.terminal;
  const bridge = {
    ...desktop,
    config: { ...desktop.config, e2eSmoke: false },
    accessibility: {
      isScreenReaderActive: () => screenReader,
      onScreenReaderChanged: () => () => {},
    },
    terminal: { ...terminal, ...recordingShell(ptyInput, exitListeners) },
    shell: { openExternal: async () => {} },
    editor: { notifyViewMenuStateChanged: () => {} },
    getPathForFile: () => null,
  } as unknown as OkDesktopBridge;
  renderWithI18n(<TerminalPane bridge={bridge} agent={agent} />);
  const body = page.elementLocator(document.body);
  const running = body.locator('[data-terminal-session] [data-terminal-status="running"]');
  await expect.element(running).toBeInTheDocument();
  const session = running.element().closest<HTMLElement>('[data-terminal-session]');
  if (session === null) throw new Error('the running terminal is not inside a terminal session');
  const sessionLocator = page.elementLocator(session);
  const banner = sessionLocator.getByTestId('terminal-connection-check-failed-banner');
  if (agent) await expect.element(banner).toBeVisible();
  const input = sessionLocator.locator('.xterm-helper-textarea');
  await userEvent.click(sessionLocator.locator('.xterm-screen'));
  await expect.element(input).toHaveFocus();
  expect(session.querySelector('.xterm-accessibility-tree') !== null).toBe(screenReader);
  ptyInput.length = 0;
  const exitShell = () => {
    const ptyId = `pane-terminal-${requests.create.length}`;
    for (const listener of exitListeners) listener({ ptyId, exitCode: 0, signal: null });
  };
  const failHeldRelaunch = () => {
    const release = heldRelaunches.shift();
    if (release === undefined) throw new Error('no relaunch is waiting to start');
    release();
  };
  return {
    body,
    banner,
    session,
    sessionLocator,
    input,
    ptyInput,
    exitShell,
    heldRelaunches: () => heldRelaunches.length,
    failHeldRelaunch,
  };
}

function dropAFileOn(session: HTMLElement) {
  const target = session.querySelector('[data-terminal-status]');
  if (target === null) throw new Error('the terminal left its session');
  const dataTransfer = new DataTransfer();
  dataTransfer.items.add(new File(['x'], 'notes.md', { type: 'text/markdown' }));
  target.dispatchEvent(new DragEvent('drop', { dataTransfer, bubbles: true, cancelable: true }));
}

async function moveFocusOutOfTerminal() {
  await userEvent.keyboard('{F6}');
}

async function moveFocusBackToTerminal() {
  await userEvent.keyboard('{Shift>}{F6}{/Shift}');
}

describe.for([
  { mode: 'screen-reader mode off', screenReader: false },
  { mode: 'screen-reader mode on', screenReader: true },
])('keyboard reach of a shown terminal session, $mode', ({ screenReader }) => {
  test('a keyboard user reaches the banner action from the focused terminal and comes back, with the terminal still shown and the shell given none of those keys', async () => {
    const { banner, session, input, ptyInput } = await openFocusedTerminal(screenReader, true);

    await moveFocusOutOfTerminal();
    await expect.element(banner.getByRole('button', { name: 'Try again' })).toHaveFocus();
    await expect.element(banner).toBeVisible();
    await expect.element(page.elementLocator(session)).toBeVisible();

    await moveFocusBackToTerminal();
    await expect.element(input).toHaveFocus();
    expect(ptyInput).toEqual([]);
  });

  test('once out of the focused terminal, the tab strip is reachable by Tab order without passing back through the terminal', async () => {
    const { body, input } = await openFocusedTerminal(screenReader, true);
    const inputEl = input.element();
    const tabStripTabs = body.getByRole('tab');
    await expect.element(tabStripTabs.first()).toBeInTheDocument();

    await moveFocusOutOfTerminal();
    let reachedTab = false;
    for (let step = 0; step < 12 && !reachedTab; step++) {
      await userEvent.keyboard('{Shift>}{Tab}{/Shift}');
      expect(document.activeElement).not.toBe(inputEl);
      reachedTab = document.activeElement?.closest('[role="tab"]') != null;
    }
    expect(reachedTab).toBe(true);
  });

  test('after the shell exits, a keyboard user reaches Restart terminal from the focused terminal and comes back', async () => {
    const { body, sessionLocator, input, exitShell } = await openFocusedTerminal(
      screenReader,
      true,
    );
    exitShell();
    const restart = body.getByRole('button', { name: 'Restart terminal' });
    await expect.element(restart).toBeVisible();
    await expect.element(input).toHaveFocus();

    await moveFocusOutOfTerminal();
    await expect.element(restart).toHaveFocus();
    await expect.element(sessionLocator).toBeVisible();

    await moveFocusBackToTerminal();
    await expect.element(input).toHaveFocus();
  });

  test('keys the terminal does not claim for moving focus still reach the shell and leave focus in the terminal', async () => {
    const { input, ptyInput } = await openFocusedTerminal(screenReader, true);

    await userEvent.keyboard('{Tab}');
    await userEvent.keyboard('{Shift>}{Tab}{/Shift}');
    await userEvent.keyboard('{Escape}');

    await expect.poll(() => ptyInput).toEqual(['\t', '\x1b[Z', '\x1b']);
    await expect.element(input).toHaveFocus();
  });
  test("with a notification showing, F6 from the terminal's controls moves on to Notifications, while Shift+F6 still brings focus back to the terminal", async () => {
    const { banner, input, ptyInput } = await openFocusedTerminal(screenReader, true);
    act(() => {
      toast.show({ title: 'Could not open the link', lifetime: { kind: 'until-closed' } });
    });
    const notifications = page.getByRole('region', { name: 'Notifications', exact: true });
    await expect
      .element(notifications.getByRole('dialog', { name: 'Could not open the link' }))
      .toBeVisible();
    await expect.element(input).toHaveFocus();
    const tryAgain = banner.getByRole('button', { name: 'Try again' });

    await moveFocusOutOfTerminal();
    await expect.element(tryAgain).toHaveFocus();
    await moveFocusBackToTerminal();
    await expect.element(input).toHaveFocus();

    await moveFocusOutOfTerminal();
    await expect.element(tryAgain).toHaveFocus();
    await userEvent.keyboard('{F6}');
    expect(notifications.element().contains(document.activeElement)).toBe(true);
    expect(ptyInput).toEqual([]);

    await userEvent.keyboard('{Shift>}{Tab}{/Shift}');
    await expect.element(tryAgain).toHaveFocus();
  });

  test('when a restart pressed from the keyboard fails to start, focus lands on the new Try again', async () => {
    const { body, exitShell } = await openFocusedTerminal(screenReader, false, true);
    exitShell();
    const restart = body.getByRole('button', { name: 'Restart terminal' });
    await expect.element(restart).toBeVisible();

    await moveFocusOutOfTerminal();
    await expect.element(restart).toHaveFocus();
    await userEvent.keyboard('{Enter}');

    const tryAgain = body.getByRole('button', { name: 'Try again' });
    await expect.element(tryAgain).toBeVisible();
    await expect.element(tryAgain).toHaveFocus();
  });

  test('when Run again pressed from the keyboard fails to start, focus lands on the new Try again', async () => {
    const { body, session, sessionLocator, heldRelaunches, failHeldRelaunch } =
      await openFocusedTerminal(screenReader, false, true, {
        holdRelaunch: true,
        restoredAgentOffer: true,
      });
    const offer = sessionLocator.getByTestId('terminal-rerun-notice-banner');
    await expect.element(offer).toBeVisible();

    await moveFocusOutOfTerminal();
    await expect.element(offer.getByRole('button', { name: 'Run again' })).toHaveFocus();
    await userEvent.keyboard('{Enter}');
    await expect.poll(heldRelaunches).toBe(1);
    const active = document.activeElement;
    expect(active === document.body || session.contains(active)).toBe(true);

    failHeldRelaunch();
    const tryAgain = body.getByRole('button', { name: 'Try again' });
    await expect.element(tryAgain).toBeVisible();
    await expect.element(tryAgain).toHaveFocus();
  });

  test('when focus moves out of the terminal while a keyboard restart is still starting, a failed start leaves focus where it was moved', async () => {
    const { body, exitShell, heldRelaunches, failHeldRelaunch } = await openFocusedTerminal(
      screenReader,
      false,
      true,
      { holdRelaunch: true },
    );
    renderWithI18n(<input aria-label="Note title" />);
    const elsewhere = page.getByRole('textbox', { name: 'Note title' });
    exitShell();
    const restart = body.getByRole('button', { name: 'Restart terminal' });
    await expect.element(restart).toBeVisible();

    await moveFocusOutOfTerminal();
    await expect.element(restart).toHaveFocus();
    await userEvent.keyboard('{Enter}');
    await expect.poll(heldRelaunches).toBe(1);
    await userEvent.click(elsewhere);
    await expect.element(elsewhere).toHaveFocus();

    failHeldRelaunch();
    await expect.element(body.getByRole('button', { name: 'Try again' })).toBeVisible();
    await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
    expect(document.activeElement).toBe(elsewhere.element());
  });

  test('removing notices when the shell exits leaves focus alone when no notice held it', async () => {
    const { body, session, sessionLocator, exitShell } = await openFocusedTerminal(
      screenReader,
      false,
    );
    dropAFileOn(session);
    await expect
      .element(sessionLocator.getByTestId('terminal-path-drop-notice-banner'))
      .toBeVisible();
    const tab = body.getByRole('tab', { selected: true });
    (tab.element() as HTMLElement).focus();
    await expect.element(tab).toHaveFocus();

    exitShell();
    await expect.element(body.getByRole('button', { name: 'Restart terminal' })).toBeVisible();
    await expect.element(tab).toHaveFocus();
  });

  test('removing notices when the shell exits leaves focus on the page when nothing in the terminal held it', async () => {
    const { body, session, sessionLocator, exitShell } = await openFocusedTerminal(
      screenReader,
      false,
    );
    dropAFileOn(session);
    await expect
      .element(sessionLocator.getByTestId('terminal-path-drop-notice-banner'))
      .toBeVisible();
    (document.activeElement as HTMLElement | null)?.blur();
    expect(document.activeElement).toBe(document.body);

    exitShell();
    await expect.element(body.getByRole('button', { name: 'Restart terminal' })).toBeVisible();
    await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
    expect(document.activeElement).toBe(document.body);
  });

  test('dismissing a notice with Enter puts focus back in the terminal', async () => {
    const { session, sessionLocator, input, ptyInput } = await openFocusedTerminal(
      screenReader,
      false,
    );
    dropAFileOn(session);
    const notice = sessionLocator.getByTestId('terminal-path-drop-notice-banner');
    await expect.element(notice).toBeVisible();
    await expect.element(input).toHaveFocus();

    await moveFocusOutOfTerminal();
    await expect.element(notice.getByRole('button', { name: 'Dismiss' })).toHaveFocus();
    await userEvent.keyboard('{Enter}');

    await expect.element(notice).not.toBeInTheDocument();
    await expect.element(input).toHaveFocus();
    expect(ptyInput).toEqual([]);
  });

  test("when the shell exits while a notice's button holds focus, focus goes back to the terminal, from where F6 reaches Restart terminal", async () => {
    const { body, session, sessionLocator, input, exitShell } = await openFocusedTerminal(
      screenReader,
      false,
    );
    dropAFileOn(session);
    const notice = sessionLocator.getByTestId('terminal-path-drop-notice-banner');
    await expect.element(notice).toBeVisible();
    await expect.element(input).toHaveFocus();
    await moveFocusOutOfTerminal();
    await expect.element(notice.getByRole('button', { name: 'Dismiss' })).toHaveFocus();

    exitShell();
    const restart = body.getByRole('button', { name: 'Restart terminal' });
    await expect.element(restart).toBeVisible();
    await expect.element(notice).not.toBeInTheDocument();
    await expect.element(input).toHaveFocus();

    await moveFocusOutOfTerminal();
    await expect.element(restart).toHaveFocus();
  });

  test('with no notice shown, F6 moves between the terminal and its tab, and the shell gets none of those keys', async () => {
    const { body, sessionLocator, input, ptyInput } = await openFocusedTerminal(
      screenReader,
      false,
    );
    expect(sessionLocator.getByRole('button').elements()).toEqual([]);
    const tab = body.getByRole('tab', { selected: true });

    await userEvent.keyboard('{F6}');
    await expect.element(tab).toHaveFocus();
    await userEvent.keyboard('{F6}');
    await expect.element(input).toHaveFocus();
    await userEvent.keyboard('{F6}');
    await expect.element(tab).toHaveFocus();
    await moveFocusBackToTerminal();
    await expect.element(input).toHaveFocus();
    expect(ptyInput).toEqual([]);
  });
});
