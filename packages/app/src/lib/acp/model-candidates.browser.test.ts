import { parseCloudBrainId, parseCloudServer } from '@inkeep/openknowledge-core/names';
import { renderHook, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { enterBrain, switchBrainScope } from '@/lib/brain-scope';
import type { OkDesktopBridge } from '@/lib/desktop-bridge-types';
import { useModelCandidates } from './model-candidates';

const MODELS_URL = 'http://127.0.0.1:4000/api/acp/models?agent=claude-acp&token=t';

const LISTED = {
  agentId: 'claude-acp',
  reason: null,
  candidates: [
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
  replyWith({ agentId: 'claude-acp', reason: 'listing-timed-out', candidates: [] }, LISTED);

  const first = renderHook(() => useModelCandidates('claude-acp'));
  const beforeAnswer = first.result.current;
  await waitFor(() => expect(first.result.current).not.toBe(beforeAnswer));
  expect(first.result.current).toEqual([]);
  expect(sent).toEqual([MODELS_URL]);
  first.unmount();

  const second = renderHook(() => useModelCandidates('claude-acp'));
  await waitFor(() => expect(second.result.current).toEqual(LISTED.candidates));
  expect(sent).toEqual([MODELS_URL, MODELS_URL]);
});
