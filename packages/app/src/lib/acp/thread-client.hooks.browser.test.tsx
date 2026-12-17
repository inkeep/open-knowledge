import type { ThreadInfo } from '@inkeep/openknowledge-core/acp/thread-protocol';
import { parseCloudServer } from '@inkeep/openknowledge-core/names';
import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { _resetAppliedWindowView, noteAppliedReport } from '@/lib/applied-window-report';
import {
  getAgentThreadClient,
  useAgentThread,
  useAgentThreadConnection,
  useAgentThreadScope,
  useAgentThreads,
  useOpenAgentThreadTabs,
} from './thread-client';

function info(threadId: string, title: string): ThreadInfo {
  return {
    threadId,
    agent: { id: 'codex-acp', name: 'Codex', source: 'registry' },
    title,
    status: 'ready',
    createdAt: 1,
    lastActivityAt: 1,
    lastSeq: -1,
  };
}

function push(thread: ThreadInfo): void {
  act(() => {
    getAgentThreadClient().receiveServerFrame(JSON.stringify({ op: 'info', info: thread }));
  });
}

describe('agent thread store hooks', () => {
  let nextWorkspace = 0;

  beforeEach(() => {
    const server =
      parseCloudServer('https://thread-hooks.invalid') ?? expect.unreachable('valid test server');
    noteAppliedReport({
      kind: 'home',
      place: {
        host: 'cloud',
        account: { server, accountId: 'thread-hooks' },
        workspaceId: `thread-hooks-${++nextWorkspace}`,
      },
    });
  });

  afterEach(() => {
    cleanup();
    _resetAppliedWindowView();
  });

  test('useAgentThreads keeps one snapshot across renders and re-renders with the next one on a store change', () => {
    const { result, rerender } = renderHook(() => useAgentThreads());
    const before = result.current;
    expect(before).toEqual([]);

    rerender();
    expect(result.current).toBe(before);

    push(info('hooks-a', 'First'));
    expect(result.current).not.toBe(before);
    expect(result.current.map((t) => t.title)).toContain('First');
  });

  test('useAgentThread follows its thread through the store', () => {
    const { result, rerender } = renderHook(() => useAgentThread('hooks-b'));
    expect(result.current).toBeNull();

    push(info('hooks-b', 'Before'));
    const loaded = result.current;
    expect(loaded?.info.title).toBe('Before');

    rerender();
    expect(result.current).toBe(loaded);

    push(info('hooks-b', 'After'));
    expect(result.current?.info.title).toBe('After');
  });

  test('useOpenAgentThreadTabs re-renders with a thread pushed after mount', () => {
    const { result, rerender } = renderHook(() => useOpenAgentThreadTabs());
    const before = result.current;
    expect(before).toEqual([]);

    rerender();
    expect(result.current).toBe(before);

    push(info('hooks-c', 'Tab'));
    expect(result.current.map((t) => t.threadId)).toContain('hooks-c');
  });

  test('useAgentThreadConnection and useAgentThreadScope read the store before any URL is set', () => {
    expect(renderHook(() => useAgentThreadConnection()).result.current).toBe('idle');
    expect(renderHook(() => useAgentThreadScope()).result.current).toBeNull();
  });
});
