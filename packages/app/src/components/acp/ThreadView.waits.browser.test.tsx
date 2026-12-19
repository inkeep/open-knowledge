import { act, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, onTestFinished, test, vi } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import {
  dropThreadSocket,
  echoThread,
  framesOf,
  mountThread,
  nextFrame,
  openThreadSocket,
  receive,
  resetThreadView,
  threadRoot,
  typeDraft,
} from './thread-view-socket.test-helper';

vi.mock('@/editor/DocumentContext', () => ({
  useDocumentContext: () => ({ systemProvider: null, activePath: null }),
  useOptionalDocumentContext: () => ({ systemProvider: null, activePath: null }),
}));

afterEach(resetThreadView);

function composer(): HTMLElement {
  return screen.getByRole('textbox', { name: 'Message Echo' });
}

function recordHeldSends(): () => boolean {
  let held = false;
  const noteHolds = (records: readonly MutationRecord[]) => {
    held ||= records.some((record) => record.addedNodes.length > 0);
  };
  const observer = new MutationObserver(noteHolds);
  observer.observe(screen.getByTestId('agent-thread-send-held-region'), { childList: true });
  onTestFinished(() => observer.disconnect());
  return () => {
    noteHolds(observer.takeRecords());
    return held;
  };
}

test('a Stop that cannot reach the agent says so at once, and goes out when tried again after reconnecting', async () => {
  const info = echoThread({ status: 'running' });
  mountThread(info, [{ kind: 'turn_started', ts: 1 }]);
  await screen.findByTestId('agent-thread-cancel');

  await dropThreadSocket();
  await userEvent.click(screen.getByTestId('agent-thread-cancel'));

  expect((await screen.findByTestId('agent-thread-stop-unsent')).textContent).toContain(
    "Couldn't reach Echo to stop it.",
  );
  expect(threadRoot().getAttribute('data-thread-turn-request-state')).toBe('stop-unsent');
  expect(framesOf('cancel')).toHaveLength(0);

  await openThreadSocket();
  await userEvent.click(screen.getByTestId('agent-thread-stop-retry'));

  expect(framesOf('cancel')).toHaveLength(1);
  expect(screen.queryByTestId('agent-thread-stop-unsent')).toBeNull();
  expect(threadRoot().getAttribute('data-thread-turn-request-state')).toBe('stopping');
  expect(screen.getByTestId('agent-thread-cancel').getAttribute('aria-label')).toBe('Stopping');
  await waitFor(() => expect(document.activeElement).toBe(composer()));
});

test('a Stop the agent does not act on offers Force stop once the stall limit passes', async () => {
  const info = echoThread({ status: 'running' });
  mountThread(info, [{ kind: 'turn_started', ts: 1 }]);
  const stop = await screen.findByTestId('agent-thread-cancel');
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  try {
    await act(async () => stop.click());
    expect(framesOf('cancel')).toHaveLength(1);

    await act(async () => vi.advanceTimersByTime(9_999));
    expect(screen.queryByTestId('agent-thread-force-stop')).toBeNull();

    await act(async () => vi.advanceTimersByTime(1));
    expect(screen.getByTestId('agent-thread-cancel-stalled').textContent).toContain(
      "The agent isn't stopping.",
    );
    expect(screen.getByTestId('agent-thread-force-stop')).toBeTruthy();
    expect(threadRoot().getAttribute('data-thread-turn-request-state')).toBe('stop-stalled');
  } finally {
    vi.useRealTimers();
  }
});

test('queued messages stay in the queue and out of the composer when a Stop finally reaches the agent', async () => {
  const info = echoThread({
    status: 'running',
    queue: [{ id: 'queued-1', content: 'and then run the tests' }],
  });
  mountThread(info, [{ kind: 'turn_started', ts: 1 }]);
  await screen.findByTestId('agent-thread-queue');

  await dropThreadSocket();
  await userEvent.click(screen.getByTestId('agent-thread-cancel'));
  await screen.findByTestId('agent-thread-stop-unsent');
  await userEvent.click(screen.getByTestId('agent-thread-stop-retry'));

  expect(screen.getByTestId('agent-thread-stop-unsent')).toBeTruthy();
  expect(composer().textContent).toBe('');

  await openThreadSocket();
  await userEvent.click(screen.getByTestId('agent-thread-stop-retry'));

  expect(framesOf('cancel')).toHaveLength(1);
  expect(composer().textContent).toBe('');
  expect(screen.getByTestId('agent-thread-queued').textContent).toContain('and then run the tests');
});

test('an unsent Stop is dropped when the replay after reconnecting shows another turn running', async () => {
  const info = echoThread({ status: 'running' });
  mountThread(info, [{ kind: 'turn_started', ts: 1 }]);
  await screen.findByTestId('agent-thread-cancel');

  await dropThreadSocket();
  await userEvent.click(screen.getByTestId('agent-thread-cancel'));
  await screen.findByTestId('agent-thread-stop-unsent');

  await openThreadSocket();
  await receive({
    op: 'events',
    threadId: info.threadId,
    fromSeq: 1,
    events: [
      { kind: 'turn_ended', ts: 2 },
      { kind: 'turn_started', ts: 3 },
    ],
  });

  await waitFor(() => expect(screen.queryByTestId('agent-thread-stop-unsent')).toBeNull());
  expect(threadRoot().getAttribute('data-thread-turn-request-state')).toBe('idle');
  expect(framesOf('cancel')).toHaveLength(0);
});

test('a sent Stop ends with its turn even when the next turn starts in the same replay', async () => {
  const info = echoThread({ status: 'running' });
  mountThread(info, [{ kind: 'turn_started', ts: 1 }]);
  await userEvent.click(await screen.findByTestId('agent-thread-cancel'));
  expect(framesOf('cancel')).toHaveLength(1);
  expect(threadRoot().getAttribute('data-thread-turn-request-state')).toBe('stopping');

  await receive({
    op: 'events',
    threadId: info.threadId,
    fromSeq: 1,
    events: [
      { kind: 'turn_ended', ts: 2 },
      { kind: 'turn_started', ts: 3 },
    ],
  });

  await waitFor(() =>
    expect(threadRoot().getAttribute('data-thread-turn-request-state')).toBe('idle'),
  );
  expect(screen.getByTestId('agent-thread-cancel').getAttribute('aria-label')).toBe('Stop');
});

test('a message sent while the agent is still starting waits in view and goes out once it is ready', async () => {
  const info = echoThread({ status: 'spawning' });
  mountThread(info);
  await typeDraft(info.threadId, 'summarise the standup');

  await userEvent.click(composer());
  await userEvent.keyboard('{Enter}');

  expect((await screen.findByTestId('agent-thread-send-held')).textContent).toContain(
    'Sends when Echo is ready',
  );
  expect(threadRoot().getAttribute('data-composer-send-state')).toBe('held');
  expect(composer().textContent).toBe('summarise the standup');
  expect(framesOf('prompt')).toHaveLength(0);

  await receive({ op: 'info', info: { ...info, status: 'ready' } });
  const reqId = await nextFrame('prompt', 1);
  expect(framesOf('prompt')[0]?.content).toBe('summarise the standup');
  await receive({ op: 'message_accepted', reqId });

  await waitFor(() => expect(composer().textContent).toBe(''));
  expect(screen.queryByTestId('agent-thread-send-held')).toBeNull();
  expect(threadRoot().getAttribute('data-composer-send-state')).toBe('idle');
});

test('a first message sent the moment the agent becomes ready, before the chat has caught up, goes out at once and is never held', async () => {
  const info = echoThread({ status: 'spawning', lastSeq: 0 });
  mountThread(info, [{ kind: 'status', status: 'spawning', ts: 1 }]);
  await expect.element(page.getByRole('textbox', { name: 'Message Echo' })).toBeInTheDocument();
  const heldSends = recordHeldSends();
  await receive({ op: 'info', info: { ...info, status: 'ready', lastSeq: 1 } });
  await expect.element(page.getByRole('button', { name: 'Send', exact: true })).toBeInTheDocument();
  await typeDraft(info.threadId, 'draft the onboarding page');

  await userEvent.click(composer());
  await userEvent.keyboard('{Enter}');
  const reqId = await nextFrame('prompt', 1);

  expect(framesOf('prompt').map((frame) => frame.content)).toEqual(['draft the onboarding page']);
  await receive({ op: 'info', info: { ...info, status: 'running', lastSeq: 4 } });
  await receive({ op: 'message_accepted', reqId });
  await receive({
    op: 'events',
    threadId: info.threadId,
    fromSeq: 1,
    events: [
      { kind: 'status', status: 'ready', ts: 2 },
      { kind: 'user_message', content: 'draft the onboarding page', ts: 3 },
      { kind: 'turn_started', ts: 4 },
      { kind: 'status', status: 'running', ts: 5 },
    ],
  });
  await expect.element(page.getByRole('textbox', { name: 'Message Echo' })).toHaveTextContent('');
  expect(heldSends()).toBe(false);
  expect(framesOf('prompt')).toHaveLength(1);
  expect(screen.getByTestId('agent-thread-unsent-first-message-region').textContent).toBe('');
});

test('a held message joins the queue when the agent comes up already busy', async () => {
  const info = echoThread({ status: 'spawning' });
  mountThread(info);
  await typeDraft(info.threadId, 'summarise the standup');
  await userEvent.click(composer());
  await userEvent.keyboard('{Enter}');
  await screen.findByTestId('agent-thread-send-held');

  await receive({ op: 'info', info: { ...info, status: 'running' } });
  await receive({
    op: 'events',
    threadId: info.threadId,
    fromSeq: 0,
    events: [{ kind: 'turn_started', ts: 1 }],
  });

  await nextFrame('prompt', 1);
  expect(framesOf('prompt')[0]?.content).toBe('summarise the standup');
  expect(screen.queryByTestId('agent-thread-send-held')).toBeNull();
});

test('Keep as draft withdraws a held message, so it stays in the composer when the agent becomes ready', async () => {
  const info = echoThread({ status: 'spawning' });
  mountThread(info);
  await typeDraft(info.threadId, 'summarise the standup');
  await userEvent.click(composer());
  await userEvent.keyboard('{Enter}');
  await screen.findByTestId('agent-thread-send-held');

  await userEvent.click(screen.getByTestId('agent-thread-send-held-cancel'));

  expect(screen.queryByTestId('agent-thread-send-held')).toBeNull();
  await waitFor(() => expect(document.activeElement).toBe(composer()));

  await receive({ op: 'info', info: { ...info, status: 'ready' } });

  await waitFor(() =>
    expect(screen.getByTestId('agent-thread-send').getAttribute('aria-label')).toBe('Send'),
  );
  expect(composer().textContent).toBe('summarise the standup');
  expect(framesOf('prompt')).toHaveLength(0);
});

test('a message held for a start that fails stays in the composer as a draft', async () => {
  const info = echoThread({ status: 'installing' });
  mountThread(info);
  await typeDraft(info.threadId, 'summarise the standup');

  await userEvent.click(screen.getByRole('button', { name: 'Send when Echo is ready' }));
  await screen.findByTestId('agent-thread-send-held');

  await receive({ op: 'info', info: { ...info, status: 'error' } });

  await waitFor(() => expect(screen.queryByTestId('agent-thread-send-held')).toBeNull());
  expect(composer().textContent).toBe('summarise the standup');
  expect(framesOf('prompt')).toHaveLength(0);
});

test('on the web, a message waiting for its confirmation shows it is sending until the agent accepts it', async () => {
  expect(window.okDesktop).toBeUndefined();
  const info = echoThread({ status: 'ready' });
  mountThread(info);
  await typeDraft(info.threadId, 'hello');

  await userEvent.click(screen.getByTestId('agent-thread-send'));
  const reqId = await nextFrame('prompt', 1);

  expect(screen.getByTestId('agent-thread-send').getAttribute('aria-busy')).toBe('true');
  expect(screen.getByTestId('composer-submission-status').textContent).toBe('Sending');

  await receive({ op: 'message_accepted', reqId });

  await waitFor(() =>
    expect(screen.getByTestId('composer-submission-status').textContent).toBe(''),
  );
  expect(screen.getByTestId('agent-thread-send').getAttribute('aria-busy')).toBe('false');
});
