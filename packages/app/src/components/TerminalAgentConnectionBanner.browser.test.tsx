import type { HostSnapshot } from '@inkeep/openknowledge-core';
import { cleanup, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, expect, onTestFinished, test, vi } from 'vitest';
import { TooltipProvider } from '@/components/ui/tooltip';
import type { ApplyAgentConnectionsResult } from '@/lib/agent-connections';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import { CONNECTIONS_READ_DEADLINE_MS } from './settings/agent-connections-read-state';
import { TerminalAgentConnectionBanner } from './TerminalAgentConnectionBanner';
import { TerminalBannerStack } from './TerminalNoticeBanner';
import { terminalAgentSnapshot } from './terminal-agent-connections.test-helper';

function result(snapshot: HostSnapshot | null): ApplyAgentConnectionsResult {
  return { ok: snapshot !== null, snapshot, report: { actions: [], conflicts: [], withheld: [] } };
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
  onTestFinished(() => vi.unstubAllGlobals());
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
