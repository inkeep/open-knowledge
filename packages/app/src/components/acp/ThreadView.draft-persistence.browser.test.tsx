import type { ThreadEvent, ThreadInfo } from '@inkeep/openknowledge-core/acp/thread-protocol';
import { parseDeviceBrainId } from '@inkeep/openknowledge-core/names';
import { act, screen, waitFor } from '@testing-library/react';
import type { JSONContent } from '@tiptap/core';
import { afterEach, expect, onTestFinished, test, vi } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { TooltipProvider } from '@/components/ui/tooltip';
import { launchAgentThread } from '@/lib/acp/launch-agent-thread';
import { getAgentThreadClient } from '@/lib/acp/thread-client';
import {
  resetStagedThreadDrafts,
  stageThreadDraft,
  stageThreadDraftContent,
} from '@/lib/acp/thread-draft-staging';
import { loadStoredThreadDraft } from '@/lib/acp/thread-draft-storage';
import { switchBrainScope } from '@/lib/brain-scope';
import { enterListedBrain } from '@/lib/shown-brain-listing.test-helper';
import { useControlledTime } from '../../../tests/foundation/controlled-time.test-helper';
import { renderWithI18n } from '../../../tests/foundation/render-with-i18n.test-helper';
import { ThreadHistoryPanel, ThreadHistorySearchProvider } from './ThreadHistoryPanel';
import {
  connectThreads,
  echoThread,
  mountThread,
  nextFrame,
  receive,
  renderThread,
  resetThreadView,
} from './thread-view-socket.test-helper';

vi.mock('@/editor/DocumentContext', () => ({
  useDocumentContext: () => ({ systemProvider: null, activeDocName: null }),
  useOptionalDocumentContext: () => ({ systemProvider: null, activeDocName: null }),
}));

afterEach(() => {
  resetThreadView();
  resetStagedThreadDrafts();
  switchBrainScope({ brainPath: null });
});

function showBrain(name: string): void {
  const brainId = parseDeviceBrainId(crypto.randomUUID()) ?? expect.unreachable('the id parses');
  enterListedBrain({
    brain: { host: 'device', brainId },
    server: 'http://127.0.0.1:4310',
    name,
    folder: null,
  });
  onTestFinished(() => {
    for (const key of Object.keys(localStorage))
      if (key.includes(brainId)) localStorage.removeItem(key);
  });
}

function composer(): HTMLElement {
  return screen.getByRole('textbox', { name: 'Message Echo' });
}

function savedText(threadId: string): string {
  return JSON.stringify(loadStoredThreadDraft(threadId));
}

async function typeInComposer(text: string): Promise<void> {
  await userEvent.click(composer());
  await userEvent.keyboard(text);
  await waitFor(() => expect(composer().textContent).toContain(text));
}

async function typeAndSave(threadId: string, text: string): Promise<void> {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  try {
    await userEvent.click(composer());
    await userEvent.keyboard(text);
    expect(composer().textContent).toContain(text);
    expect(savedText(threadId)).not.toContain(text);
    await act(() => vi.runOnlyPendingTimersAsync());
  } finally {
    vi.useRealTimers();
  }
  expect(savedText(threadId)).toContain(text);
}

const earlierMessage: ThreadEvent = { kind: 'user_message', content: 'Earlier question', ts: 1 };

function mountSentChat(): ThreadInfo {
  const info = echoThread({ status: 'ready', lastSeq: 0 });
  mountThread(info, [earlierMessage]);
  return info;
}

function relaunch(info: ThreadInfo): void {
  resetThreadView();
  resetStagedThreadDrafts();
  mountThread({ ...info, archived: true, status: 'exited' }, [earlierMessage]);
}

type NewChatLaunch = { readonly prompt?: string } | { readonly stageDraft: string };

async function relaunchIntoNewChat(
  launch: NewChatLaunch = {},
  survivingChats: ThreadInfo[] = [],
): Promise<void> {
  resetThreadView();
  resetStagedThreadDrafts();
  connectThreads(survivingChats);
  const started = launchAgentThread({ agent: { source: 'custom', id: 'echo' }, ...launch });
  const reqId = await nextFrame('create', 1);
  const info = echoThread({ status: 'spawning' });
  await receive({ op: 'created', reqId, info });
  expect(await started).toBe('started');
  renderThread(info.threadId);
  await waitFor(() => expect(composer()).toBeDefined());
}

async function launchIntoNewChatShownBeforeLaunchEnds(whileShown: (threadId: string) => void) {
  resetThreadView();
  resetStagedThreadDrafts();
  connectThreads([]);
  const started = launchAgentThread({ agent: { source: 'custom', id: 'echo' } });
  const reqId = await nextFrame('create', 1);
  const info = echoThread({ status: 'spawning' });
  getAgentThreadClient().receiveServerFrame(JSON.stringify({ op: 'created', reqId, info }));
  renderThread(info.threadId);
  whileShown(info.threadId);
  expect(await started).toBe('started');
}

async function leaveHeldMessageInStartingChat(text: string): Promise<ThreadInfo> {
  const starting = echoThread({ status: 'spawning' });
  mountThread(starting);
  await typeInComposer(text);
  await userEvent.click(screen.getByTestId('agent-thread-send'));
  expect(composer().textContent).toContain(text);
  window.dispatchEvent(new PageTransitionEvent('pagehide'));
  return starting;
}

const mentionDoc: JSONContent = {
  type: 'doc',
  content: [
    {
      type: 'paragraph',
      content: [
        { type: 'text', text: 'Review ' },
        { type: 'composerMention', attrs: { path: 'notes/plan.md', label: 'Plan' } },
      ],
    },
  ],
};

test('unsent text and mention chips are back in the chat input after the app relaunches', async () => {
  showBrain('Atlas');
  const info = mountSentChat();
  await act(async () =>
    stageThreadDraftContent(info.threadId, { doc: mentionDoc, attachments: [] }),
  );
  await typeAndSave(info.threadId, ' before Friday');

  relaunch(info);

  await waitFor(() => expect(composer().textContent).toContain('before Friday'));
  expect(composer().textContent).toContain('Review');
  expect(screen.getByRole('button', { name: 'Remove Plan from context' })).toBeDefined();
});

test('a draft typed just before the app quits is saved when the page goes away', async () => {
  showBrain('Atlas');
  const info = mountSentChat();
  useControlledTime();
  await userEvent.click(composer());
  await userEvent.keyboard('last words');
  expect(composer().textContent).toContain('last words');
  expect(savedText(info.threadId)).not.toContain('last words');

  window.dispatchEvent(new PageTransitionEvent('pagehide'));

  expect(savedText(info.threadId)).toContain('last words');
});

test('a draft stays with the brain it was typed in', async () => {
  showBrain('Atlas');
  const info = mountSentChat();
  await typeAndSave(info.threadId, 'only for Atlas');

  resetThreadView();
  showBrain('Binder');
  relaunch(info);

  expect(composer().textContent).not.toContain('only for Atlas');
});

test('sending the message clears the saved draft', async () => {
  showBrain('Atlas');
  const info = mountSentChat();
  await typeAndSave(info.threadId, 'ship it');

  await userEvent.click(screen.getByTestId('agent-thread-send'));
  const reqId = await nextFrame('prompt', 1);
  await receive({ op: 'message_accepted', reqId });
  await waitFor(() => expect(composer().textContent).not.toContain('ship it'));

  relaunch(info);

  expect(loadStoredThreadDraft(info.threadId)).toBeNull();
  expect(composer().textContent).not.toContain('ship it');
});

test('deleting the chat removes its saved draft', async () => {
  showBrain('Atlas');
  const info = mountSentChat();
  await typeAndSave(info.threadId, 'throwaway idea');
  resetThreadView();

  const archived: ThreadInfo = { ...info, archived: true, status: 'exited' };
  renderWithI18n(
    <TooltipProvider>
      <ThreadHistorySearchProvider scope="draft-delete-fixture">
        <ThreadHistoryPanel
          threads={[archived]}
          listStatus="loaded"
          openThreadIds={new Set()}
          activeThreadId={null}
          onSelectThread={() => {}}
          mode="docked"
          panelId="draft-delete-history"
          onDismiss={() => {}}
        />
      </ThreadHistorySearchProvider>
    </TooltipProvider>,
  );
  await userEvent.hover(page.getByTestId(`agent-thread-history-open-${info.threadId}`));
  await userEvent.click(page.getByTestId(`agent-thread-history-delete-${info.threadId}`));
  await userEvent.click(page.getByRole('button', { name: 'Delete', exact: true }));
  await expect.element(page.getByRole('alertdialog')).not.toBeInTheDocument();

  relaunch(info);

  expect(composer().textContent).not.toContain('throwaway idea');
});

test('a message held while the agent starts in a new chat comes back in the next new chat after a relaunch', async () => {
  showBrain('Atlas');
  await leaveHeldMessageInStartingChat('first prompt');

  await relaunchIntoNewChat();

  await waitFor(() => expect(composer().textContent).toContain('first prompt'));
});

test('a chat opened from history after a relaunch leaves the held message for the next new chat', async () => {
  showBrain('Atlas');
  await leaveHeldMessageInStartingChat('first prompt');
  const reopened = echoThread({ status: 'ready', lastSeq: 0 });

  relaunch(reopened);
  expect(composer().textContent).not.toContain('first prompt');
  await relaunchIntoNewChat();

  await waitFor(() => expect(composer().textContent).toContain('first prompt'));
});

test.each([
  ['a prompt', { prompt: 'summarize this page' }],
  ['a staged draft', { stageDraft: 'tighten this passage' }],
] as const)(
  'a new chat started with %s leaves the held message for the next empty new chat',
  async (_, launch) => {
    showBrain('Atlas');
    await leaveHeldMessageInStartingChat('first prompt');

    await relaunchIntoNewChat(launch);
    expect(composer().textContent).not.toContain('first prompt');
    await relaunchIntoNewChat();

    await waitFor(() => expect(composer().textContent).toContain('first prompt'));
  },
);

test('a new chat opened after a reload leaves the held message with its chat when that chat is still there', async () => {
  showBrain('Atlas');
  const starting = await leaveHeldMessageInStartingChat('first prompt');

  await relaunchIntoNewChat({}, [starting]);

  expect(composer().textContent).not.toContain('first prompt');
  expect(JSON.stringify(loadStoredThreadDraft(starting.threadId))).toContain('first prompt');
});

test('a new chat already on screen when its launch ends gets the held message while its input is empty', async () => {
  showBrain('Atlas');
  await leaveHeldMessageInStartingChat('first prompt');

  await launchIntoNewChatShownBeforeLaunchEnds(() => {});

  await waitFor(() => expect(composer().textContent).toContain('first prompt'));
});

test('a new chat already on screen keeps what was typed there and leaves the held message for the next empty new chat', async () => {
  showBrain('Atlas');
  await leaveHeldMessageInStartingChat('first prompt');

  await launchIntoNewChatShownBeforeLaunchEnds((threadId) =>
    stageThreadDraft(threadId, 'my own question'),
  );
  await waitFor(() => expect(composer().textContent).toContain('my own question'));
  expect(composer().textContent).not.toContain('first prompt');
  await relaunchIntoNewChat();

  await waitFor(() => expect(composer().textContent).toContain('first prompt'));
});

test('a draft in a new chat closed on purpose right after typing does not come back in the next new chat', async () => {
  showBrain('Atlas');
  const closed = echoThread({ status: 'ready' });
  mountThread(closed);
  useControlledTime();
  await userEvent.click(composer());
  await userEvent.keyboard('changed my mind');
  expect(composer().textContent).toContain('changed my mind');
  expect(savedText(closed.threadId)).not.toContain('changed my mind');

  await relaunchIntoNewChat();

  expect(composer().textContent).not.toContain('changed my mind');
  expect(savedText(closed.threadId)).toContain('changed my mind');
});

test('a draft in a new chat closed on purpose does not come back in the next new chat', async () => {
  showBrain('Atlas');
  const closed = echoThread({ status: 'ready' });
  mountThread(closed);
  await typeAndSave(closed.threadId, 'never mind');

  await relaunchIntoNewChat();

  expect(composer().textContent).not.toContain('never mind');
});
