import type {
  OkMenuRendererSnapshot,
  OkMenuUiDispatchRequest,
} from '@inkeep/openknowledge-core/desktop-bridge';
import { cleanup, screen } from '@testing-library/react';
import { act } from 'react';
import { afterEach, describe, expect, test } from 'vitest';
import { userEvent } from 'vitest/browser';
import { useHarnessTerminalCli } from '@/lib/acp/harness-terminal-cli';
import {
  type DesktopCloudHost,
  installDesktopCloudHost,
} from '@/lib/desktop-cloud-host.test-helper';
import { SingleFileModeProvider } from '@/lib/single-file-mode';
import { useTerminalAvailable } from '@/lib/view-menu-state-store';
import { renderWithI18n as render } from '../../tests/foundation/render-with-i18n.test-helper';
import { AppMenubar } from './AppMenubar';

let host: DesktopCloudHost | undefined;
const queryReleases: Array<() => void> = [];

function HarnessOffer() {
  const cli = useHarnessTerminalCli('claude-acp');
  return <output aria-label="Harness terminal">{cli ?? 'unavailable'}</output>;
}

function CapabilityOffer() {
  const available = useTerminalAvailable(window.okDesktop ?? null);
  return (
    <output aria-label="Terminal capability">{available ? 'available' : 'unavailable'}</output>
  );
}

function installHost({
  runsTerminals = true,
  windowShown = true,
}: {
  readonly runsTerminals?: boolean;
  readonly windowShown?: boolean;
} = {}) {
  const installed = installDesktopCloudHost({ bound: false, platform: 'linux' });
  host = installed;
  let shown = windowShown;
  let answered = 0;
  let heldQuery:
    | {
        entered: ReturnType<typeof Promise.withResolvers<void>>;
        released: ReturnType<typeof Promise.withResolvers<void>>;
      }
    | undefined;
  const snapshot = (): OkMenuRendererSnapshot => ({
    recentProjects: [],
    spellCheckEnabled: true,
    showDevToolsMenu: false,
    canCheckForUpdates: false,
    canReconfigureMcpWiring: false,
    activeTarget: { kind: null },
    viewMenuState: {
      editorMenuEnabled: true,
      showHiddenFiles: false,
      canExpandAll: false,
      canCollapseAll: false,
      sidebarVisible: true,
      terminalVisible: false,
    },
    localFs: false,
    terminalCapable: runsTerminals && shown,
  });
  const bridge = window.okDesktop;
  if (bridge === undefined) throw new Error('desktop fixture was not installed');
  Object.defineProperty(window, 'okDesktop', {
    configurable: true,
    value: {
      ...bridge,
      windowKind: 'main',
      config: {
        ...bridge.config,
        ptyAvailable: runsTerminals,
      },
      menu: {
        dispatch: async (request: OkMenuUiDispatchRequest) => {
          if (request.kind !== 'query') return undefined;
          const answer = snapshot();
          const gate = heldQuery;
          heldQuery = undefined;
          if (gate !== undefined) {
            gate.entered.resolve();
            await gate.released.promise;
          }
          answered += 1;
          return answer;
        },
      },
      terminal: { cliInstalledMap: async () => ({ claude: true }) },
    },
  });
  return {
    answered: () => answered,
    holdNextQuery() {
      const entered = Promise.withResolvers<void>();
      const released = Promise.withResolvers<void>();
      heldQuery = { entered, released };
      queryReleases.push(released.resolve);
      return { entered: entered.promise, release: released.resolve };
    },
    setBound(next: boolean) {
      installed.setBound(next);
    },
    setWindowShown(next: boolean) {
      shown = next;
    },
  };
}

async function mountOffers() {
  render(
    <SingleFileModeProvider>
      <AppMenubar />
      <HarnessOffer />
    </SingleFileModeProvider>,
  );
  await userEvent.click(screen.getByRole('menuitem', { name: 'View' }));
  await screen.findByRole('menuitem', { name: /^Reload/ });
}

async function expectOffer(surface: 'menubar' | 'launcher', offered: boolean) {
  if (surface === 'menubar') {
    await expect
      .poll(() => screen.queryByRole('menuitem', { name: /^Show Terminal/ }) !== null)
      .toBe(offered);
    return;
  }
  await expect
    .poll(() => screen.getByLabelText('Harness terminal').textContent)
    .toBe(offered ? 'claude' : 'unavailable');
}

describe('Cloud terminal offers', () => {
  afterEach(async () => {
    cleanup();
    await act(() => {
      for (const release of queryReleases.splice(0)) release();
    });
    host?.uninstall();
    host = undefined;
  });

  test.each(['menubar', 'launcher'] as const)(
    '%s keeps its Terminal offer while folder sync is turned on and off',
    async (surface) => {
      const installed = installHost();
      await mountOffers();
      await expect.poll(installed.answered).toBeGreaterThan(0);
      await expectOffer(surface, true);
      for (const bound of [true, false]) {
        const answeredBefore = installed.answered();
        await act(() => installed.setBound(bound));
        await expect.poll(installed.answered).toBeGreaterThan(answeredBefore);
        await expectOffer(surface, true);
      }
    },
  );

  test.each(['menubar', 'launcher'] as const)(
    '%s offers no Terminal on a computer that runs no terminal, whether or not folder sync is on',
    async (surface) => {
      const installed = installHost({ runsTerminals: false });
      await mountOffers();
      await expect.poll(installed.answered).toBeGreaterThan(0);
      await expectOffer(surface, false);
      const answeredBefore = installed.answered();
      await act(() => installed.setBound(true));
      await expect.poll(installed.answered).toBeGreaterThan(answeredBefore);
      await expectOffer(surface, false);
    },
  );

  test("keeps main's newest answer when an older query arrives last", async () => {
    const installed = installHost({ windowShown: false });
    const older = installed.holdNextQuery();
    render(<HarnessOffer />);
    await older.entered;
    await act(() => {
      installed.setWindowShown(true);
      installed.setBound(true);
    });
    await expect.poll(installed.answered).toBe(1);
    await expectOffer('launcher', true);
    await act(() => older.release());
    await expect.poll(installed.answered).toBe(2);
    expect(screen.getByLabelText('Harness terminal').textContent).toBe('claude');
  });

  test("clears main's answer on detach and ignores the detached query after subscribing again", async () => {
    const installed = installHost({ windowShown: false });
    render(<CapabilityOffer />);
    await expect
      .poll(() => screen.getByLabelText('Terminal capability').textContent)
      .toBe('unavailable');
    const older = installed.holdNextQuery();
    await act(() => installed.setBound(true));
    await older.entered;
    cleanup();
    const newer = installed.holdNextQuery();
    render(<CapabilityOffer />);
    await newer.entered;
    expect(screen.getByLabelText('Terminal capability').textContent).toBe('available');
    await act(() => older.release());
    expect(screen.getByLabelText('Terminal capability').textContent).toBe('available');
    await act(() => newer.release());
    await expect
      .poll(() => screen.getByLabelText('Terminal capability').textContent)
      .toBe('unavailable');
  });
});
