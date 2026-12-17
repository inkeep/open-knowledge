import {
  AGENT_REGISTRY,
  type ApplyIntent,
  type ApplyReport,
  type HostSnapshot,
  satisfierId,
  TERMINAL_CLI_IDS,
  TERMINAL_CLIS,
} from '@inkeep/openknowledge-core';
import { act, cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { TooltipProvider } from '@/components/ui/tooltip';
import {
  type ApplyAgentConnectionsResult,
  applyAgentConnectionIntents,
} from '@/lib/agent-connections';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import { CONNECTIONS_READ_DEADLINE_MS } from './settings/agent-connections-read-state';
import { TerminalAgentConnectionBanner } from './TerminalAgentConnectionBanner';
import { TerminalBannerStack } from './TerminalNoticeBanner';
import {
  cloudCliRouteSnapshot,
  terminalAgentSnapshot,
} from './terminal-agent-connections.test-helper';

function result(
  snapshot: HostSnapshot | null,
  ok = snapshot !== null,
  actions: ApplyReport['actions'] = [],
): ApplyAgentConnectionsResult {
  return { ok, snapshot, report: { actions, conflicts: [], withheld: [] } };
}

function wireSnapshot(snapshot: HostSnapshot) {
  return {
    ...snapshot,
    probes: {
      ...snapshot.probes,
      satisfiers: Object.fromEntries(
        Object.entries(snapshot.probes.satisfiers).map(([id, probe]) => [
          id,
          { ...probe, strictness: probe?.strictness ?? [] },
        ]),
      ),
    },
  };
}

const claudeMcpInstall: ApplyReport['actions'][number] = {
  satisfierId: satisfierId({
    agent: 'claude',
    piece: 'mcp',
    scope: 'project',
    kind: 'config-entry',
  }),
  agentId: 'claude',
  piece: 'mcp',
  scope: 'project',
  kind: 'config-entry',
  desired: 'present',
  action: 'written',
};

const { kind: method, ...installStep } = claudeMcpInstall;
const wireMcpInstall = { ...installStep, method };

function renderSetupBanner(
  props: Omit<Parameters<typeof TerminalAgentConnectionBanner>[0], 'onRestart'>,
) {
  return renderWithI18n(
    <TooltipProvider>
      <TerminalAgentConnectionBanner {...props} onRestart={vi.fn()} />
    </TooltipProvider>,
  );
}

function renderBanner(
  reads: ((value: ApplyAgentConnectionsResult) => void)[],
  onFocusTerminal: () => void = () => {},
) {
  return renderWithI18n(
    <TooltipProvider>
      <TerminalBannerStack onFocusLost={onFocusTerminal}>
        <TerminalAgentConnectionBanner
          cli="claude"
          onRestart={() => {}}
          applyConnections={() => {
            const { promise, resolve } = Promise.withResolvers<ApplyAgentConnectionsResult>();
            reads.push(resolve);
            return promise;
          }}
        />
      </TerminalBannerStack>
    </TooltipProvider>,
  );
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

test('Try again says it is checking and starts one read however often it is pressed', async () => {
  const user = userEvent.setup();
  const reads: ((value: ApplyAgentConnectionsResult) => void)[] = [];
  const onFocusTerminal = vi.fn();
  const view = renderBanner(reads, onFocusTerminal);
  await waitFor(() => expect(reads).toHaveLength(1));
  reads[0](result(null));

  const retry = await screen.findByRole('button', { name: 'Try again' });
  await user.click(retry);

  await waitFor(() => expect(retry.getAttribute('aria-disabled')).toBe('true'));
  const banner = screen.getByTestId('terminal-connection-check-failed-banner');
  expect(banner.textContent).toContain('Checking your AI tools…');
  expect(banner.textContent).not.toContain("Couldn't check which tools are connected.");
  expect(view.container.querySelector('[data-read-state]')?.getAttribute('data-read-state')).toBe(
    'checking',
  );
  retry.click();
  retry.click();
  expect(reads).toHaveLength(2);

  reads[1](result(terminalAgentSnapshot()));
  const connect = await screen.findByRole('button', { name: 'Connect tools' });
  expect(screen.queryByTestId('terminal-connection-check-failed-banner')).toBeNull();
  expect(reads).toHaveLength(2);
  await waitFor(() => expect(document.activeElement).toBe(connect));
  expect(onFocusTerminal).not.toHaveBeenCalled();
});

test('a retry that finds the tools connected hands focus back to the terminal', async () => {
  const user = userEvent.setup();
  const reads: ((value: ApplyAgentConnectionsResult) => void)[] = [];
  const onFocusTerminal = vi.fn();
  renderBanner(reads, onFocusTerminal);
  await waitFor(() => expect(reads).toHaveLength(1));
  reads[0](result(null));

  await user.click(await screen.findByRole('button', { name: 'Try again' }));
  await waitFor(() => expect(reads).toHaveLength(2));
  reads[1](result(terminalAgentSnapshot(['claude'])));

  await waitFor(() =>
    expect(screen.queryByTestId('terminal-connection-check-failed-banner')).toBeNull(),
  );
  expect(screen.queryByRole('button', { name: 'Connect tools' })).toBeNull();
  await waitFor(() => expect(onFocusTerminal).toHaveBeenCalledTimes(1));
});

test('a status read that never answers offers Try again, and a late answer still lands', async () => {
  const reads: ((value: ApplyAgentConnectionsResult) => void)[] = [];
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  let view: ReturnType<typeof renderBanner>;
  try {
    view = renderBanner(reads);
    await vi.advanceTimersByTimeAsync(0);
    expect(screen.queryByTestId('terminal-connection-check-failed-banner')).toBeNull();
    await vi.advanceTimersByTimeAsync(CONNECTIONS_READ_DEADLINE_MS);
  } finally {
    vi.useRealTimers();
  }

  const banner = await screen.findByTestId('terminal-connection-check-failed-banner');
  expect(banner.textContent).toContain("Couldn't check which tools are connected.");
  expect(
    screen.getByRole('button', { name: 'Try again' }).getAttribute('aria-disabled'),
  ).toBeNull();
  const readState = view.container.querySelector<HTMLElement>('[data-read-state]');
  expect(readState?.dataset.readState).toBe('failed');
  expect(readState?.dataset.readFailure).toBe('timed-out');
  expect(reads).toHaveLength(1);

  reads[0](result(terminalAgentSnapshot()));
  expect(await screen.findByRole('button', { name: 'Connect tools' })).toBeTruthy();
  expect(screen.queryByTestId('terminal-connection-check-failed-banner')).toBeNull();
});

test('Connect tools opens the connect dialog, and closing it returns focus to the notice', async () => {
  vi.stubGlobal('okDesktop', { config: { mcpLauncher: 'cloud' }, platform: 'darwin' });
  const user = userEvent.setup();
  const reads: ((value: ApplyAgentConnectionsResult) => void)[] = [];
  renderBanner(reads);
  await waitFor(() => expect(reads).toHaveLength(1));
  reads[0](result(terminalAgentSnapshot()));

  const connect = await screen.findByRole('button', { name: 'Connect tools' });
  await user.click(connect);

  const dialog = await screen.findByRole('dialog');
  expect(within(dialog).getByRole('group', { name: 'This Mac' })).toBeTruthy();
  expect(within(dialog).getByRole('checkbox', { name: 'Skill' })).toBeTruthy();
  await user.click(within(dialog).getByRole('button', { name: 'Cancel' }));
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  await waitFor(() => expect(document.activeElement).toBe(connect));
});

describe('TerminalAgentConnectionBanner', () => {
  test.each(TERMINAL_CLI_IDS)(
    '%s opens its Settings setup dialog without dismissing the banner',
    async (cli) => {
      const applyConnections = vi.fn(async () => result(terminalAgentSnapshot()));
      renderSetupBanner({ cli, applyConnections });

      expect(
        await screen.findByText(
          `${TERMINAL_CLIS[cli].displayName} is installed, but OpenKnowledge tools aren't connected to it yet.`,
        ),
      ).toBeTruthy();
      fireEvent.click(screen.getByRole('button', { name: 'Connect tools' }));
      const dialog = screen.getByRole('dialog');
      expect(dialog.textContent).toContain('Choose what OpenKnowledge sets up for');
      expect(dialog.textContent).toContain(TERMINAL_CLIS[cli].displayName);
      expect(screen.queryByText('Welcome to OpenKnowledge')).toBeNull();
      expect(applyConnections).toHaveBeenCalledTimes(1);
      expect(applyConnections).toHaveBeenCalledWith([]);

      fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
      expect(screen.queryByRole('dialog')).toBeNull();
      expect(screen.getByRole('button', { name: 'Connect tools' })).toBeTruthy();
      expect(screen.queryByTestId('terminal-restart-banner')).toBeNull();
    },
  );

  test.each(TERMINAL_CLI_IDS)(
    '%s needs no warning when MCP is connected and skills are missing',
    async (cli) => {
      const applyConnections = vi.fn(async () => result(terminalAgentSnapshot([cli])));
      await act(async () => {
        renderSetupBanner({ cli, applyConnections });
      });
      expect(applyConnections).toHaveBeenCalledWith([]);
      expect(screen.queryByTestId('terminal-readiness-banner')).toBeNull();
      expect(screen.queryByTestId('terminal-restart-banner')).toBeNull();
    },
  );

  test('successful setup replaces the warning with a dismissible restart notice', async () => {
    const applyConnections = vi.fn(async (intents: readonly ApplyIntent[]) =>
      result(
        terminalAgentSnapshot(intents.length === 0 ? [] : ['claude']),
        true,
        intents.length === 0 ? [] : [claudeMcpInstall],
      ),
    );
    renderSetupBanner({ cli: 'claude', applyConnections });
    fireEvent.click(await screen.findByRole('button', { name: 'Connect tools' }));
    fireEvent.click(screen.getByRole('button', { name: 'Save changes' }));

    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(screen.queryByTestId('terminal-readiness-banner')).toBeNull();
    expect(screen.getByTestId('terminal-restart-banner').textContent).toContain(
      'Restart this terminal session to use the newly installed OpenKnowledge tools.',
    );
    fireEvent.click(screen.getByRole('button', { name: 'Dismiss' }));
    expect(screen.queryByTestId('terminal-restart-banner')).toBeNull();
    expect(applyConnections.mock.calls[1]?.[0].length).toBeGreaterThan(0);
    const claudeIds = new Set(AGENT_REGISTRY.claude.satisfiers.map((satisfier) => satisfier.id));
    for (const intent of applyConnections.mock.calls[1]?.[0] ?? []) {
      expect(claudeIds.has(intent.satisfierId)).toBe(true);
      expect(intent.desired).toBe('present');
    }
  });

  test.each([false, true])('a failed initial check offers retry (throws: %s)', async (throws) => {
    const applyConnections = vi.fn(async () => result(terminalAgentSnapshot()));
    if (throws) applyConnections.mockRejectedValueOnce(new Error('offline'));
    else applyConnections.mockResolvedValueOnce(result(null, false));
    renderSetupBanner({ cli: 'claude', applyConnections });
    fireEvent.click(await screen.findByRole('button', { name: 'Try again' }));
    await screen.findByRole('button', { name: 'Connect tools' });
    expect(screen.queryByTestId('terminal-connection-check-failed-banner')).toBeNull();
    expect(applyConnections).toHaveBeenCalledTimes(2);
  });

  test('a persistent failed check keeps Retry available until it succeeds', async () => {
    const applyConnections = vi
      .fn(async () => result(terminalAgentSnapshot()))
      .mockResolvedValueOnce(result(null, false))
      .mockResolvedValueOnce(result(null, false));
    renderSetupBanner({ cli: 'claude', applyConnections });
    fireEvent.click(await screen.findByRole('button', { name: 'Try again' }));
    await waitFor(() => expect(applyConnections).toHaveBeenCalledTimes(2));
    expect(screen.queryByRole('button', { name: 'Dismiss' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Connect tools' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    await screen.findByRole('button', { name: 'Connect tools' });
    expect(screen.queryByTestId('terminal-connection-check-failed-banner')).toBeNull();
    expect(applyConnections).toHaveBeenCalledTimes(3);
  });

  test('an install through the shared Settings API refreshes sibling terminals for that agent', async () => {
    let installed = false;
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: string, init: RequestInit) => {
        const { intents } = JSON.parse(String(init.body)) as { intents: ApplyIntent[] };
        const applying = intents.length > 0;
        if (applying) installed = true;
        return Response.json({
          actions: applying ? [wireMcpInstall] : [],
          conflicts: [],
          withheld: [],
          snapshot: wireSnapshot(terminalAgentSnapshot(installed ? ['claude', 'copilot'] : [])),
        });
      }),
    );
    const first = renderSetupBanner({ cli: 'claude' });
    renderSetupBanner({ cli: 'claude' });
    renderSetupBanner({ cli: 'codex' });
    renderSetupBanner({ cli: 'copilot' });
    await waitFor(() =>
      expect(screen.getAllByRole('button', { name: 'Connect tools' })).toHaveLength(4),
    );
    await act(async () => {
      await applyAgentConnectionIntents([
        { satisfierId: claudeMcpInstall.satisfierId, desired: 'present' },
      ]);
    });
    expect(screen.getAllByRole('button', { name: 'Restart terminal' })).toHaveLength(3);
    expect(screen.getAllByRole('button', { name: 'Connect tools' })).toHaveLength(1);
    expect(screen.getByTestId('terminal-readiness-banner').textContent).toContain('Codex');
    first.unmount();
    await act(async () => {
      renderSetupBanner({ cli: 'claude' });
    });
    expect(screen.getAllByRole('button', { name: 'Restart terminal' })).toHaveLength(2);
  });

  test('a late mount snapshot cannot replace a newer install result', async () => {
    let finishRead: ((response: Response) => void) | undefined;
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: string, init: RequestInit) => {
        const { intents } = JSON.parse(String(init.body)) as { intents: ApplyIntent[] };
        if (intents.length === 0) {
          const { promise, resolve } = Promise.withResolvers<Response>();
          finishRead = resolve;
          return promise;
        }
        return Response.json({
          actions: [wireMcpInstall],
          conflicts: [],
          withheld: [],
          snapshot: wireSnapshot(terminalAgentSnapshot(['claude'])),
        });
      }),
    );
    renderSetupBanner({ cli: 'claude' });
    await act(async () => {
      await applyAgentConnectionIntents([
        { satisfierId: claudeMcpInstall.satisfierId, desired: 'present' },
      ]);
    });
    await act(async () => {
      finishRead?.(
        Response.json({
          actions: [],
          conflicts: [],
          withheld: [],
          snapshot: wireSnapshot(terminalAgentSnapshot()),
        }),
      );
    });
    expect(screen.getByRole('button', { name: 'Restart terminal' })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Dismiss' }));
    expect(screen.queryByTestId('terminal-readiness-banner')).toBeNull();
  });

  test('a failed save keeps the dialog and warning available', async () => {
    const applyConnections = vi.fn(async (intents: readonly ApplyIntent[]) =>
      result(terminalAgentSnapshot(), intents.length === 0),
    );
    renderSetupBanner({ cli: 'codex', applyConnections });
    fireEvent.click(await screen.findByRole('button', { name: 'Connect tools' }));
    fireEvent.click(screen.getByRole('button', { name: 'Save changes' }));
    await waitFor(() => expect(applyConnections).toHaveBeenCalledTimes(2));
    await screen.findByRole('alert');
    expect(screen.getByRole('dialog')).toBeTruthy();
    expect(screen.getByTestId('terminal-readiness-banner')).toBeTruthy();
    expect(screen.queryByTestId('terminal-restart-banner')).toBeNull();
  });

  test('partial setup still asks for a restart when it installed tools', async () => {
    const applyConnections = vi.fn(async (intents: readonly ApplyIntent[]) =>
      result(
        terminalAgentSnapshot(intents.length === 0 ? [] : ['claude']),
        intents.length === 0,
        intents.length === 0 ? [] : [claudeMcpInstall],
      ),
    );
    renderSetupBanner({ cli: 'claude', applyConnections });
    fireEvent.click(await screen.findByRole('button', { name: 'Connect tools' }));
    fireEvent.click(screen.getByRole('button', { name: 'Save changes' }));
    await screen.findByRole('alert');
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(screen.getByTestId('terminal-restart-banner')).toBeTruthy();
  });

  test('a successful response with MCP still missing leaves the warning', async () => {
    const applyConnections = vi.fn(async () => result(terminalAgentSnapshot()));
    renderSetupBanner({ cli: 'claude', applyConnections });
    fireEvent.click(await screen.findByRole('button', { name: 'Connect tools' }));
    fireEvent.click(screen.getByRole('button', { name: 'Save changes' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(screen.getByRole('button', { name: 'Connect tools' })).toBeTruthy();
    expect(screen.queryByTestId('terminal-restart-banner')).toBeNull();
  });

  test('dismissal lasts for the session and a fresh session checks again', async () => {
    const applyConnections = vi.fn(async () => result(terminalAgentSnapshot()));
    const first = renderSetupBanner({ cli: 'pi', applyConnections });
    await screen.findByRole('button', { name: 'Connect tools' });
    fireEvent.click(screen.getByRole('button', { name: 'Dismiss' }));
    expect(screen.queryByTestId('terminal-readiness-banner')).toBeNull();
    first.rerender(
      <TooltipProvider>
        <TerminalAgentConnectionBanner
          cli="pi"
          applyConnections={applyConnections}
          onRestart={vi.fn()}
        />
      </TooltipProvider>,
    );
    expect(screen.queryByTestId('terminal-readiness-banner')).toBeNull();
    first.unmount();
    renderSetupBanner({ cli: 'pi', applyConnections });
    await screen.findByRole('button', { name: 'Connect tools' });
    expect(applyConnections).toHaveBeenCalledTimes(2);
  });

  test('an external install can recover a failed check to show the setup warning', async () => {
    vi.stubGlobal(
      'fetch',
      vi
        .fn()
        .mockResolvedValueOnce(new Response('offline', { status: 503 }))
        .mockImplementation(async () =>
          Response.json({
            actions: [],
            conflicts: [],
            withheld: [],
            snapshot: wireSnapshot(terminalAgentSnapshot()),
          }),
        ),
    );
    renderSetupBanner({ cli: 'claude' });
    await screen.findByRole('button', { name: 'Try again' });
    await act(async () => {
      await applyAgentConnectionIntents([
        { satisfierId: AGENT_REGISTRY.codex.satisfiers[0].id, desired: 'present' },
      ]);
    });
    expect(screen.getByRole('button', { name: 'Connect tools' })).toBeTruthy();
    expect(screen.queryByTestId('terminal-connection-check-failed-banner')).toBeNull();
  });

  test('an unknown agent receipt does not prevent known agents receiving restart notices', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: string, init: RequestInit) => {
        const { intents } = JSON.parse(String(init.body)) as { intents: ApplyIntent[] };
        return Response.json({
          actions:
            intents.length === 0
              ? []
              : [
                  {
                    ...wireMcpInstall,
                    agentId: 'future-agent',
                    satisfierId: 'future-agent/mcp/project/config-entry',
                  },
                  wireMcpInstall,
                ],
          conflicts: [],
          withheld: [],
          snapshot: wireSnapshot(
            terminalAgentSnapshot(intents.length === 0 ? [] : ['claude', 'copilot']),
          ),
        });
      }),
    );
    renderSetupBanner({ cli: 'claude' });
    renderSetupBanner({ cli: 'copilot' });
    await waitFor(() =>
      expect(screen.getAllByRole('button', { name: 'Connect tools' })).toHaveLength(2),
    );
    await act(async () => {
      const installed = await applyAgentConnectionIntents([
        { satisfierId: claudeMcpInstall.satisfierId, desired: 'present' },
      ]);
      expect(installed.ok).toBe(true);
    });
    expect(screen.getAllByRole('button', { name: 'Restart terminal' })).toHaveLength(2);
  });

  test('an unavailable connection manager does not offer an unusable setup action', async () => {
    await act(async () => {
      renderSetupBanner({
        cli: 'claude',
        applyConnections: async () => ({
          ...result(terminalAgentSnapshot(), false),
          unavailable: true,
        }),
      });
    });
    expect(screen.queryByTestId('terminal-readiness-banner')).toBeNull();
  });
});

describe('TerminalAgentConnectionBanner in the Cloud desktop app', () => {
  function inCloudDesktop() {
    vi.stubGlobal('okDesktop', { config: { mcpLauncher: 'cloud' } });
  }

  test('an agent on the terminal command plus its project skill shows no banner', async () => {
    inCloudDesktop();
    const applyConnections = vi.fn(async () =>
      result(cloudCliRouteSnapshot('codex', { cliReachable: true, globalSkill: true })),
    );
    await act(async () => {
      renderSetupBanner({ cli: 'codex', applyConnections });
    });
    expect(applyConnections).toHaveBeenCalledWith([]);
    expect(screen.queryByTestId('terminal-readiness-banner')).toBeNull();
    expect(screen.queryByTestId('terminal-connection-check-failed-banner')).toBeNull();
  });

  test('the terminal command without the project skill still offers to connect', async () => {
    inCloudDesktop();
    const applyConnections = vi.fn(async () =>
      result(cloudCliRouteSnapshot('codex', { cliReachable: true, globalSkill: false })),
    );
    renderSetupBanner({ cli: 'codex', applyConnections });
    expect(await screen.findByRole('button', { name: 'Connect tools' })).toBeTruthy();
  });

  test('a status probe that could not answer reads not set up instead of a failed check', async () => {
    inCloudDesktop();
    const snapshot: HostSnapshot = {
      ...terminalAgentSnapshot(),
      probes: { env: 'desktop', satisfiers: {} },
    };
    renderSetupBanner({ cli: 'claude', applyConnections: async () => result(snapshot) });
    expect(await screen.findByRole('button', { name: 'Connect tools' })).toBeTruthy();
    expect(screen.queryByTestId('terminal-connection-check-failed-banner')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull();
  });
});
