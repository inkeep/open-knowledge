import type { ThreadInfo } from '@inkeep/openknowledge-core/acp/thread-protocol';
import { act, cleanup, screen, waitFor } from '@testing-library/react';
import { useEffect, useState } from 'react';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { TooltipProvider } from '@/components/ui/tooltip';
import { getAgentThreadClient } from '@/lib/acp/thread-client';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import { requestPreferredSession } from './handoff/preferred-session-events';

let releaseComposers: () => void = () => {};
let composersMounted: Promise<void> = Promise.resolve();

function holdComposers(): void {
  const held = Promise.withResolvers<void>();
  composersMounted = held.promise;
  releaseComposers = held.resolve;
}

vi.doMock('@/components/acp/ThreadView', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/components/acp/ThreadView')>();
  return {
    ...actual,
    ThreadView: ({ info }: { info: ThreadInfo }) => {
      const [mounted, setMounted] = useState(false);
      useEffect(() => {
        void composersMounted.then(() => setMounted(true));
      }, []);
      return mounted ? (
        // biome-ignore lint/a11y/useSemanticElements: stands in for the rich text composer
        <div
          contentEditable
          suppressContentEditableWarning
          role="textbox"
          tabIndex={0}
          aria-label={`Composer ${info.threadId}`}
          data-testid="agent-thread-composer"
        />
      ) : null;
    },
  };
});

const ACME = { source: 'registry', id: 'acme-agent', name: 'Acme' } as const;

vi.doMock('@/lib/acp/registered-agents', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/acp/registered-agents')>();
  return {
    ...actual,
    useRegisteredAgents: () => [ACME],
    useDefaultRegisteredAgent: () => ACME,
    getDefaultRegisteredAgent: () => ACME,
    registerAgent: () => {},
    hydrateRegisteredAgentMeta: () => {},
  };
});

vi.doMock('@/lib/data/resource', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/data/resource')>();
  return {
    ...actual,
    useResourceQuery: () => ({
      data: undefined,
      isLoading: false,
      isError: false,
      error: null,
      refetch: () => Promise.resolve(),
    }),
  };
});

const { SessionsHost } = await import('./SessionsHost');

const realWebSocket = globalThis.WebSocket;
let sentFrames: Array<Record<string, unknown>> = [];

class FakeThreadSocket {
  static OPEN = 1;
  readyState = 1;
  onopen: (() => void) | null = null;
  onmessage: unknown = null;
  onclose: unknown = null;
  onerror: unknown = null;
  constructor() {
    queueMicrotask(() => this.onopen?.());
  }
  send(raw: string): void {
    sentFrames.push(JSON.parse(raw) as Record<string, unknown>);
  }
  close(): void {
    this.readyState = 3;
  }
}

function liveChat(threadId: string, createdAt: number): ThreadInfo {
  return {
    threadId,
    agent: { id: ACME.id, name: ACME.name, source: ACME.source },
    title: ACME.name,
    status: 'spawning',
    createdAt,
    lastActivityAt: createdAt,
    lastSeq: -1,
    modes: null,
    configOptions: null,
    archived: false,
  };
}

function receive(frame: Record<string, unknown>): void {
  act(() => {
    getAgentThreadClient().receiveServerFrame(JSON.stringify(frame));
  });
}

function AgentsPanel({
  mounted = true,
  showing = true,
  onVisibleChange = () => {},
}: {
  mounted?: boolean;
  showing?: boolean;
  onVisibleChange?: (visible: boolean) => void;
}) {
  const [container, setContainer] = useState<HTMLDivElement | null>(null);
  return (
    <TooltipProvider>
      <input aria-label="Page title" />
      <p>Plain page text</p>
      <div ref={setContainer} hidden={!showing} />
      {mounted && (
        <SessionsHost
          surface="agents-panel"
          bridge={null}
          visible={showing}
          agentsVisibilityRestoreSettled
          onVisibleChange={onVisibleChange}
          installedClis={{}}
          container={container}
          isShowing={showing && container != null}
          onRequestEditorFocus={() => {}}
        />
      )}
    </TooltipProvider>
  );
}

async function openPanelWithOneChat(): Promise<HTMLElement> {
  renderWithI18n(<AgentsPanel />);
  await waitFor(() => expect(sentFrames.some((frame) => frame.op === 'list')).toBe(true));
  receive({ op: 'threads', threads: [liveChat('first-chat', 1)] });
  releaseComposers();
  const composer = await screen.findByRole('textbox', { name: 'Composer first-chat' });
  holdComposers();
  return composer;
}

async function answerCreate(before: number): Promise<void> {
  await waitFor(() =>
    expect(sentFrames.slice(before).some((frame) => frame.op === 'create')).toBe(true),
  );
  const create = sentFrames.slice(before).find((frame) => frame.op === 'create');
  receive({ op: 'created', reqId: create?.reqId, info: liveChat('new-chat', 2) });
}

async function clickNewChat(): Promise<void> {
  const before = sentFrames.length;
  await userEvent.click(screen.getByTestId('terminal-new-chat'));
  await answerCreate(before);
}

describe('SessionsHost: a chat opened from the new chat button', () => {
  beforeEach(() => {
    sentFrames = [];
    localStorage.clear();
    holdComposers();
    globalThis.WebSocket = FakeThreadSocket as unknown as typeof WebSocket;
    getAgentThreadClient().setUrl('ws://new-chat-focus.test/collab/thread');
  });

  afterEach(() => {
    releaseComposers();
    cleanup();
    getAgentThreadClient().setUrl(null);
    globalThis.WebSocket = realWebSocket;
  });

  test('moves focus to its composer as soon as the composer mounts', async () => {
    await openPanelWithOneChat();

    await clickNewChat();
    expect(screen.getByTestId('terminal-new-chat')).toHaveFocus();
    releaseComposers();

    const composer = await screen.findByRole('textbox', { name: 'Composer new-chat' });
    await waitFor(() => expect(composer).toHaveFocus());
  });

  test('keeps typing in the page when Agents restores a conversation', async () => {
    const view = renderWithI18n(<AgentsPanel mounted={false} />);
    const pageTitle = page.getByRole('textbox', { name: 'Page title' });
    await pageTitle.click();
    await userEvent.keyboard('S');
    await expect.element(pageTitle).toHaveValue('S');

    view.rerender(<AgentsPanel />);
    await expect.element(page.getByTestId('terminal-new-chat')).toBeVisible();
    await userEvent.keyboard('ummarize');
    expect(pageTitle.element()).toHaveValue('Summarize');

    await waitFor(() => expect(sentFrames.some((frame) => frame.op === 'list')).toBe(true));
    receive({ op: 'threads', threads: [liveChat('restored-chat', 1)] });
    releaseComposers();
    await expect
      .element(page.getByRole('textbox', { name: 'Composer restored-chat' }))
      .toBeVisible();
    await userEvent.keyboard(' this page');
    expect(pageTitle.element()).toHaveValue('Summarize this page');
  });

  test('keeps typing in the page when Agents reveals a selected conversation', async () => {
    const view = renderWithI18n(<AgentsPanel />);
    await waitFor(() => expect(sentFrames.some((frame) => frame.op === 'list')).toBe(true));
    receive({ op: 'threads', threads: [liveChat('selected-chat', 1)] });
    releaseComposers();
    const composer = page.getByRole('textbox', { name: 'Composer selected-chat' });
    await expect.element(composer).toBeVisible();
    await expect.element(page.getByRole('tab', { selected: true })).toBeVisible();

    view.rerender(<AgentsPanel showing={false} />);
    await expect.element(composer).not.toBeInTheDocument();
    const pageTitle = page.getByRole('textbox', { name: 'Page title' });
    await pageTitle.click();
    await userEvent.keyboard('S');
    expect(pageTitle.element()).toHaveValue('S');

    view.rerender(<AgentsPanel />);
    await expect.element(composer).toBeVisible();
    await userEvent.keyboard('ummarize');
    expect(pageTitle.element()).toHaveValue('Summarize');
  });

  test('keeps focus on the selected chat tab reached by keyboard during a passive reveal', async () => {
    const view = renderWithI18n(<AgentsPanel />);
    await waitFor(() => expect(sentFrames.some((frame) => frame.op === 'list')).toBe(true));
    const inactiveChat = {
      ...liveChat('inactive-chat', 1),
      title: 'Inactive chat',
      status: 'ready',
    } satisfies ThreadInfo;
    const selectedChat = {
      ...liveChat('selected-chat', 2),
      title: 'Selected chat',
      status: 'ready',
    } satisfies ThreadInfo;
    receive({ op: 'threads', threads: [inactiveChat, selectedChat] });
    releaseComposers();

    const composer = page.getByRole('textbox', { name: 'Composer selected-chat' });
    const inactiveTab = page.getByRole('tab', { name: /^Inactive chat/ });
    const selectedTab = page.getByRole('tab', { name: /^Selected chat/, selected: true });
    await expect.element(composer).toBeVisible();
    await expect.element(inactiveTab).toBeVisible();
    await expect.element(selectedTab).toBeVisible();

    view.rerender(<AgentsPanel showing={false} />);
    await expect.element(composer).not.toBeInTheDocument();
    const pageTitle = page.getByRole('textbox', { name: 'Page title' });
    await pageTitle.click();
    await userEvent.keyboard('S');
    expect(pageTitle.element()).toHaveValue('S');

    view.rerender(<AgentsPanel />);
    await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
    expect(composer.element()).toBeVisible();
    expect(pageTitle.element()).toHaveFocus();
    await userEvent.tab();
    expect(selectedTab.element()).toHaveFocus();

    receive({ op: 'info', info: { ...inactiveChat, status: 'exited', archived: true } });
    await expect.element(inactiveTab).not.toBeInTheDocument();
    expect(composer.element()).toBeVisible();
    expect(selectedTab.element()).toHaveFocus();
  });

  test('moves fallback focus to the composer when it mounts late after a window blur', async () => {
    await openPanelWithOneChat();
    await clickNewChat();

    const tab = page.getByRole('tab', { selected: true });
    await expect.element(tab).toHaveFocus();
    tab.element().dispatchEvent(new FocusEvent('blur'));
    releaseComposers();

    await expect.element(page.getByRole('textbox', { name: 'Composer new-chat' })).toHaveFocus();
  });

  test('leaves focus where the person moved it after the tab fallback', async () => {
    await openPanelWithOneChat();
    await clickNewChat();
    await expect.element(page.getByRole('tab', { selected: true })).toHaveFocus();

    const pageTitle = screen.getByRole('textbox', { name: 'Page title' });
    await userEvent.click(pageTitle);
    await act(async () => releaseComposers());

    expect(screen.getByRole('textbox', { name: 'Composer new-chat' })).toBeVisible();
    expect(pageTitle).toHaveFocus();
  });

  test('leaves focus alone when the person has moved on before the composer mounts', async () => {
    await openPanelWithOneChat();

    await clickNewChat();
    const pageTitle = screen.getByRole('textbox', { name: 'Page title' });
    await userEvent.click(pageTitle);
    releaseComposers();

    await screen.findByRole('textbox', { name: 'Composer new-chat' });
    await act(async () => {
      await new Promise((resolve) => requestAnimationFrame(resolve));
    });
    expect(pageTitle).toHaveFocus();
  });

  test('leaves focus alone when the person clicks away into the page after launching', async () => {
    await openPanelWithOneChat();

    await clickNewChat();
    await userEvent.click(screen.getByText('Plain page text'));
    expect(document.activeElement).toBe(document.body);
    releaseComposers();

    await screen.findByRole('textbox', { name: 'Composer new-chat' });
    await act(async () => {
      await new Promise((resolve) => requestAnimationFrame(resolve));
    });
    expect(document.activeElement).toBe(document.body);
  });

  test('the new chat shortcut moves focus from the page into the new composer', async () => {
    await openPanelWithOneChat();
    const pageTitle = screen.getByRole('textbox', { name: 'Page title' });
    await userEvent.click(pageTitle);

    const before = sentFrames.length;
    act(() => {
      requestPreferredSession();
    });
    await answerCreate(before);
    expect(pageTitle).toHaveFocus();
    releaseComposers();

    const composer = await screen.findByRole('textbox', { name: 'Composer new-chat' });
    await waitFor(() => expect(composer).toHaveFocus());
  });

  test.each(['automatic landing', 'deliberate return'])(
    'empty hidden panel after a preferred New Chat request: %s',
    async (focus) => {
      let revealRequested = false;
      function onVisibleChange(visible: boolean) {
        revealRequested = visible;
      }

      const view = renderWithI18n(
        <AgentsPanel showing={false} onVisibleChange={onVisibleChange} />,
      );
      await userEvent.click(screen.getByText('Plain page text'));
      expect(sentFrames.some((frame) => frame.op === 'list')).toBe(true);
      receive({ op: 'threads', threads: [] });
      expect(screen.queryByRole('button', { name: 'New chat' })).toBeNull();
      expect(document.activeElement).toBe(document.body);

      const before = sentFrames.length;
      act(() => {
        expect(requestPreferredSession()).toBe(true);
      });
      expect(revealRequested).toBe(true);

      view.rerender(<AgentsPanel onVisibleChange={onVisibleChange} />);
      const landing = screen.getByRole('button', { name: 'New chat' });
      expect(landing).toHaveFocus();

      if (focus === 'deliberate return') {
        await userEvent.tab();
        expect(screen.getByRole('button', { name: 'Chat history' })).toHaveFocus();
        await userEvent.tab({ shift: true });
        expect(landing).toHaveFocus();
      }

      expect(screen.queryByRole('tab', { selected: true })).toBeNull();
      await answerCreate(before);
      expect(screen.getByRole('tab', { selected: true })).toHaveAttribute(
        'data-tab-id',
        'new-chat',
      );
      expect(screen.queryByRole('textbox', { name: 'Composer new-chat' })).toBeNull();
      await act(async () => releaseComposers());

      const composer = await screen.findByRole('textbox', { name: 'Composer new-chat' });
      expect(composer).toBeVisible();
      expect(focus === 'deliberate return' ? landing : composer).toHaveFocus();
    },
  );

  test.each(['a hidden panel', 'a passively revealed panel'])(
    'the new chat shortcut moves focus from the page into the new composer with %s',
    async (panel) => {
      let revealRequested = false;
      function onVisibleChange(visible: boolean) {
        revealRequested = visible;
      }

      const view = renderWithI18n(<AgentsPanel onVisibleChange={onVisibleChange} />);
      await waitFor(() => expect(sentFrames.some((frame) => frame.op === 'list')).toBe(true));
      receive({ op: 'threads', threads: [liveChat('first-chat', 1)] });
      releaseComposers();
      const existingComposer = page.getByRole('textbox', { name: 'Composer first-chat' });
      const selectedTab = page.getByRole('tab', { selected: true });
      await expect.element(existingComposer).toBeVisible();
      await expect.element(selectedTab).toHaveAttribute('data-tab-id', 'first-chat');
      holdComposers();

      view.rerender(<AgentsPanel showing={false} onVisibleChange={onVisibleChange} />);
      await expect.element(existingComposer).not.toBeInTheDocument();
      const pageTitle = page.getByRole('textbox', { name: 'Page title' });
      await pageTitle.click();
      await userEvent.keyboard('Draft');
      expect(pageTitle.element()).toHaveValue('Draft');

      if (panel === 'a passively revealed panel') {
        view.rerender(<AgentsPanel onVisibleChange={onVisibleChange} />);
        await expect.element(existingComposer).toBeVisible();
        expect(pageTitle.element()).toHaveFocus();
      }

      const before = sentFrames.length;
      act(() => {
        expect(requestPreferredSession()).toBe(true);
      });
      if (panel === 'a hidden panel') {
        expect(revealRequested).toBe(true);
        view.rerender(<AgentsPanel onVisibleChange={onVisibleChange} />);
        await expect.element(existingComposer).toBeVisible();
      }

      await answerCreate(before);
      await expect.element(selectedTab).toHaveAttribute('data-tab-id', 'new-chat');
      const composer = page.getByRole('textbox', { name: 'Composer new-chat' });
      expect(composer.query()).toBeNull();
      await act(async () => releaseComposers());

      await expect.element(composer).toBeVisible();
      await waitFor(() => expect(composer.element()).toHaveFocus());
    },
  );
});
