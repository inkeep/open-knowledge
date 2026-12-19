import type { ThreadEvent } from '@inkeep/openknowledge-core/acp/thread-protocol';
import { act, cleanup, screen, waitFor, within } from '@testing-library/react';
import { afterEach, expect, onTestFinished, test, vi } from 'vitest';
import { userEvent } from 'vitest/browser';
import {
  echoThread,
  framesOf,
  mountThread,
  nextFrame,
  receive,
  renderThread,
  resetThreadView,
  showThread,
  threadRoot,
  typeDraft,
} from './thread-view-socket.test-helper';

vi.mock('@/editor/DocumentContext', () => ({
  useDocumentContext: () => ({ systemProvider: null, activePath: null }),
  useOptionalDocumentContext: () => ({ systemProvider: null, activePath: null }),
}));

afterEach(resetThreadView);

const planEvent: ThreadEvent = {
  kind: 'session_update',
  ts: 1,
  update: {
    sessionUpdate: 'plan',
    entries: [
      { content: 'read the files', status: 'pending', priority: 'medium' },
      { content: 'write the fix', status: 'pending', priority: 'medium' },
    ],
  },
} as ThreadEvent;

test('a plan answer the agent turns down brings the approval back, so the plan can still be answered', async () => {
  const info = echoThread({ status: 'ready' });
  mountThread(info, [planEvent]);

  await userEvent.click(await screen.findByTestId('agent-thread-plan-approval-approve'));
  const reqId = await nextFrame('prompt', 1);
  expect(screen.queryByTestId('agent-thread-plan-approval')).toBeNull();

  await receive({ op: 'error', code: 'not-ready', message: 'Echo is busy', reqId });

  expect((await screen.findByRole('alert')).textContent).toBe('Echo is busy');
  expect(screen.getByTestId('agent-thread-plan-approval')).toBeTruthy();
  expect(threadRoot().getAttribute('data-thread-turn-request-state')).toBe('plan-answer-unsent');
  expect(document.activeElement).toBe(screen.getByTestId('agent-thread-plan-approval-approve'));
});

test('a message turned down for a named reason reads as written copy, and the thread names the reason', async () => {
  const info = echoThread({ status: 'ready' });
  mountThread(info, [planEvent]);

  await userEvent.click(await screen.findByTestId('agent-thread-plan-approval-approve'));
  const reqId = await nextFrame('prompt', 1);
  await receive({
    op: 'error',
    code: 'not-ready',
    reason: 'retrying',
    message: 'the thread is starting over — wait for the retry',
    reqId,
  });

  expect((await screen.findByRole('alert')).textContent).toBe(
    "Echo is starting over. Try again once it's ready.",
  );
  expect(threadRoot().getAttribute('data-composer-send-state')).toBe('refused:not-ready:retrying');
});

test('a plan answer turned down late leaves focus where the person moved it', async () => {
  const info = echoThread({ status: 'ready' });
  mountThread(info, [planEvent]);

  await userEvent.click(await screen.findByTestId('agent-thread-plan-approval-reject'));
  const reqId = await nextFrame('prompt', 1);
  const composer = screen.getByRole('textbox', { name: 'Message Echo' });
  await userEvent.click(composer);

  await receive({ op: 'error', code: 'not-ready', message: 'Echo is busy', reqId });

  expect(screen.getByTestId('agent-thread-plan-approval')).toBeTruthy();
  expect(document.activeElement).toBe(composer);
  await userEvent.keyboard(' ');
  expect(framesOf('prompt')).toHaveLength(1);
});

test('a plan answer whose whole turn arrives in one frame brings the approval back', async () => {
  const info = echoThread({ status: 'ready' });
  mountThread(info, [planEvent]);

  await userEvent.click(await screen.findByTestId('agent-thread-plan-approval-approve'));
  const reqId = await nextFrame('prompt', 1);
  await receive({ op: 'message_accepted', reqId });
  expect(screen.queryByTestId('agent-thread-plan-approval')).toBeNull();

  await receive({
    op: 'events',
    threadId: info.threadId,
    fromSeq: 1,
    events: [
      { kind: 'turn_started', ts: 2 },
      { kind: 'turn_ended', ts: 3 },
    ],
  });

  expect(await screen.findByTestId('agent-thread-plan-approval')).toBeTruthy();
  expect(threadRoot().getAttribute('data-thread-turn-request-state')).toBe('idle');
});

const SIGN_IN_HEADLINE = 'Sign in to Echo to continue.';

function signInStop(ts = 2): ThreadEvent {
  return {
    kind: 'status',
    status: 'auth_required',
    detail: 'sign in required: Authentication required',
    failure: {
      reason: 'auth-required',
      agentMessage: 'Authentication required',
      authMethods: [{ id: 'login', name: 'Log in' }],
    },
    ts,
  } satisfies ThreadEvent;
}

function startStatus(): string {
  return screen.getByTestId('agent-thread-start-status').textContent ?? '';
}

function recordStartStatus(): { readonly heard: string[]; readonly stop: () => void } {
  const heard: string[] = [];
  const sample = () => {
    const region = document.querySelector('[data-testid="agent-thread-start-status"]');
    if (region === null) return;
    const text = region.closest('[hidden]') === null ? (region.textContent ?? '') : '(hidden)';
    if (heard.at(-1) !== text) heard.push(text);
  };
  const observer = new MutationObserver(sample);
  observer.observe(document.body, {
    childList: true,
    characterData: true,
    subtree: true,
    attributes: true,
    attributeFilter: ['hidden'],
  });
  sample();
  const stop = () => observer.disconnect();
  onTestFinished(stop);
  return { heard, stop };
}

const announced = (heard: readonly string[]) => heard.filter((text) => /sign in/i.test(text));

function settleFrames(): Promise<void> {
  return act(
    () =>
      new Promise<void>((resolve) => {
        requestAnimationFrame(() =>
          requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
        );
      }),
  );
}

test('a start that stops for sign-in announces the sign-in card once its methods arrive, and only once', async () => {
  const info = echoThread({ status: 'spawning' });
  mountThread(info);
  await waitFor(() => expect(startStatus()).toBe('Starting Echo…'));
  const record = recordStartStatus();

  await receive({ op: 'info', info: { ...info, status: 'auth_required', lastSeq: 0 } });
  expect(startStatus()).toBe('');
  await receive({ op: 'events', threadId: info.threadId, fromSeq: 0, events: [signInStop()] });

  await waitFor(() => expect(startStatus()).toBe(SIGN_IN_HEADLINE));
  record.stop();
  expect(announced(record.heard)).toEqual([SIGN_IN_HEADLINE]);
});

test('a chat already waiting for sign-in when its view opens announces into an empty region', async () => {
  const record = recordStartStatus();
  mountThread(echoThread({ status: 'auth_required', lastSeq: 0 }), [signInStop()]);

  await waitFor(() => expect(startStatus()).toBe(SIGN_IN_HEADLINE));
  record.stop();
  expect(record.heard).toEqual(['', SIGN_IN_HEADLINE]);
});

test('a chat waiting for sign-in behind another tab announces it once shown, and not again when reopened', async () => {
  const info = echoThread({ status: 'auth_required', lastSeq: 0 });
  mountThread(info, [signInStop()], false);
  await act(async () => {});
  const record = recordStartStatus();

  showThread(info.threadId, true);
  await waitFor(() => expect(startStatus()).toBe(SIGN_IN_HEADLINE));
  record.stop();
  expect(record.heard).toEqual(['(hidden)', '', SIGN_IN_HEADLINE]);

  cleanup();
  renderThread(info.threadId);
  await screen.findByTestId('agent-thread-start-status');
  await settleFrames();
  expect(startStatus()).toBe('');
});

test('a retry that stops for sign-in again is announced again, and a reopen after it stays quiet', async () => {
  const info = echoThread({ status: 'auth_required', lastSeq: 0 });
  mountThread(info, [signInStop()]);
  await waitFor(() => expect(startStatus()).toBe(SIGN_IN_HEADLINE));
  const record = recordStartStatus();

  await receive({ op: 'info', info: { ...info, status: 'spawning', lastSeq: 1 } });
  await receive({
    op: 'events',
    threadId: info.threadId,
    fromSeq: 1,
    events: [{ kind: 'status', status: 'spawning', ts: 3 } satisfies ThreadEvent],
  });
  await receive({ op: 'info', info: { ...info, status: 'auth_required', lastSeq: 2 } });
  expect(startStatus()).toBe('');
  await receive({ op: 'events', threadId: info.threadId, fromSeq: 2, events: [signInStop(4)] });

  await waitFor(() => expect(startStatus()).toBe(SIGN_IN_HEADLINE));
  record.stop();
  expect(record.heard).toEqual([SIGN_IN_HEADLINE, 'Starting Echo…', '', SIGN_IN_HEADLINE]);

  cleanup();
  renderThread(info.threadId);
  await screen.findByTestId('agent-thread-start-status');
  await settleFrames();
  expect(startStatus()).toBe('');
});

test('a chat hidden and shown again writes nothing new into its status region', async () => {
  const info = echoThread({ status: 'auth_required', lastSeq: 0 });
  mountThread(info, [signInStop()]);
  await waitFor(() => expect(startStatus()).toBe(SIGN_IN_HEADLINE));
  showThread(info.threadId, false);
  await settleFrames();
  const writes: MutationRecord[] = [];
  const observer = new MutationObserver((records) => writes.push(...records));
  observer.observe(screen.getByTestId('agent-thread-start-status'), {
    childList: true,
    characterData: true,
    subtree: true,
  });
  onTestFinished(() => observer.disconnect());

  showThread(info.threadId, true);
  await settleFrames();
  observer.disconnect();

  expect(writes).toEqual([]);
});

test('a reconnect that replays a rename keeps an announced request quiet', async () => {
  const info = echoThread({ status: 'auth_required', lastSeq: 0 });
  mountThread(info, [signInStop()]);
  await waitFor(() => expect(startStatus()).toBe(SIGN_IN_HEADLINE));
  const record = recordStartStatus();

  await receive({ op: 'info', info: { ...info, title: 'Renamed', lastSeq: 1 } });
  await receive({
    op: 'events',
    threadId: info.threadId,
    fromSeq: 1,
    events: [{ kind: 'title_changed', title: 'Renamed', ts: 3 } satisfies ThreadEvent],
  });
  await settleFrames();
  record.stop();

  expect(record.heard).toEqual([SIGN_IN_HEADLINE, '']);
});

test('a chat in a page that turns inert before it can announce keeps the request for its next showing', async () => {
  const info = echoThread({ status: 'auth_required', lastSeq: 0 });
  mountThread(info, [signInStop()]);
  threadRoot().setAttribute('inert', '');
  await settleFrames();
  expect(startStatus()).toBe('');

  cleanup();
  renderThread(info.threadId);
  await waitFor(() => expect(startStatus()).toBe(SIGN_IN_HEADLINE));
});

test('a chat whose page stops being inert announces without being shown again', async () => {
  const info = echoThread({ status: 'auth_required', lastSeq: 0 });
  mountThread(info, [signInStop()]);
  threadRoot().setAttribute('inert', '');
  await settleFrames();
  expect(startStatus()).toBe('');

  threadRoot().removeAttribute('inert');
  await waitFor(() => expect(startStatus()).toBe(SIGN_IN_HEADLINE));
});

test('a chat whose replay passes an old sign-in stop stays quiet while replay catches up', async () => {
  const info = echoThread({ status: 'ready', lastSeq: 1 });
  mountThread(info);
  await screen.findByTestId('agent-thread-start-status');
  const record = recordStartStatus();

  await receive({ op: 'subscribed', threadId: info.threadId, fromSeq: 0, info });
  await receive({ op: 'events', threadId: info.threadId, fromSeq: 0, events: [signInStop()] });
  expect((await screen.findByTestId('agent-thread-auth-method')).textContent).toContain('Log in');
  await settleFrames();
  await receive({
    op: 'events',
    threadId: info.threadId,
    fromSeq: 1,
    events: [{ kind: 'status', status: 'ready', ts: 3 } satisfies ThreadEvent],
  });
  await waitFor(() => expect(screen.queryByTestId('agent-thread-auth-method')).toBeNull());
  await settleFrames();
  record.stop();

  expect(announced(record.heard)).toEqual([]);
});

test('a saved chat stays quiet when its old sign-in stop replays after it opens', async () => {
  const info = echoThread({ status: 'exited', archived: true, lastSeq: 0 });
  mountThread(info);
  await screen.findByTestId('agent-thread-start-status');
  const record = recordStartStatus();

  await receive({ op: 'events', threadId: info.threadId, fromSeq: 0, events: [signInStop()] });
  await settleFrames();
  record.stop();

  expect(announced(record.heard)).toEqual([]);
});

test('a retry refused for a named reason shows that reason as written copy behind the disclosure', async () => {
  const info = echoThread({ status: 'auth_required' });
  mountThread(info);

  await userEvent.click(await screen.findByTestId('agent-thread-auth-action'));
  const reqId = await nextFrame('retry', 1);
  await receive({
    op: 'error',
    code: 'not-ready',
    reason: 'signing-in',
    message: 'a sign-in is in progress',
    reqId,
    threadId: info.threadId,
  });

  const failed = await screen.findByTestId('agent-thread-retry-failed');
  await userEvent.click(within(failed).getByRole('button', { name: 'Show details' }));
  expect(screen.getByTestId('agent-thread-retry-failed-details').textContent).toBe(
    'A sign-in is still in progress. Try again once it finishes.',
  );
});

test('a retry still in flight stays busy when an earlier retry answers late', async () => {
  const info = echoThread({ status: 'auth_required' });
  mountThread(info);
  const retry = async () => {
    const offer = await screen.findByTestId('agent-thread-auth-action');
    expect(offer.getAttribute('data-auth-offer-kind')).toBe('retry');
    return offer;
  };

  await userEvent.click(await retry());
  const first = await nextFrame('retry', 1);
  await receive({ op: 'info', info: { ...info, status: 'spawning' } });
  await receive({ op: 'info', info: { ...info, status: 'auth_required' } });
  await waitFor(async () => expect((await retry()).hasAttribute('disabled')).toBe(false));

  await userEvent.click(await retry());
  const second = await nextFrame('retry', 2);
  await receive({ op: 'error', code: 'spawn-failed', message: 'first spawn failed', reqId: first });

  expect((await retry()).hasAttribute('disabled')).toBe(true);
  expect((await retry()).getAttribute('aria-busy')).toBe('true');
  expect(screen.getByTestId('agent-thread-auth-status').textContent).toBe('Retrying');
  expect(threadRoot().getAttribute('data-thread-recovery-state')).toBe('retrying');

  await receive({ op: 'retried', reqId: second, info: { ...info, status: 'auth_required' } });
  await waitFor(async () => expect((await retry()).hasAttribute('disabled')).toBe(false));
  expect(framesOf('retry')).toHaveLength(2);
});

test('while a new chat starts from a chat that could not resume, the chat says so and takes no message', async () => {
  const info = echoThread({ status: 'exited', archived: true, resumable: true });
  mountThread(info);

  await typeDraft(info.threadId, 'finish the migration');
  await userEvent.click(screen.getByTestId('agent-thread-send'));
  const resume = await nextFrame('resume', 1);
  await receive({
    op: 'error',
    code: 'capacity',
    message: 'maximum of 8 concurrent agent threads',
    reqId: resume,
    threadId: info.threadId,
  });
  const banner = await screen.findByTestId('agent-thread-resume-failed');
  expect(banner.textContent).toContain('maximum of 8 concurrent agent threads');

  const newChat = screen.getByTestId('agent-thread-resume-fallback-new');
  await userEvent.click(newChat);
  const create = await nextFrame('create', 1);

  expect(threadRoot().getAttribute('data-thread-recovery-state')).toBe('starting-new-chat');
  expect(screen.getByTestId('agent-thread-resume-failed').textContent).toContain(
    'maximum of 8 concurrent agent threads',
  );
  expect(screen.getByTestId('agent-thread-resume-fallback-new')).toBe(newChat);
  expect(newChat.getAttribute('aria-busy')).toBe('true');
  expect(newChat.hasAttribute('disabled')).toBe(true);
  expect(screen.getByTestId('agent-thread-auth-status').textContent).toBe('Starting Echo…');
  expect(screen.getByRole('textbox', { name: 'Message Echo' }).getAttribute('aria-disabled')).toBe(
    'true',
  );
  expect(screen.getByTestId('agent-thread-send').hasAttribute('disabled')).toBe(true);

  await receive({ op: 'created', reqId: create, info: echoThread({ status: 'spawning' }) });
  await waitFor(() =>
    expect(screen.getByTestId('agent-thread-send').hasAttribute('disabled')).toBe(false),
  );
  expect(threadRoot().getAttribute('data-thread-recovery-state')).toBe('idle');
  expect(framesOf('resume')).toHaveLength(1);
});

test('a launch message stranded by sign-in goes back to the agent whole while the chat shows the words typed', async () => {
  const typed = 'can we do some research about dragons here';
  const launchPrompt = `You're an agent working inside OpenKnowledge. Let's work on @dragons.md using OpenKnowledge.\n\n> ${typed}`;
  const info = echoThread({ status: 'auth_required' });
  mountThread(info, [
    { kind: 'user_message', content: launchPrompt, shownAs: typed, ts: 1 },
    { kind: 'status', status: 'auth_required', failure: { reason: 'auth-required' }, ts: 2 },
  ]);

  await userEvent.click(await screen.findByTestId('agent-thread-retry'));
  const reqId = await nextFrame('retry', 1);
  await receive({ op: 'retried', reqId, info: { ...info, status: 'ready' } });

  await waitFor(() => expect(framesOf('prompt')).toHaveLength(1));
  expect(framesOf('prompt')[0]).toMatchObject({
    content: launchPrompt,
    shownAs: typed,
    resendOfSeq: 0,
  });

  await receive({
    op: 'events',
    threadId: info.threadId,
    fromSeq: 2,
    events: [
      { kind: 'user_message', content: launchPrompt, shownAs: typed, resendOfSeq: 0, ts: 3 },
    ],
  });
  const shown = await screen.findByTestId('agent-thread-user-message');
  expect(shown.textContent).toContain(typed);
  expect(shown.textContent).not.toContain("You're an agent working inside OpenKnowledge");
});

test('a first message resent after sign-in shows once, in the chat that resent it and when the chat is opened again', async () => {
  const prompt = 'Help me migrate from my earlier OpenKnowledge.';
  const info = echoThread({ status: 'auth_required', lastSeq: 8 });
  const log: ThreadEvent[] = [
    { kind: 'status', status: 'spawning', ts: 1 },
    { kind: 'status', status: 'spawning', ts: 2 },
    { kind: 'status', status: 'ready', ts: 3 },
    { kind: 'title_changed', title: 'Migrate from my earlier OpenKnowledge.', ts: 4 },
    { kind: 'user_message', content: prompt, ts: 4 },
    { kind: 'turn_started', ts: 4 },
    { kind: 'status', status: 'running', ts: 4 },
    { kind: 'turn_ended', stopReason: 'cancelled', ts: 4 },
    {
      kind: 'status',
      status: 'auth_required',
      detail: 'sign in required: Authentication required',
      failure: {
        reason: 'auth-required',
        agentMessage: 'Authentication required',
        authMethods: [],
      },
      ts: 4,
    },
  ];
  mountThread(info, log);
  const append = async (events: ThreadEvent[]): Promise<void> => {
    await receive({ op: 'events', threadId: info.threadId, fromSeq: log.length, events });
    log.push(...events);
  };

  await userEvent.click(await screen.findByTestId('agent-thread-retry'));
  const retry = await nextFrame('retry', 1);
  await append([
    { kind: 'status', status: 'spawning', ts: 5 },
    { kind: 'status', status: 'spawning', ts: 6 },
    { kind: 'status', status: 'ready', ts: 7 },
  ]);
  await receive({ op: 'retried', reqId: retry, info: { ...info, status: 'ready', lastSeq: 11 } });

  const resend = await nextFrame('prompt', 1);
  expect(framesOf('prompt')[0]).toMatchObject({ content: prompt, resendOfSeq: 4 });
  await receive({ op: 'message_accepted', reqId: resend });
  await append([
    { kind: 'user_message', content: prompt, resendOfSeq: 4, ts: 8 },
    { kind: 'turn_started', ts: 8 },
    { kind: 'status', status: 'running', ts: 8 },
    { kind: 'turn_ended', stopReason: 'end_turn', ts: 9 },
    { kind: 'status', status: 'ready', ts: 9 },
  ]);
  await receive({ op: 'info', info: { ...info, status: 'ready', lastSeq: log.length - 1 } });
  await waitFor(() => expect(screen.queryAllByTestId('agent-thread-user-message')).toHaveLength(1));

  resetThreadView();
  mountThread(echoThread({ ...info, status: 'ready', lastSeq: log.length - 1 }), log);
  const reopened = await screen.findAllByTestId('agent-thread-user-message');
  expect(reopened.map((message) => message.textContent)).toEqual([expect.stringContaining(prompt)]);
});

test.for([
  ['after the agent was ready again', [{ kind: 'status', status: 'ready', ts: 7 }]],
  ['while the chat still waited for sign-in', []],
] satisfies [string, ThreadEvent[]][])(
  'Try again after sign-in turns down a message sent again %s sends that message, not the one shown before it',
  async ([, between]) => {
    const log: ThreadEvent[] = [
      { kind: 'status', status: 'ready', ts: 1 },
      { kind: 'user_message', content: 'first', ts: 2 },
      { kind: 'turn_started', ts: 2 },
      { kind: 'turn_ended', stopReason: 'cancelled', ts: 2 },
      signInStop(3),
      { kind: 'status', status: 'ready', ts: 4 },
      { kind: 'user_message', content: 'second', ts: 5 },
      { kind: 'turn_started', ts: 5 },
      { kind: 'turn_ended', stopReason: 'cancelled', ts: 5 },
      signInStop(6),
      ...between,
      { kind: 'user_message', content: 'first', resendOfSeq: 1, ts: 8 },
      { kind: 'turn_started', ts: 8 },
      { kind: 'turn_ended', stopReason: 'cancelled', ts: 8 },
      signInStop(9),
    ];
    const info = echoThread({ status: 'auth_required', lastSeq: log.length - 1 });
    mountThread(info, log);
    const shownMessages = () =>
      screen.queryAllByTestId('agent-thread-user-message').map((message) => message.textContent);

    await userEvent.click(await screen.findByTestId('agent-thread-retry'));
    const retry = await nextFrame('retry', 1);
    await receive({ op: 'retried', reqId: retry, info: { ...info, status: 'ready' } });

    await waitFor(() => expect(framesOf('prompt')).toHaveLength(1));
    expect(framesOf('prompt')[0]).toMatchObject({ content: 'first', resendOfSeq: 1 });
    await receive({
      op: 'events',
      threadId: info.threadId,
      fromSeq: log.length,
      events: [{ kind: 'user_message', content: 'first', resendOfSeq: 1, ts: 10 }],
    });
    await waitFor(() =>
      expect(shownMessages()).toEqual([
        expect.stringContaining('first'),
        expect.stringContaining('second'),
      ]),
    );
  },
);

test('Edit and resend keeps the failed message out of the chat after an earlier sign-in notice clears', async () => {
  const failed = 'give me a haiku about tokens';
  const info = echoThread({ status: 'error' });
  mountThread(info, [
    signInStop(1),
    { kind: 'user_message', content: failed, ts: 2 },
    {
      kind: 'status',
      status: 'error',
      failure: { reason: 'prompt', agentMessage: 'the agent stopped' },
      ts: 3,
    },
  ]);
  expect((await screen.findByTestId('agent-thread-user-message')).textContent).toContain(failed);
  expect(screen.getAllByTestId('agent-thread-notice')).toHaveLength(2);

  await userEvent.click(await screen.findByTestId('agent-thread-restore'));
  expect(screen.getByRole('textbox', { name: 'Message Echo' }).textContent).toContain(failed);
  expect(screen.queryByTestId('agent-thread-user-message')).toBeNull();
  expect(screen.getAllByTestId('agent-thread-notice')).toHaveLength(1);

  await receive({
    op: 'events',
    threadId: info.threadId,
    fromSeq: 3,
    events: [{ kind: 'status', status: 'ready', ts: 4 }],
  });
  await waitFor(() => expect(screen.queryAllByTestId('agent-thread-notice')).toHaveLength(0));
  expect(screen.queryByTestId('agent-thread-user-message')).toBeNull();
});

const queuedLaunch = {
  id: 'queued-launch',
  content:
    "You're an agent working inside OpenKnowledge. Let's work on @dragons.md.\n\n> what lives in the north",
  shownAs: 'what lives in the north',
  ts: 1,
};

test('a queued launch message shows the words typed, and editing it starts from them', async () => {
  mountThread(echoThread({ status: 'running', queue: [queuedLaunch] }), [
    { kind: 'turn_started', ts: 1 },
  ]);
  const row = await screen.findByTestId('agent-thread-queued');
  expect(row.textContent).toContain(queuedLaunch.shownAs);
  expect(row.textContent).not.toContain('@dragons.md');

  await userEvent.click(screen.getByTestId('agent-thread-queued-edit'));
  expect(screen.getByTestId<HTMLTextAreaElement>('agent-thread-queued-input').value).toBe(
    queuedLaunch.shownAs,
  );
  await userEvent.click(screen.getByTestId('agent-thread-queued-save'));
  expect(framesOf('queue_edit')).toEqual([]);

  await userEvent.click(screen.getByTestId('agent-thread-queued-edit'));
  await userEvent.fill(screen.getByTestId('agent-thread-queued-input'), 'what lives in the south');
  await userEvent.click(screen.getByTestId('agent-thread-queued-save'));
  await nextFrame('queue_edit', 1);
  expect(framesOf('queue_edit').map((frame) => frame.content)).toEqual(['what lives in the south']);
});

test('a steer and a queued message from a launch show the words typed, and Stop leaves them out of the composer', async () => {
  mountThread(
    echoThread({
      status: 'running',
      steer: {
        content:
          "You're an agent working inside OpenKnowledge. Let's work on @dragons.md.\n\n> look closer",
        shownAs: 'look closer',
        ts: 2,
      },
      queue: [queuedLaunch],
    }),
    [{ kind: 'turn_started', ts: 1 }],
  );
  const steer = await screen.findByTestId('agent-thread-steer-pending');
  expect(steer.textContent).toContain('look closer');
  expect(steer.textContent).not.toContain('@dragons.md');

  await userEvent.click(screen.getByTestId('agent-thread-cancel'));

  await waitFor(() => expect(framesOf('cancel')).toHaveLength(1));
  expect(screen.getByRole('textbox', { name: 'Message Echo' }).textContent).toBe('');
  expect(screen.getByTestId('agent-thread-steer-pending').textContent).toContain('look closer');
  const row = screen.getByTestId('agent-thread-queued');
  expect(row.textContent).toContain(queuedLaunch.shownAs);
  expect(row.textContent).not.toContain('@dragons.md');
});
