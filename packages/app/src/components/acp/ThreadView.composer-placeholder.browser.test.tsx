import type { ThreadInfo } from '@inkeep/openknowledge-core/acp/thread-protocol';
import { act, cleanup, screen } from '@testing-library/react';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { TooltipProvider } from '@/components/ui/tooltip';
import { SUGGESTION_FADE_MS, SUGGESTION_HOLD_MS } from '@/hooks/use-rotating-suggestion';
import { renderWithI18n } from '../../../tests/foundation/render-with-i18n.test-helper';
import { ThreadView } from './ThreadView';

const render = (ui: Parameters<typeof renderWithI18n>[0]) => {
  return renderWithI18n(<TooltipProvider>{ui}</TooltipProvider>);
};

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

function placeholderText(): string {
  return (
    screen
      .getByTestId('agent-thread-composer-placeholder')
      .querySelector('[data-rotating-placeholder]')
      ?.getAttribute('data-rotating-placeholder') ?? ''
  );
}

function composerDescription(): string | null {
  const ids = screen.getByTestId('agent-thread-composer').getAttribute('aria-describedby');
  if (ids === null) return null;
  return ids
    .split(' ')
    .map((id) => document.getElementById(id)?.textContent ?? `<missing ${id}>`)
    .join(' ');
}

function advanceOnePhrase(): void {
  act(() => {
    vi.advanceTimersByTime(SUGGESTION_HOLD_MS);
  });
  act(() => {
    vi.advanceTimersByTime(SUGGESTION_FADE_MS);
  });
}

function collectPhrases(count: number): string[] {
  const seen = [placeholderText()];
  for (let i = 1; i < count; i++) {
    advanceOnePhrase();
    seen.push(placeholderText());
  }
  return seen;
}

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

describe('ACP composer placeholder', () => {
  test('opens on the plain message prompt once the agent is ready', () => {
    render(<ThreadView info={info()} />);

    expect(placeholderText()).toBe('Message Claude');
  });

  test('rotates through the mention hint and back around', () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    render(<ThreadView info={info()} />);

    expect(collectPhrases(3)).toEqual([
      'Message Claude',
      "Type '@' to mention a page",
      'Message Claude',
    ]);
  });

  test('offers the slash hint only when the agent reports commands', () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    render(
      <ThreadView
        info={info({ availableCommands: [{ name: 'review', description: 'Review the diff' }] })}
      />,
    );

    expect(collectPhrases(4)).toEqual([
      'Message Claude',
      "Type '@' to mention a page",
      "Type '/' for commands",
      'Message Claude',
    ]);
  });

  test('holds the sign-in prompt instead of rotating while auth is pending', () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    render(<ThreadView info={info({ status: 'auth_required' })} />);

    expect(placeholderText()).toBe('Sign in to Claude first');

    advanceOnePhrase();

    expect(placeholderText()).toBe('Sign in to Claude first');
  });

  test('holds the resume prompt on an archived thread', () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    render(<ThreadView info={info({ archived: true })} />);

    expect(placeholderText()).toBe('Pick up where you left off');

    advanceOnePhrase();

    expect(placeholderText()).toBe('Pick up where you left off');
  });

  test('holds a plain prompt while the agent is still starting', () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    render(<ThreadView info={info({ status: 'spawning' })} />);

    expect(placeholderText()).toBe('Message Claude');

    advanceOnePhrase();

    expect(placeholderText()).toBe('Message Claude');
  });

  test('describes both triggers to assistive tech when the agent reports commands', () => {
    render(
      <ThreadView
        info={info({ availableCommands: [{ name: 'review', description: 'Review the diff' }] })}
      />,
    );

    expect(composerDescription()).toBe("Type '@' to mention a page and Type '/' for commands");
  });

  test('describes only the mention trigger when the agent reports no commands', () => {
    render(<ThreadView info={info()} />);

    expect(composerDescription()).toBe("Type '@' to mention a page");
  });

  test('drops the description and its hint text while the composer is not accepting prompts', () => {
    render(<ThreadView info={info({ status: 'auth_required' })} />);

    expect(composerDescription()).toBeNull();
    expect(screen.queryByText("Type '@' to mention a page")).toBeNull();
  });
});
