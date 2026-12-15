import type { InstallState } from '@inkeep/openknowledge-core';
import { cleanup, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { userEvent } from 'vitest/browser';
import { queryClient } from '@/lib/data/query-client';
import type { OkDesktopBridge } from '@/lib/desktop-bridge-types';
import { setBrainRuntime } from '@/lib/runtime-profile';
import { renderWithI18n } from '../../../tests/foundation/render-with-i18n.test-helper';

const notInstalled: Record<string, InstallState> = {
  'claude-code': { installed: false },
  codex: { installed: false },
  cursor: { installed: false },
};
vi.doMock('@/components/handoff/useInstalledAgents', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/components/handoff/useInstalledAgents')>();
  return {
    ...actual,
    useInstalledAgents: () => ({ states: notInstalled, refresh: () => Promise.resolve() }),
  };
});

vi.doMock('@/components/handoff/useHandoffDispatch', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/components/handoff/useHandoffDispatch')>();
  return {
    ...actual,
    useHandoffDispatch: () => ({ dispatch: () => Promise.resolve({ ok: true }) }),
  };
});

const { CreatePromptComposer } = await import('./CreatePromptComposer');
const { TerminalLaunchProvider } = await import('@/components/handoff/TerminalLaunchContext');
const { TooltipProvider } = await import('@/components/ui/tooltip');

afterEach(() => {
  cleanup();
  queryClient.clear();
  delete window.okDesktop;
  setBrainRuntime(false);
});

describe('CreatePromptComposer when agent discovery fails', () => {
  test('a failed in-app agent catalog read offers a retry instead of asking to turn on an agent', async () => {
    let reachable = false;
    const endpoint = vi.fn(async () => {
      if (!reachable) throw new Error('agent host unavailable');
      return { brainId: 'another-window', endpoint: null };
    });
    window.okDesktop = {
      config: { mcpLauncher: 'cloud', projectKind: 'cloud' },
      agents: { endpoint },
    } as unknown as OkDesktopBridge;
    setBrainRuntime(true);

    renderWithI18n(
      <TooltipProvider>
        <TerminalLaunchProvider value={null}>
          <CreatePromptComposer scenario="new-project" />
        </TerminalLaunchProvider>
      </TooltipProvider>,
    );

    const retry = await screen.findByRole('button', { name: 'Try again' }, { timeout: 10_000 });
    expect(endpoint).toHaveBeenCalled();
    expect(screen.queryByText('Turn on an agent to create with AI')).toBeNull();

    const calls = endpoint.mock.calls.length;
    reachable = true;
    await userEvent.click(retry);
    await waitFor(() => expect(endpoint.mock.calls.length).toBeGreaterThan(calls));
    expect(await screen.findByText('Turn on an agent to create with AI')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Try again' })).toBeNull();
  });
});
