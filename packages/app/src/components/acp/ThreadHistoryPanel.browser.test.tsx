import type { ThreadInfo } from '@inkeep/openknowledge-core/acp/thread-protocol';
import { act, cleanup, fireEvent, screen, within } from '@testing-library/react';
import { type ReactElement, useState } from 'react';
import { afterEach, beforeEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { TooltipProvider } from '@/components/ui/tooltip';
import { noteAgentHostAnswer, subscribeWindowReportTaken } from '@/lib/acp/agent-host';
import { getAgentThreadClient, type ThreadListStatus } from '@/lib/acp/thread-client';
import { renderWithI18n } from '../../../tests/foundation/render-with-i18n.test-helper';
import { withAppStylesheet } from '../../../tests/foundation/theme-cases.test-helper';
import {
  ThreadHistoryPanel,
  ThreadHistorySearchProvider,
  ThreadHistoryToggle,
} from './ThreadHistoryPanel';

type Bounds = Pick<DOMRectReadOnly, 'top' | 'right' | 'bottom' | 'left'>;
type Paint = ReturnType<typeof readPaint>;
type PaintBoundary = { bounds: Bounds; clipX: boolean; clipY: boolean };

withAppStylesheet();

function readPaint(element: Element) {
  const style = getComputedStyle(element);
  return {
    shadow: style.boxShadow,
    outline: [style.outlineStyle, style.outlineWidth, style.outlineOffset, style.outlineColor].join(
      ' ',
    ),
  };
}

function ancestors(element: Element): Element[] {
  const elements: Element[] = [];
  for (let current: Element | null = element; current !== null; current = current.parentElement) {
    elements.push(current);
  }
  return elements;
}

function hasInk(color: string): boolean {
  const context = new OffscreenCanvas(1, 1).getContext('2d');
  if (context === null) throw new Error('The browser did not supply a color reader');
  context.fillStyle = color;
  context.fillRect(0, 0, 1, 1);
  return context.getImageData(0, 0, 1, 1).data.some((value, index) => index === 3 && value > 0);
}

function shadowBounds(element: Element, shadow: string): Bounds[] {
  if (shadow === 'none') return [];
  const rect = element.getBoundingClientRect();
  return shadow.split(/,(?![^()]*\))/).flatMap((layer) => {
    const color = layer
      .replace(/-?(?:\d*\.)?\d+px/g, '')
      .replace(/\binset\b/g, '')
      .trim();
    if (!hasInk(color)) return [];
    if (layer.includes('inset')) return [rect];
    const [x = 0, y = 0, blur = 0, spread = 0] = Array.from(
      layer.matchAll(/(-?(?:\d*\.)?\d+)px/g),
      (match) => Number(match[1]),
    );
    const extent = Math.max(0, spread + blur);
    return [
      {
        left: rect.left + x - extent,
        right: rect.right + x + extent,
        top: rect.top + y - extent,
        bottom: rect.bottom + y + extent,
      },
    ];
  });
}

function focusBounds(element: Element, before: Paint): Bounds[] {
  const style = getComputedStyle(element);
  const current = readPaint(element);
  const bounds = current.shadow === before.shadow ? [] : shadowBounds(element, current.shadow);
  if (
    current.outline !== before.outline &&
    style.outlineStyle !== 'none' &&
    style.outlineStyle !== 'hidden' &&
    Number.parseFloat(style.outlineWidth) > 0 &&
    hasInk(style.outlineColor)
  ) {
    const rect = element.getBoundingClientRect();
    const extent = Math.max(
      0,
      Number.parseFloat(style.outlineWidth) + Number.parseFloat(style.outlineOffset),
    );
    bounds.push({
      left: rect.left - extent,
      right: rect.right + extent,
      top: rect.top - extent,
      bottom: rect.bottom + extent,
    });
  }
  return bounds;
}

function paintBoundary(element: Element): PaintBoundary | null {
  const style = getComputedStyle(element);
  const containsPaint =
    style.contentVisibility !== 'visible' ||
    style.contain.split(' ').some((value) => ['paint', 'strict', 'content'].includes(value));
  const clipX = containsPaint || style.overflowX !== 'visible';
  const clipY = containsPaint || style.overflowY !== 'visible';
  if (!clipX && !clipY) return null;
  const rect = element.getBoundingClientRect();
  const clipMargin = style.overflowClipMargin.split(' ');
  const marginLength = clipMargin.find((value) => value.endsWith('px'));
  const margin = marginLength === undefined ? 0 : Number.parseFloat(marginLength);
  const borderBox = clipMargin.includes('border-box');
  const contentBox = clipMargin.includes('content-box');
  const inset = (side: string, overflow: string) => {
    const clipsAtPadding = !['visible', 'clip'].includes(overflow);
    return (
      (borderBox && !clipsAtPadding
        ? 0
        : Number.parseFloat(style.getPropertyValue(`border-${side}-width`))) +
      (contentBox && !clipsAtPadding
        ? Number.parseFloat(style.getPropertyValue(`padding-${side}`))
        : 0) -
      (clipsAtPadding ? 0 : margin)
    );
  };
  return {
    bounds: {
      left: rect.left + inset('left', style.overflowX),
      right: rect.right - inset('right', style.overflowX),
      top: rect.top + inset('top', style.overflowY),
      bottom: rect.bottom - inset('bottom', style.overflowY),
    },
    clipX,
    clipY,
  };
}

function clippedEdges(ink: Bounds, { bounds, clipX, clipY }: PaintBoundary): string[] {
  return [
    ...(clipX && ink.left < bounds.left ? ['left'] : []),
    ...(clipX && ink.right > bounds.right ? ['right'] : []),
    ...(clipY && ink.top < bounds.top ? ['top'] : []),
    ...(clipY && ink.bottom > bounds.bottom ? ['bottom'] : []),
  ];
}

function mount(children: ReactElement) {
  const root = document.documentElement;
  const dark = root.classList.contains('dark');
  const colorTheme = root.getAttribute('data-color-theme');
  const colorScheme = root.style.colorScheme;
  onTestFinished(() => {
    root.classList.toggle('dark', dark);
    if (colorTheme === null) root.removeAttribute('data-color-theme');
    else root.setAttribute('data-color-theme', colorTheme);
    root.style.colorScheme = colorScheme;
  });
  root.classList.remove('dark');
  root.removeAttribute('data-color-theme');
  root.style.colorScheme = 'light';
  renderWithI18n(
    <TooltipProvider>
      <div tabIndex={-1} data-testid="history-focus-start" />
      <div
        className="h-80 w-64 bg-sidebar p-4 text-sidebar-foreground"
        data-testid="history-focus-surface"
      >
        {children}
      </div>
    </TooltipProvider>,
  );
  screen.getByTestId('history-focus-start').focus();
}

async function expectUnclippedFocus(target: HTMLElement, focus: () => Promise<void>) {
  await document.fonts.ready;
  await expect.poll(() => target.checkVisibility({ contentVisibilityAuto: true })).toBe(true);
  const before = ancestors(target).map((element) => ({ element, paint: readPaint(element) }));
  await focus();
  await expect.element(target).toHaveFocus();
  expect(target.matches(':focus-visible')).toBe(true);

  const cues = before.flatMap(({ element, paint }) =>
    focusBounds(element, paint).map((bounds) => ({ element, bounds })),
  );
  expect(cues.length, 'Keyboard focus produces a nontransparent shadow or outline').toBeGreaterThan(
    0,
  );
  const clipped = cues.flatMap(({ element, bounds }) =>
    ancestors(element)
      .slice(1)
      .flatMap((ancestor) => {
        const boundary = paintBoundary(ancestor);
        if (boundary === null) return [];
        const edges = clippedEdges(bounds, boundary);
        return edges.length === 0
          ? []
          : [
              {
                owner: element.getAttribute('data-testid') ?? element.tagName,
                ancestor: ancestor.getAttribute('data-sidebar') ?? ancestor.tagName,
                edges,
              },
            ];
      }),
  );
  expect(clipped, 'Every edge of the keyboard focus cue clears ancestor paint clipping').toEqual(
    [],
  );
}

describe('ThreadHistoryPanel keyboard focus', () => {
  test('keeps the history row focus ring inside every ancestor paint boundary', async () => {
    const thread: ThreadInfo = {
      threadId: 'focus-chat',
      agent: { id: 'codex-acp', name: 'Codex', source: 'registry' },
      title: 'Focus observation chat',
      status: 'exited',
      createdAt: 1,
      lastActivityAt: 2,
      lastSeq: 5,
      archived: true,
    };
    mount(
      <ThreadHistorySearchProvider scope="focus-ring-fixture">
        <ThreadHistoryPanel
          threads={[thread]}
          listStatus="loaded"
          openThreadIds={new Set()}
          activeThreadId={null}
          onSelectThread={() => {}}
          mode="docked"
          panelId="focus-ring-history"
          onDismiss={() => {}}
        />
      </ThreadHistorySearchProvider>,
    );
    await expectUnclippedFocus(
      screen.getByTestId('agent-thread-history-open-focus-chat'),
      async () => {
        await userEvent.tab();
        await userEvent.tab();
      },
    );
  });

  test('keeps focused history ink visible while distant rows stay deferred', async () => {
    const threads: ThreadInfo[] = Array.from({ length: 512 }, (_, index) => ({
      threadId: `focus-${String(index).padStart(3, '0')}`,
      agent: { id: 'codex-acp', name: 'Codex', source: 'registry' },
      title: `Focus observation chat ${index}`,
      status: 'exited',
      createdAt: 1,
      lastActivityAt: 2,
      lastSeq: 5,
      archived: true,
    }));
    mount(
      <ThreadHistorySearchProvider scope="focus-ring-long-roster">
        <ThreadHistoryPanel
          threads={threads}
          listStatus="loaded"
          openThreadIds={new Set()}
          activeThreadId={null}
          onSelectThread={() => {}}
          mode="docked"
          panelId="focus-ring-long-history"
          onDismiss={() => {}}
        />
      </ThreadHistorySearchProvider>,
    );
    await document.fonts.ready;
    const panel = screen.getByTestId('agent-thread-history-panel');
    const content = panel.querySelector<HTMLElement>('[data-sidebar="content"]');
    if (content === null) throw new Error('Expected the real history scroll container');
    const target = screen.getByTestId('agent-thread-history-open-focus-000');
    const row = target.closest('li');
    if (row === null) throw new Error('Expected the focused history row');
    const distant = screen.getByTestId('agent-thread-history-open-focus-511');
    const distantRow = distant.closest('li');
    if (distantRow === null) throw new Error('Expected the distant history row');
    expect(distantRow.getBoundingClientRect().top).toBeGreaterThan(
      content.getBoundingClientRect().bottom,
    );
    expect(distant.checkVisibility()).toBe(true);
    await expect.poll(() => distant.checkVisibility({ contentVisibilityAuto: true })).toBe(false);
    expect(row.getBoundingClientRect().top).toBeGreaterThanOrEqual(
      content.getBoundingClientRect().top,
    );
    expect(row.getBoundingClientRect().bottom).toBeLessThanOrEqual(
      content.getBoundingClientRect().bottom,
    );
    await expect.poll(() => target.checkVisibility({ contentVisibilityAuto: true })).toBe(true);
    const measure = () => {
      const rowBounds = row.getBoundingClientRect();
      const buttonBounds = target.getBoundingClientRect();
      return {
        row: { width: rowBounds.width, height: rowBounds.height },
        button: { width: buttonBounds.width, height: buttonBounds.height },
        scrollHeight: content.scrollHeight,
      };
    };
    const beforeFocus = measure();

    await expectUnclippedFocus(target, async () => {
      await userEvent.tab();
      await userEvent.tab();
      await expect.element(target).toHaveFocus();
      const focusedGeometry = measure();
      expect(focusedGeometry).toEqual(beforeFocus);
      expect(distant.checkVisibility()).toBe(true);
      expect(distant.checkVisibility({ contentVisibilityAuto: true })).toBe(false);
    });
  });
});

function ChangingListStatus({ next }: { next: ThreadListStatus }) {
  const [listStatus, setListStatus] = useState<ThreadListStatus>('loading');
  return (
    <ThreadHistorySearchProvider scope="changing-list-status">
      <button type="button" onClick={() => setListStatus(next)}>
        Change list status
      </button>
      <ThreadHistoryPanel
        threads={[]}
        listStatus={listStatus}
        openThreadIds={new Set()}
        activeThreadId={null}
        onSelectThread={() => {}}
        mode="docked"
        panelId="changing-list-status-history"
        onDismiss={() => {}}
      />
    </ThreadHistorySearchProvider>
  );
}

describe('ThreadHistoryPanel without an agent service', () => {
  test('says the agent service did not start instead of reporting no chats, and offers a retry', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    onTestFinished(() => warn.mockRestore());
    let retries = 0;
    onTestFinished(subscribeWindowReportTaken(() => retries++));
    noteAgentHostAnswer(null);
    onTestFinished(() =>
      noteAgentHostAnswer({ threadUrl: 'ws://127.0.0.1:1/threads', apiBase: '', token: '' }),
    );
    mount(
      <ThreadHistorySearchProvider scope="agent-service-outage">
        <ThreadHistoryPanel
          threads={[]}
          listStatus="loading"
          openThreadIds={new Set()}
          activeThreadId={null}
          onSelectThread={() => {}}
          mode="docked"
          panelId="agent-service-outage-history"
          onDismiss={() => {}}
        />
      </ThreadHistorySearchProvider>,
    );

    await expect
      .element(
        page.getByRole('heading', {
          name: "The agent service didn't start. Retry, or restart the app.",
        }),
      )
      .toBeVisible();
    expect(screen.queryByText('No chats yet.')).toBeNull();
    await userEvent.click(page.getByRole('button', { name: 'Retry' }));
    expect(retries).toBe(1);

    noteAgentHostAnswer({ threadUrl: 'ws://127.0.0.1:1/threads', apiBase: '', token: '' });
    await expect.poll(() => page.getByRole('status').element().textContent).toBe('');
  });

  test('stays blank until the first list of chats arrives, then reports no chats', async () => {
    mount(<ChangingListStatus next="loaded" />);

    await expect
      .element(page.getByRole('searchbox', { name: 'Search chat history' }))
      .toBeVisible();
    expect(page.getByRole('status').element().textContent).toBe('');
    await expect.element(page.getByRole('status')).toHaveAttribute('aria-busy', 'true');

    await userEvent.click(page.getByRole('button', { name: 'Change list status' }));
    await expect.element(page.getByRole('heading', { name: 'No chats yet.' })).toBeVisible();
    await expect.element(page.getByRole('status')).toHaveAttribute('aria-busy', 'false');
  });

  test('says it could not connect when the connection fails before the first list', async () => {
    mount(<ChangingListStatus next="unreachable" />);

    await userEvent.click(page.getByRole('button', { name: 'Change list status' }));
    await expect
      .element(page.getByRole('heading', { name: /^Couldn't connect to the agent service\./ }))
      .toBeVisible();
    expect(screen.queryByText('No chats yet.')).toBeNull();
  });

  test('moves focus to the history search when a successful retry removes the Retry button', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    onTestFinished(() => warn.mockRestore());
    noteAgentHostAnswer(null);
    onTestFinished(() =>
      noteAgentHostAnswer({ threadUrl: 'ws://127.0.0.1:1/threads', apiBase: '', token: '' }),
    );
    mount(
      <ThreadHistorySearchProvider scope="agent-service-retry-focus">
        <ThreadHistoryPanel
          threads={[]}
          listStatus="loading"
          openThreadIds={new Set()}
          activeThreadId={null}
          onSelectThread={() => {}}
          mode="docked"
          panelId="agent-service-retry-focus-history"
          onDismiss={() => {}}
        />
      </ThreadHistorySearchProvider>,
    );
    const retry = page.getByRole('button', { name: 'Retry' });
    await userEvent.click(retry);
    await expect.element(retry).toHaveFocus();

    noteAgentHostAnswer({ threadUrl: 'ws://127.0.0.1:1/threads', apiBase: '', token: '' });

    await expect.element(retry).not.toBeInTheDocument();
    await expect
      .element(page.getByRole('searchbox', { name: 'Search chat history' }))
      .toHaveFocus();
  });
});

describe('ThreadHistoryPanel delete confirmation', () => {
  test.each(['before dialog focus', 'after dialog focus'] as const)(
    'Escape %s closes only the dialog and keeps history open',
    async (timing) => {
      const thread: ThreadInfo = {
        threadId: 'old-chat',
        agent: { id: 'codex-acp', name: 'Codex', source: 'registry' },
        title: 'Old chat',
        status: 'exited',
        createdAt: 1,
        lastActivityAt: 2,
        lastSeq: 5,
        archived: true,
      };
      const dismissals: string[] = [];
      mount(
        <ThreadHistorySearchProvider scope="delete-escape-fixture">
          <ThreadHistoryPanel
            threads={[thread]}
            listStatus="loaded"
            openThreadIds={new Set()}
            activeThreadId={null}
            onSelectThread={() => {}}
            mode="docked"
            panelId="delete-escape-history"
            onDismiss={(reason) => dismissals.push(reason)}
          />
        </ThreadHistorySearchProvider>,
      );

      await userEvent.hover(page.getByTestId('agent-thread-history-open-old-chat'));
      const deleteButton = screen.getByTestId('agent-thread-history-delete-old-chat');
      const heldFrames = new Map<number, FrameRequestCallback>();
      if (timing === 'before dialog focus') {
        const requestFrame = window.requestAnimationFrame.bind(window);
        const cancelFrame = window.cancelAnimationFrame.bind(window);
        onTestFinished(() => {
          vi.restoreAllMocks();
        });
        deleteButton.addEventListener(
          'click',
          () => {
            vi.spyOn(window, 'requestAnimationFrame').mockImplementation((callback) => {
              const id = requestFrame(() => {});
              cancelFrame(id);
              heldFrames.set(id, callback);
              return id;
            });
            vi.spyOn(window, 'cancelAnimationFrame').mockImplementation((id) => {
              heldFrames.delete(id);
              cancelFrame(id);
            });
          },
          { once: true, capture: true },
        );
      }
      await userEvent.click(page.getByTestId('agent-thread-history-delete-old-chat'));
      await expect.element(page.getByRole('alertdialog', { name: 'Delete chat?' })).toBeVisible();
      if (timing === 'before dialog focus') {
        expect(heldFrames.size).toBeGreaterThan(0);
        expect(document.activeElement).toBe(deleteButton);
      } else {
        await expect
          .element(page.getByRole('button', { name: 'Cancel', exact: true }))
          .toHaveFocus();
      }

      await userEvent.keyboard('{Escape}');

      await expect.element(page.getByRole('alertdialog')).not.toBeInTheDocument();
      expect(dismissals).toEqual([]);
      expect(screen.getByTestId('agent-thread-history-panel')).toBeDefined();
      vi.restoreAllMocks();
      screen.getByRole('searchbox', { name: 'Search chat history' }).focus();
      await userEvent.keyboard('{Escape}');
      expect(dismissals).toEqual(['explicit']);
    },
  );
});

function thread(overrides?: Partial<ThreadInfo>): ThreadInfo {
  return {
    threadId: 't1',
    agent: { id: 'claude-acp', name: 'Claude', source: 'registry' },
    title: 'First prompt title',
    status: 'exited',
    createdAt: 1,
    lastActivityAt: 2,
    lastSeq: 5,
    archived: true,
    ...overrides,
  };
}

function render(ui: Parameters<typeof renderWithI18n>[0]) {
  return renderWithI18n(<TooltipProvider>{ui}</TooltipProvider>);
}

function HistoryHarness({
  threads,
  openThreadIds = new Set(),
  activeThreadId = null,
  onSelectThread = () => {},
  scope = 'project-a',
}: {
  threads: readonly ThreadInfo[];
  openThreadIds?: ReadonlySet<string>;
  activeThreadId?: string | null;
  onSelectThread?: (threadId: string) => void;
  scope?: string;
}) {
  const [open, setOpen] = useState(false);
  return (
    <ThreadHistorySearchProvider scope={scope}>
      <ThreadHistoryToggle open={open} panelId="history-panel-test" onOpenChange={setOpen} />
      {open ? (
        <ThreadHistoryPanel
          threads={threads}
          listStatus="loaded"
          openThreadIds={openThreadIds}
          activeThreadId={activeThreadId}
          onSelectThread={onSelectThread}
          mode="cover"
          panelId="history-panel-test"
          onDismiss={() => setOpen(false)}
        />
      ) : null}
    </ThreadHistorySearchProvider>
  );
}

async function openMenu(
  openThreadIds: ReadonlySet<string> = new Set(),
  onSelectThread: (threadId: string) => void = () => {},
) {
  render(
    <HistoryHarness
      threads={[thread()]}
      openThreadIds={openThreadIds}
      activeThreadId={null}
      onSelectThread={onSelectThread}
    />,
  );
  await userEvent.click(page.getByRole('button', { name: 'Chat history' }));
}

const renameThread = vi.fn<(threadId: string, title: string) => void>();
const deleteThread = vi.fn<(threadId: string) => void>();

beforeEach(() => {
  const client = getAgentThreadClient();
  vi.spyOn(client, 'renameThread').mockImplementation(renameThread);
  vi.spyOn(client, 'deleteThread').mockImplementation(deleteThread);
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  renameThread.mockClear();
  deleteThread.mockClear();
});

describe('ThreadHistoryPanel rename', () => {
  test('cover mode has a back action that dismisses history', async () => {
    await openMenu();

    expect(screen.getByRole('heading', { name: 'Chat history' })).toBeDefined();
    await userEvent.click(page.getByRole('button', { name: 'Back' }));

    expect(screen.queryByTestId('agent-thread-history-panel')).toBeNull();
  });

  test('uses the shared sidebar menu anatomy without file-sidebar state', async () => {
    await openMenu();

    const panel = screen.getByTestId('agent-thread-history-panel');
    const row = screen.getByTestId('agent-thread-history-open-t1');
    const action = screen.getByTestId('agent-thread-history-rename-t1');

    expect(panel.querySelector('[data-sidebar="header"]')).not.toBeNull();
    expect(panel.querySelector('[data-sidebar="content"]')).not.toBeNull();
    expect(panel.querySelector('[data-sidebar="group"]')).not.toBeNull();
    expect(panel.querySelector('[data-sidebar="menu"]')).not.toBeNull();
    expect(row.getAttribute('data-sidebar')).toBe('menu-button');
    expect(row.closest('[data-sidebar="menu-item"]')).not.toBeNull();
    expect(action.closest('[data-sidebar="menu-action"]')).not.toBeNull();
  });

  test('renaming a chat saves on blur and seeds the field with the current title', async () => {
    await openMenu();
    await userEvent.hover(page.getByTestId('agent-thread-history-open-t1'));
    await userEvent.click(page.getByTestId('agent-thread-history-rename-t1'));

    const input = screen.getByTestId('agent-thread-history-rename-input') as HTMLInputElement;
    expect(input.value).toBe('First prompt title');
    expect(screen.queryByTestId('agent-thread-history-rename-save')).toBeNull();

    await userEvent.clear(input);
    await userEvent.type(input, 'Renamed chat');
    await userEvent.click(page.getByRole('searchbox', { name: 'Search chat history' }));

    expect(renameThread).toHaveBeenCalledWith('t1', 'Renamed chat');
    expect(screen.queryByTestId('agent-thread-history-rename-input')).toBeNull();
  });

  test('Enter commits and Escape abandons the edit', async () => {
    await openMenu();
    await userEvent.hover(page.getByTestId('agent-thread-history-open-t1'));
    await userEvent.click(page.getByTestId('agent-thread-history-rename-t1'));
    await userEvent.clear(page.getByTestId('agent-thread-history-rename-input'));
    await userEvent.type(
      screen.getByTestId('agent-thread-history-rename-input'),
      'Via enter{Enter}',
    );
    expect(renameThread).toHaveBeenCalledWith('t1', 'Via enter');

    await userEvent.hover(page.getByTestId('agent-thread-history-open-t1'));
    await userEvent.click(page.getByTestId('agent-thread-history-rename-t1'));
    await userEvent.type(page.getByTestId('agent-thread-history-rename-input'), '{Escape}');
    expect(screen.queryByTestId('agent-thread-history-rename-input')).toBeNull();
    expect(renameThread).toHaveBeenCalledTimes(1);
  });

  test('IME composition does not save or cancel a rename', async () => {
    await openMenu();
    await userEvent.hover(page.getByTestId('agent-thread-history-open-t1'));
    await userEvent.click(page.getByTestId('agent-thread-history-rename-t1'));
    const input = screen.getByTestId('agent-thread-history-rename-input');

    fireEvent.keyDown(input, { key: 'Enter', isComposing: true });
    expect(renameThread).not.toHaveBeenCalled();
    expect(screen.getByTestId('agent-thread-history-rename-input')).toBe(input);

    fireEvent.keyDown(input, { key: 'Escape', isComposing: true });
    expect(screen.getByTestId('agent-thread-history-rename-input')).toBe(input);
    expect(screen.getByRole('button', { name: 'Chat history' }).getAttribute('aria-expanded')).toBe(
      'true',
    );
  });

  test('row actions do not select the conversation', async () => {
    const onSelectThread = vi.fn((_threadId: string) => {});
    await openMenu(new Set(), onSelectThread);

    await userEvent.hover(page.getByTestId('agent-thread-history-open-t1'));
    await userEvent.click(page.getByTestId('agent-thread-history-rename-t1'));

    expect(onSelectThread).not.toHaveBeenCalled();
  });

  test('a blank name exits rename without replacing the title', async () => {
    await openMenu();
    await userEvent.hover(page.getByTestId('agent-thread-history-open-t1'));
    await userEvent.click(page.getByTestId('agent-thread-history-rename-t1'));
    await userEvent.clear(page.getByTestId('agent-thread-history-rename-input'));

    await userEvent.type(page.getByTestId('agent-thread-history-rename-input'), '{Enter}');
    expect(renameThread).not.toHaveBeenCalled();
    expect(screen.queryByTestId('agent-thread-history-rename-input')).toBeNull();
  });

  test('a chat open as a tab can still be renamed, though it cannot be deleted', async () => {
    await openMenu(new Set(['t1']));

    await userEvent.hover(page.getByTestId('agent-thread-history-open-t1'));
    await userEvent.click(page.getByTestId('agent-thread-history-rename-t1'));
    await userEvent.clear(page.getByTestId('agent-thread-history-rename-input'));
    await userEvent.type(
      screen.getByTestId('agent-thread-history-rename-input'),
      'Still renamable{Enter}',
    );
    expect(renameThread).toHaveBeenCalledWith('t1', 'Still renamable');

    fireEvent.click(screen.getByTestId('agent-thread-history-delete-t1'));
    expect(screen.queryByRole('alertdialog')).toBeNull();
    expect(deleteThread).not.toHaveBeenCalled();
  });

  test('a live chat keeps a disabled delete action until its tab is closed', async () => {
    render(
      <HistoryHarness
        threads={[thread({ archived: false })]}
        openThreadIds={new Set(['t1'])}
        activeThreadId="t1"
        onSelectThread={() => {}}
      />,
    );
    await userEvent.click(page.getByRole('button', { name: 'Chat history' }));

    expect(screen.getByTestId('agent-thread-history-rename-t1')).toBeDefined();
    const deleteAction = screen.getByTestId('agent-thread-history-delete-t1');
    expect(deleteAction.getAttribute('aria-disabled')).toBe('true');
    fireEvent.click(deleteAction);
    expect(screen.queryByRole('alertdialog')).toBeNull();
    expect(deleteThread).not.toHaveBeenCalled();
    expect(screen.getByTestId('agent-thread-history-open-t1').getAttribute('aria-current')).toBe(
      'true',
    );
  });

  test('deleting an archived chat requires confirmation in a dialog', async () => {
    const onSelectThread = vi.fn((_threadId: string) => {});
    await openMenu(new Set(), onSelectThread);

    await userEvent.hover(page.getByTestId('agent-thread-history-open-t1'));
    await userEvent.click(page.getByTestId('agent-thread-history-delete-t1'));

    const dialog = screen.getByRole('alertdialog');
    expect(within(dialog).getByRole('heading', { name: 'Delete chat?' })).toBeDefined();
    expect(dialog.textContent).toContain('First prompt title');
    expect(dialog.textContent).toContain('This action cannot be undone.');
    expect(screen.getByTestId('agent-thread-history-open-t1')).toBeDefined();
    expect(deleteThread).not.toHaveBeenCalled();
    expect(onSelectThread).not.toHaveBeenCalled();

    await userEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }));
    expect(screen.queryByRole('alertdialog')).toBeNull();
    expect(deleteThread).not.toHaveBeenCalled();

    await userEvent.hover(page.getByTestId('agent-thread-history-open-t1'));
    await userEvent.click(page.getByTestId('agent-thread-history-delete-t1'));
    await userEvent.click(
      within(screen.getByRole('alertdialog')).getByRole('button', { name: 'Delete' }),
    );
    expect(deleteThread).toHaveBeenCalledWith('t1');
  });
});

function panelTree(mode: 'cover' | 'docked', threads: readonly ThreadInfo[]) {
  return (
    <TooltipProvider>
      <ThreadHistorySearchProvider scope="project-a">
        <ThreadHistoryPanel
          threads={threads}
          listStatus="loaded"
          openThreadIds={new Set()}
          activeThreadId={null}
          onSelectThread={() => {}}
          mode={mode}
          panelId="history-panel-test"
          onDismiss={() => {}}
        />
      </ThreadHistorySearchProvider>
    </TooltipProvider>
  );
}

describe('ThreadHistoryPanel elapsed time', () => {
  test('relative activity keeps tracking elapsed time while the panel stays mounted', () => {
    vi.useFakeTimers();
    try {
      const start = new Date(2026, 8, 15, 12).getTime();
      vi.setSystemTime(start);
      renderWithI18n(panelTree('docked', [thread({ lastActivityAt: start })]));

      expect(screen.getByTestId('agent-thread-history-open-t1').textContent).toContain('now');

      act(() => {
        vi.advanceTimersByTime(120_000);
      });

      expect(screen.getByTestId('agent-thread-history-open-t1').textContent).toContain(
        '2 minutes ago',
      );
    } finally {
      vi.useRealTimers();
    }
  });

  test('a conversation crossing local midnight moves from Today to Older', () => {
    vi.useFakeTimers();
    try {
      const lateLastNight = new Date(2026, 8, 15, 23, 59).getTime();
      vi.setSystemTime(lateLastNight + 10_000);
      renderWithI18n(panelTree('docked', [thread({ lastActivityAt: lateLastNight })]));

      expect(screen.getByRole('list', { name: 'Today' })).toBeDefined();

      act(() => {
        vi.advanceTimersByTime(60_000);
      });

      expect(screen.queryByRole('list', { name: 'Today' })).toBeNull();
      expect(screen.getByRole('list', { name: 'Older' })).toBeDefined();
    } finally {
      vi.useRealTimers();
    }
  });

  test('a presentation-mode change neither moves focus nor commits a pending rename', async () => {
    const threads = [thread()];
    const view = renderWithI18n(panelTree('docked', threads));

    await userEvent.hover(page.getByTestId('agent-thread-history-open-t1'));
    await userEvent.click(page.getByTestId('agent-thread-history-rename-t1'));
    const input = screen.getByTestId('agent-thread-history-rename-input') as HTMLInputElement;
    await userEvent.clear(input);
    await userEvent.type(input, 'Half typed');
    expect(document.activeElement).toBe(input);

    view.rerender(panelTree('cover', threads));

    expect(document.activeElement).toBe(input);
    expect(renameThread).not.toHaveBeenCalled();
    expect(
      (screen.getByTestId('agent-thread-history-rename-input') as HTMLInputElement).value,
    ).toBe('Half typed');
  });
});

describe('ThreadHistoryPanel search', () => {
  test('title matching ignores case and surrounding whitespace across live and archived chats', async () => {
    render(
      <HistoryHarness
        threads={[
          thread({
            threadId: 'live-match',
            title: 'Architecture planning',
            archived: false,
          }),
          thread({
            threadId: 'archived-match',
            title: 'Past ARCHITECTURE review',
          }),
          thread({ threadId: 'nonmatch', title: 'Release checklist' }),
        ]}
        openThreadIds={new Set(['live-match'])}
        activeThreadId="live-match"
        onSelectThread={() => {}}
      />,
    );
    await userEvent.click(page.getByRole('button', { name: 'Chat history' }));

    await userEvent.type(
      screen.getByRole('searchbox', { name: 'Search chat history' }),
      '  aRcHi  ',
    );

    expect(screen.getByTestId('agent-thread-history-open-live-match')).toBeDefined();
    expect(screen.getByTestId('agent-thread-history-open-archived-match')).toBeDefined();
    expect(screen.queryByTestId('agent-thread-history-open-nonmatch')).toBeNull();
    expect(renameThread).not.toHaveBeenCalled();
    expect(deleteThread).not.toHaveBeenCalled();

    await userEvent.click(page.getByRole('button', { name: 'Clear history search' }));
    await userEvent.type(page.getByRole('searchbox', { name: 'Search chat history' }), '   ');
    expect(screen.getByTestId('agent-thread-history-open-nonmatch')).toBeDefined();
  });

  test('groups by local calendar date and orders activity with a stable thread tie-break', async () => {
    const now = new Date(2026, 8, 15, 12).getTime();
    const tiedActivity = new Date(2026, 8, 15, 9).getTime();
    vi.spyOn(Date, 'now').mockReturnValue(now);
    render(
      <HistoryHarness
        threads={[
          thread({
            threadId: 'older',
            title: 'Yesterday locally',
            lastActivityAt: new Date(2026, 8, 14, 23, 59).getTime(),
          }),
          thread({ threadId: 'today-b', title: 'Tie B', lastActivityAt: tiedActivity }),
          thread({
            threadId: 'today-newest',
            title: 'Newest today',
            lastActivityAt: new Date(2026, 8, 15, 11).getTime(),
          }),
          thread({ threadId: 'today-a', title: 'Tie A', lastActivityAt: tiedActivity }),
        ]}
      />,
    );
    await userEvent.click(page.getByRole('button', { name: 'Chat history' }));

    const today = screen.getByRole('list', { name: 'Today' });
    const older = screen.getByRole('list', { name: 'Older' });
    expect(
      within(today)
        .getAllByTestId(/^agent-thread-history-open-/)
        .map((row) => row.getAttribute('data-testid')),
    ).toEqual([
      'agent-thread-history-open-today-newest',
      'agent-thread-history-open-today-a',
      'agent-thread-history-open-today-b',
    ]);
    expect(within(older).getByTestId('agent-thread-history-open-older')).toBeDefined();
  });

  test('distinguishes no matches from empty history and clears without changing selection', async () => {
    const onSelectThread = vi.fn((_threadId: string) => {});
    const { rerender } = render(
      <HistoryHarness
        threads={[thread({ lastActivityAt: Date.now() })]}
        activeThreadId="t1"
        onSelectThread={onSelectThread}
      />,
    );
    await userEvent.click(page.getByRole('button', { name: 'Chat history' }));
    const status = screen.getByRole('status');
    expect(status.textContent).toBe('');
    const search = screen.getByRole('searchbox', { name: 'Search chat history' });
    await userEvent.type(search, 'missing title');

    expect(screen.getByRole('heading', { name: 'No chats match your search' })).toBeDefined();
    expect(status.textContent).toBe('No chats match your search');
    expect(screen.queryByRole('heading', { name: 'No chats yet.' })).toBeNull();
    expect(screen.queryByRole('region', { name: 'Today' })).toBeNull();
    expect(screen.queryByRole('region', { name: 'Older' })).toBeNull();

    await userEvent.click(page.getByRole('button', { name: 'Clear history search' }));

    expect((search as HTMLInputElement).value).toBe('');
    expect(screen.getByTestId('agent-thread-history-open-t1').getAttribute('aria-current')).toBe(
      'true',
    );
    expect(onSelectThread).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(search);

    rerender(
      <TooltipProvider>
        <HistoryHarness threads={[]} activeThreadId="t1" onSelectThread={onSelectThread} />
      </TooltipProvider>,
    );
    expect(screen.getByRole('status').textContent).toBe('No chats yet.');
  });

  test('keeps an active query while roster title, status, and activity metadata update', async () => {
    const original = [
      thread({ threadId: 'draft', title: 'Draft plan', lastActivityAt: 1 }),
      thread({ threadId: 'release', title: 'Release notes', lastActivityAt: 2 }),
    ];
    const view = render(<HistoryHarness threads={original} />);
    await userEvent.click(page.getByRole('button', { name: 'Chat history' }));
    await userEvent.type(page.getByRole('searchbox', { name: 'Search chat history' }), 'release');
    expect(screen.queryByTestId('agent-thread-history-open-draft')).toBeNull();

    view.rerender(
      <TooltipProvider>
        <HistoryHarness
          threads={[
            thread({
              threadId: 'draft',
              title: 'Release plan',
              status: 'running',
              lastActivityAt: 3,
            }),
            original[1],
          ]}
        />
      </TooltipProvider>,
    );

    const rows = screen.getAllByTestId(/^agent-thread-history-open-/);
    expect(rows.map((row) => row.getAttribute('data-testid'))).toEqual([
      'agent-thread-history-open-draft',
      'agent-thread-history-open-release',
    ]);
    expect(rows[0]?.textContent).not.toContain('Running');
    expect(
      (screen.getByRole('searchbox', { name: 'Search chat history' }) as HTMLInputElement).value,
    ).toBe('release');
  });
});
