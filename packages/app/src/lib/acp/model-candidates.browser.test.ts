import { parseCloudBrainId, parseCloudServer } from '@inkeep/openknowledge-core/names';
import { renderHook, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { enterBrain, switchBrainScope } from '@/lib/brain-scope';
import type { OkDesktopBridge } from '@/lib/desktop-bridge-types';
import { useModelCandidates } from './model-candidates';

const MODELS_URL = 'http://127.0.0.1:4000/v1/local/agents/models?agent=claude-acp&limit=100';

const LISTED = {
  agentId: 'claude-acp',
  reason: null,
  nextCursor: null,
  items: [
    {
      value: 'opus',
      label: 'Opus',
      description: null,
      group: null,
      contextChoices: [],
      context: null,
      selectability: 'selectable',
      setPhase: 'any',
    },
  ],
};

let sent: string[];

function replyWith(...answers: unknown[]): void {
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: URL | string) => {
      sent.push(String(url));
      return Response.json(answers[Math.min(sent.length, answers.length) - 1]);
    }),
  );
}

function issued<T>(value: T | undefined): T {
  if (value === undefined) throw new Error('a fixture value was refused');
  return value;
}

beforeEach(() => {
  sent = [];
  window.okDesktop = {
    config: { mcpLauncher: 'cloud' },
    agents: {
      endpoint: async () => ({
        brainId: '3f2504e0-4f89-41d3-9a0c-0305e82c3301',
        endpoint: {
          threadUrl: 'ws://127.0.0.1:4000/collab/thread?token=t',
          apiBase: 'http://127.0.0.1:4000',
          token: 't',
        },
      }),
    },
  } as unknown as OkDesktopBridge;
  enterBrain({
    brain: {
      host: 'cloud',
      account: { server: issued(parseCloudServer('https://ok.example.com')), accountId: 'ada' },
      workspaceId: 'workspace',
      brainId: issued(parseCloudBrainId('3f2504e0-4f89-41d3-9a0c-0305e82c3301')),
    },
    name: 'Notes',
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
  switchBrainScope({ brainPath: null });
  delete window.okDesktop;
});

test('an empty model list with a reason this app does not know is asked for again on the next use', async () => {
  replyWith(
    { agentId: 'claude-acp', reason: 'listing-timed-out', items: [], nextCursor: null },
    LISTED,
  );

  const first = renderHook(() => useModelCandidates('claude-acp'));
  const beforeAnswer = first.result.current;
  await waitFor(() => expect(first.result.current).not.toBe(beforeAnswer));
  expect(first.result.current).toEqual([]);
  expect(sent).toEqual([MODELS_URL]);
  first.unmount();

  const second = renderHook(() => useModelCandidates('claude-acp'));
  await waitFor(() => expect(second.result.current).toEqual(LISTED.items));
  expect(sent).toEqual([MODELS_URL, MODELS_URL]);
});

test('a model list the agent host refuses is logged with the agent and the status', async () => {
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: URL | string) => {
      sent.push(String(url));
      return Response.json(
        { defined: false, code: 'GATEWAY_TIMEOUT', message: 'Gateway timeout' },
        { status: 504 },
      );
    }),
  );

  const view = renderHook(() => useModelCandidates('codex-acp'));

  await waitFor(() =>
    expect(warn).toHaveBeenCalledWith('[agent-models] the host did not list models', {
      agentId: 'codex-acp',
      status: 504,
      code: 'GATEWAY_TIMEOUT',
    }),
  );
  expect(view.result.current).toEqual([]);
  warn.mockRestore();
});
