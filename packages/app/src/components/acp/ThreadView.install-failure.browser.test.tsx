import type {
  ThreadAuthMethod,
  ThreadEvent,
  ThreadInfo,
} from '@inkeep/openknowledge-core/acp/thread-protocol';
import { screen, waitFor, within } from '@testing-library/react';
import { afterEach, expect, test, vi } from 'vitest';
import { userEvent } from 'vitest/browser';
import {
  echoThread,
  framesOf,
  mountThread,
  nextFrame,
  receive,
  resetThreadView,
  typeDraft,
} from './thread-view-socket.test-helper';

vi.mock('@/editor/DocumentContext', () => ({
  useDocumentContext: () => ({ systemProvider: null, activeDocName: null }),
  useOptionalDocumentContext: () => ({ systemProvider: null, activeDocName: null }),
}));

afterEach(resetThreadView);

const RAW = 'installing echo@1.0.0 failed: archive checksum mismatch: expected 00, got ab';

function installFailure(installReason: string): ThreadEvent {
  return {
    kind: 'status',
    status: 'error',
    detail: RAW,
    failure: { reason: 'connect', installReason, agentMessage: RAW },
    ts: 2,
  } as ThreadEvent;
}

test('an install that failed for a named reason says why, and keeps the raw message', async () => {
  mountThread(echoThread({ status: 'error' }), [installFailure('checksum-mismatch')]);

  const notice = await screen.findByTestId('agent-thread-notice');
  expect(notice.textContent).toContain(
    "Echo wasn't installed because its download was damaged or didn't match the published file. Try again, or wait for a new version if it keeps failing.",
  );
  expect(notice.textContent).not.toContain("Echo couldn't start.");
  expect(notice.textContent).toContain(RAW);
});

test('an install reason this app does not know reads as the plain start failure', async () => {
  mountThread(echoThread({ status: 'error' }), [installFailure('a-reason-from-a-newer-server')]);

  const notice = await screen.findByTestId('agent-thread-notice');
  expect(notice.textContent).toContain("Echo couldn't start.");
  expect(notice.textContent).toContain(RAW);
});

test('a start that fails to install announces the same reason the notice shows', async () => {
  const info = echoThread({ status: 'installing' });
  mountThread(info);
  await receive({
    op: 'events',
    threadId: info.threadId,
    fromSeq: 0,
    events: [installFailure('download-failed')],
  });
  await receive({ op: 'info', info: { ...info, status: 'error', lastSeq: 0 } });

  const copy = "Echo couldn't be downloaded. Check your internet connection and try again.";
  expect((await screen.findByTestId('agent-thread-notice')).textContent).toContain(copy);
  await waitFor(() =>
    expect(screen.getByTestId('agent-thread-start-status').textContent).toBe(copy),
  );
});

test('a failure reason this app does not know reads as the plain start failure', async () => {
  mountThread(echoThread({ status: 'error' }), [
    {
      kind: 'status',
      status: 'error',
      detail: RAW,
      failure: { reason: 'a-reason-from-a-newer-host', agentMessage: RAW },
      ts: 2,
    } as unknown as ThreadEvent,
  ]);

  const notice = await screen.findByTestId('agent-thread-notice');
  expect(notice.textContent).toContain("Echo couldn't start.");
  expect(notice.textContent).not.toContain('[object Object]');
  expect(notice.textContent).toContain(RAW);
});

test('a confirmed Windows runtime omission explains recovery and keeps the technical detail behind disclosure', async () => {
  const info = echoThread({
    status: 'spawning',
    agent: { id: 'claude-acp', name: 'Claude', source: 'registry' },
  });
  mountThread(info);
  const detail = 'Claude native binary not found for win32-x64.';
  await receive({
    op: 'events',
    threadId: info.threadId,
    fromSeq: 0,
    events: [
      {
        kind: 'status',
        status: 'error',
        ts: 2,
        failure: {
          reason: 'session-setup',
          explanation: 'windows-runtime-omitted',
          agentMessage: 'Internal error',
          machineDetail: detail,
        },
      },
    ],
  });
  await receive({ op: 'info', info: { ...info, status: 'error', lastSeq: 0 } });
  const notice = await screen.findByTestId('agent-thread-notice');
  expect(notice.textContent).toContain(
    'Allow optional packages in npm or configure a working Claude executable',
  );
  expect(notice.textContent).not.toContain(detail);
  await waitFor(() =>
    expect(screen.getByTestId('agent-thread-start-status').textContent).toContain(
      'Allow optional packages in npm',
    ),
  );
  await userEvent.click(screen.getByRole('button', { name: 'Show details' }));
  expect(notice.textContent).toContain(detail);
});

const terminalMethod = {
  id: 'claude-ai-login',
  kind: 'terminal',
  name: 'Claude Subscription',
  terminalLaunchAvailable: true,
} as const;
const incompleteMethod = {
  ...terminalMethod,
  incompleteClaudeRuntime: true,
} satisfies ThreadAuthMethod;
const browserLogin = { id: 'browser', name: 'Browser' };
const executableAdvice = /CLAUDE_CODE_EXECUTABLE|claude\.exe|working (?:copy of )?Claude/i;

function mountClaude(status: 'spawning' | 'ready') {
  vi.stubGlobal('okDesktop', {
    config: { ptyAvailable: true, capabilities: { localFs: true } },
    terminal: {},
  });
  const info = echoThread({
    status,
    agent: { id: 'claude-acp', name: 'Claude', source: 'registry' },
    lastSeq: 0,
  });
  mountThread(info, [{ kind: 'status', status, ts: 1 }]);
  return info;
}

async function receiveAuthRequired(
  info: ThreadInfo,
  methods: readonly ThreadAuthMethod[],
  seq: number,
) {
  await receive({ op: 'info', info: { ...info, status: 'auth_required', lastSeq: seq } });
  await receive({
    op: 'events',
    threadId: info.threadId,
    fromSeq: seq,
    events: [
      {
        kind: 'status',
        status: 'auth_required',
        ts: seq + 1,
        failure: { reason: 'auth-required', authMethods: methods },
      },
    ],
  });
  return screen.findByTestId('agent-thread-notice');
}

function expectNoRepairAdvice(notice: HTMLElement) {
  expect.soft(notice.textContent).not.toMatch(/\bnpm(?:\.cmd)?\b/i);
  expect.soft(notice.textContent).not.toMatch(/\bFOLDER\b|file:\/\/\/|%20/);
  expect.soft(notice.textContent).not.toMatch(executableAdvice);
}

async function expectConditionalTerminalHelp(info: ThreadInfo, seq: number) {
  const notice = await receiveAuthRequired(info, [incompleteMethod], seq);
  const offer = within(notice);
  const button = offer.getByRole('button', { name: 'Open terminal to sign in' });
  const guidance = offer.getByText(/\bif\b/i);
  expect(button).toBeVisible();
  expect(guidance).toBeVisible();
  expect.soft(guidance.textContent).toMatch(/(?:can['’]t|cannot) find Claude/i);
  expect.soft(guidance.textContent).toMatch(/Claude adapter/i);
  expect.soft(guidance.textContent).toMatch(/\bincomplete\b/i);
  expect(button).toHaveAccessibleDescription(guidance.textContent);
  expect
    .soft(notice.textContent)
    .not.toMatch(/\b(?:project(?:['’]s|-local)?|cached?)\s+(?:copy|adapter|installation)\b/i);
  expectNoRepairAdvice(notice);
}

test('Claude sign-in guidance at startup', async () => {
  await expectConditionalTerminalHelp(mountClaude('spawning'), 1);
});

test('Claude sign-in guidance after a prompt', async () => {
  const info = mountClaude('ready');
  const prompt = 'Summarize this note';
  const composer = await screen.findByRole('textbox', { name: 'Message Claude' });
  await userEvent.type(composer, prompt);
  await userEvent.click(screen.getByTestId('agent-thread-send'));
  const reqId = await nextFrame('prompt', 1);
  expect(framesOf('prompt')[0]).toMatchObject({ threadId: info.threadId, content: prompt });
  await receive({ op: 'info', info: { ...info, status: 'running', lastSeq: 3 } });
  await receive({ op: 'message_accepted', reqId });
  await receive({
    op: 'events',
    threadId: info.threadId,
    fromSeq: 1,
    events: [
      { kind: 'user_message', content: prompt, ts: 2 },
      { kind: 'turn_started', ts: 3 },
      { kind: 'status', status: 'running', ts: 4 },
    ],
  });
  expect(await screen.findByText(prompt)).toBeVisible();
  await receive({
    op: 'events',
    threadId: info.threadId,
    fromSeq: 4,
    events: [{ kind: 'turn_ended', stopReason: 'cancelled', ts: 5 }],
  });
  await expectConditionalTerminalHelp(info, 5);
});

test.each([
  ['healthy install', [terminalMethod], 'Open terminal to sign in'],
  ['in-app sign-in', [browserLogin, incompleteMethod], 'Sign in with Browser'],
  [
    'other terminal method',
    [{ ...terminalMethod, id: 'other-login', name: 'Other login' }, incompleteMethod],
    'Open terminal to sign in',
  ],
] as const)('Claude sign-in guidance is absent for %s', async (_scenario, methods, action) => {
  const notice = await receiveAuthRequired(mountClaude('spawning'), methods, 1);
  const button = within(notice).getByRole('button', { name: action });
  expect(button).toBeVisible();
  expect(button).not.toHaveAccessibleDescription();
  expect(notice.textContent).not.toMatch(
    /Claude adapter|incomplete|optional (?:packages|dependencies)/i,
  );
  expectNoRepairAdvice(notice);
});

test('a resume that could not install the agent says why, and keeps the raw message', async () => {
  const info = echoThread({ status: 'exited', archived: true, resumable: true });
  mountThread(info);

  await typeDraft(info.threadId, 'carry on');
  await userEvent.click(screen.getByTestId('agent-thread-send'));
  const resume = await nextFrame('resume', 1);
  await receive({
    op: 'error',
    code: 'install-failed',
    installReason: 'download-failed',
    message: 'Could not install echo@1.0.0.',
    reqId: resume,
    threadId: info.threadId,
  });

  const banner = await screen.findByTestId('agent-thread-resume-failed');
  expect(banner.textContent).toContain(
    "Couldn't resume this chat: Echo couldn't be downloaded. Check your internet connection and try again.",
  );
  expect(banner.textContent).toContain('Could not install echo@1.0.0.');
});
