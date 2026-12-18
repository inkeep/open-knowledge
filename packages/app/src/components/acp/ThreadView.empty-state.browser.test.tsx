import type { ThreadInfo } from '@inkeep/openknowledge-core/acp/thread-protocol';
import { I18nProvider } from '@lingui/react';
import { act, cleanup, screen, waitFor } from '@testing-library/react';
import { useLayoutEffect } from 'react';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { TooltipProvider } from '@/components/ui/tooltip';
import { getAgentThreadClient } from '@/lib/acp/thread-client';
import type { ThreadRenderModel } from '@/lib/acp/thread-event-model';
import { i18n } from '@/lib/i18n';
import { textWithoutIcons } from '@/test-utils/exact-text.test-helper';
import { render as renderWithQueries } from '@/test-utils/render-with-queries.test-helper';
import { withAppStylesheet } from '../../../tests/foundation/theme-cases.test-helper';
import { ThreadView } from './ThreadView';

function render(ui: Parameters<typeof renderWithQueries>[0]) {
  return renderWithQueries(ui, {
    wrapper: ({ children }) => (
      <I18nProvider i18n={i18n}>
        <TooltipProvider>{children}</TooltipProvider>
      </I18nProvider>
    ),
  });
}

function ReadyRowCommitRecorder({ commits }: { commits: (string | null)[] }) {
  useLayoutEffect(() => {
    const row = document.querySelector('[data-testid="agent-thread-ready"]');
    commits.push(row === null ? null : getComputedStyle(row).animationName);
  });
  return null;
}

function markOf(testId: string): Element {
  const mark = screen.getByTestId(testId).firstElementChild;
  expect(mark?.tagName.toLowerCase()).toBe('svg');
  if (mark === null) throw new Error(`no mark inside ${testId}`);
  return mark;
}

function signedOutModel(): ThreadRenderModel {
  return {
    items: [
      {
        kind: 'notice',
        text: '',
        tone: 'error',
        failure: { reason: 'auth-required', agentMessage: 'sign in required' },
        attempts: 1,
      },
    ],
    plan: [],
    turnActive: false,
    turns: [],
    tokenUsage: null,
    terminals: {},
    permissionsByToolCall: {},
    toolCallSpans: {},
    thoughtSpans: {},
  };
}

function endSettleAnimation(element: HTMLElement): void {
  act(() => {
    for (const name of ['animationend', 'webkitAnimationEnd']) {
      element.dispatchEvent(new Event(name, { bubbles: true }));
    }
  });
}

withAppStylesheet();

function info(overrides?: Partial<ThreadInfo>): ThreadInfo {
  return {
    threadId: 'thread-1',
    agent: { id: 'claude', name: 'Claude Agent', source: 'registry' },
    title: 'Test thread',
    status: 'ready',
    createdAt: 1,
    lastActivityAt: 2,
    lastSeq: 5,
    archived: false,
    ...overrides,
  };
}

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe('ACP thread empty state', () => {
  test('invites the user in once the agent is ready', () => {
    render(<ThreadView info={info()} />);

    expect(textWithoutIcons(screen.getByTestId('agent-thread-ready'))).toBe(
      'What should we work on?',
    );
  });

  test('skips the settle when an already-ready thread is re-opened', () => {
    render(<ThreadView info={info()} />);

    expect(getComputedStyle(screen.getByTestId('agent-thread-ready')).animationName).not.toContain(
      'agent-ready-settle',
    );
  });

  test('settles when the ready row first mounts after the sign-in card', () => {
    const signedOut = vi
      .spyOn(getAgentThreadClient(), 'getThreadModel')
      .mockReturnValue(signedOutModel());
    const view = render(<ThreadView info={info({ status: 'auth_required' })} />);

    expect(screen.queryByTestId('agent-thread-ready')).toBeNull();

    signedOut.mockRestore();
    view.rerender(<ThreadView info={info({ status: 'ready' })} />);

    expect(getComputedStyle(screen.getByTestId('agent-thread-ready')).animationName).toContain(
      'agent-ready-settle',
    );
  });

  test('carries the settle on the commit that first shows the ready row', () => {
    const commits: (string | null)[] = [];
    const view = render(
      <>
        <ThreadView info={info({ status: 'spawning' })} />
        <ReadyRowCommitRecorder commits={commits} />
      </>,
    );

    expect(commits.at(-1)).toBeNull();

    view.rerender(
      <>
        <ThreadView info={info({ status: 'ready' })} />
        <ReadyRowCommitRecorder commits={commits} />
      </>,
    );

    const firstCommitShowingTheRow = commits.find((entry) => entry !== null);
    expect(firstCommitShowingTheRow).toContain('agent-ready-settle');
  });

  test('applies the settle when the agent finishes starting', () => {
    const view = render(<ThreadView info={info({ status: 'spawning' })} />);

    expect(screen.queryByTestId('agent-thread-ready')).toBeNull();

    view.rerender(<ThreadView info={info({ status: 'ready' })} />);

    expect(getComputedStyle(screen.getByTestId('agent-thread-ready')).animationName).toContain(
      'agent-ready-settle',
    );
  });

  test('drops the settle class once it has played, so re-showing cannot replay it', async () => {
    const view = render(<ThreadView info={info({ status: 'spawning' })} />);
    view.rerender(<ThreadView info={info({ status: 'ready' })} />);

    const row = screen.getByTestId('agent-thread-ready');
    expect(getComputedStyle(row).animationName).toContain('agent-ready-settle');

    endSettleAnimation(row);

    await waitFor(() => {
      expect(
        getComputedStyle(screen.getByTestId('agent-thread-ready')).animationName,
      ).not.toContain('agent-ready-settle');
    });
  });

  test('keeps the settle pending while the row has not painted, so a hidden tab still plays it', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const view = render(<ThreadView info={info({ status: 'spawning' })} />);
      view.rerender(<ThreadView info={info({ status: 'ready' })} />);

      const row = screen.getByTestId('agent-thread-ready');

      act(() => {
        vi.advanceTimersByTime(5_000);
      });

      expect(getComputedStyle(row).animationName).toContain('agent-ready-settle');
    } finally {
      vi.useRealTimers();
    }
  });

  test('shows the mark in colour while the thread waits on sign-in', () => {
    render(<ThreadView info={info({ status: 'auth_required' })} />);

    expect(screen.getByTestId('agent-thread-auth-action')).not.toBeNull();
    const mark = getComputedStyle(markOf('agent-thread-auth-offer'));
    expect(mark.opacity).toBe('1');
    expect(mark.filter).toBe('none');
  });

  test('keeps the mark grey on a thread that is not usable', () => {
    render(<ThreadView info={info({ status: 'error' })} />);

    expect(screen.getByTestId('agent-thread-auth-action')).not.toBeNull();
    const mark = getComputedStyle(markOf('agent-thread-auth-offer'));
    expect(mark.opacity).toBe('0.25');
    expect(mark.filter).toContain('grayscale(1)');
  });

  test('shows the agent mark beside the invitation, at full colour rather than the disabled grey', () => {
    render(<ThreadView info={info()} />);

    const mark = markOf('agent-thread-ready');
    const style = getComputedStyle(mark);
    expect(style.opacity).toBe('1');
    expect(style.filter).toBe('none');
    const size = Number.parseFloat(getComputedStyle(document.documentElement).fontSize) * 1.5;
    expect(mark.getBoundingClientRect().width).toBe(size);
    expect(mark.getBoundingClientRect().height).toBe(size);
  });

  test('keeps the starting mark grey, which the colour rule calls the not-usable state', () => {
    render(<ThreadView info={info({ status: 'spawning' })} />);

    const mark = markOf('agent-thread-starting-empty-state');
    for (const animation of mark.getAnimations()) animation.cancel();
    const style = getComputedStyle(mark);
    expect(style.opacity).toBe('0.25');
    expect(style.filter).toContain('grayscale(1)');
  });

  test('keeps the starting treatment while the agent spawns', () => {
    render(<ThreadView info={info({ status: 'spawning' })} />);

    expect(screen.queryByTestId('agent-thread-ready')).toBeNull();
    expect(screen.getByTestId('agent-thread-transcript').textContent).toContain('Starting Claude');
  });

  test('does not show the invitation on an archived thread', () => {
    render(<ThreadView info={info({ archived: true })} />);

    expect(screen.queryByTestId('agent-thread-ready')).toBeNull();
  });
});
