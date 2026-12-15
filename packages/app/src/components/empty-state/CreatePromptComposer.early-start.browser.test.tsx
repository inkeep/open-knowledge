import type { InstallState } from '@inkeep/openknowledge-core';
import { cleanup, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { userEvent } from 'vitest/browser';
import { registerAgent, reloadRegisteredAgentsFromStorage } from '@/lib/acp/registered-agents';
import { getAgentThreadClient } from '@/lib/acp/thread-client';
import type { Brain } from '@/lib/brain-paths';
import { renderWithI18n } from '../../../tests/foundation/render-with-i18n.test-helper';
import type { ComposerHandOffOutcome } from './CreatePromptComposer';

vi.doMock('@/components/handoff/useInstalledAgents', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/components/handoff/useInstalledAgents')>();
  return {
    ...actual,
    useInstalledAgents: () => ({
      states: {} as Record<string, InstallState>,
      refresh: () => Promise.resolve(),
    }),
  };
});

const project: Brain = { contentDir: '/tmp/project', pathSeparator: '/' };
vi.doMock('@/lib/use-brain', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/use-brain')>();
  return { ...actual, useBrain: () => project };
});

const { CreatePromptComposer } = await import('./CreatePromptComposer');
const { TooltipProvider } = await import('@/components/ui/tooltip');
const { ExternalHandoffGateProvider } = await import('@/components/handoff/ExternalHandoffGate');

const AGENT = { source: 'registry', id: 'claude-acp', name: 'Claude Agent' } as const;

let signalIntent: ReturnType<
  typeof vi.spyOn<ReturnType<typeof getAgentThreadClient>, 'signalIntent'>
>;

beforeEach(() => {
  registerAgent(AGENT);
  signalIntent = vi.spyOn(getAgentThreadClient(), 'signalIntent').mockResolvedValue(undefined);
});

afterEach(() => {
  cleanup();
  signalIntent.mockRestore();
  localStorage.clear();
  reloadRegisteredAgentsFromStorage();
});

async function renderComposer(handOff?: () => ComposerHandOffOutcome): Promise<HTMLElement> {
  renderWithI18n(
    <TooltipProvider>
      <ExternalHandoffGateProvider>
        <CreatePromptComposer scenario="existing-repo" {...(handOff ? { handOff } : {})} />
      </ExternalHandoffGateProvider>
    </TooltipProvider>,
  );
  await waitFor(() => expect(screen.getByTestId('create-with-agent')).toBeTruthy());
  return screen.getByRole('textbox', { name: 'Ask an agent' });
}

test('focus on the text box starts the selected in-app agent early', async () => {
  const input = await renderComposer();

  await userEvent.click(input);

  await waitFor(() =>
    expect(signalIntent).toHaveBeenCalledWith(expect.objectContaining({ id: AGENT.id })),
  );
});

test('focus on the agent menu starts no agent', async () => {
  await renderComposer();

  await userEvent.click(screen.getByTestId('create-with-agent-menu'));
  await screen.findByTestId('create-with-agent-options');

  expect(signalIntent).not.toHaveBeenCalled();
});

test('on Home, where the ask goes to another brain, focus on the text box starts no agent', async () => {
  const input = await renderComposer(() => ({ kind: 'not-handed-off' }));

  await userEvent.click(input);
  await expect
    .poll(() => document.activeElement?.closest('[data-testid="create-prompt-card"]'))
    .toBeTruthy();

  expect(signalIntent).not.toHaveBeenCalled();
});
