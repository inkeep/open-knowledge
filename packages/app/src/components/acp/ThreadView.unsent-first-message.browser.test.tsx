import type {
  AttachmentPart,
  ThreadClientFrame,
  ThreadEvent,
  ThreadInfo,
} from '@inkeep/openknowledge-core/acp/thread-protocol';
import type {
  ChatAttachmentRequest,
  ChatAttachmentResult,
} from '@inkeep/openknowledge-core/desktop-bridge';
import { OK_THREAD_SURFACE_PREAMBLE } from '@inkeep/openknowledge-core/handoff';
import { act, screen, waitFor, within } from '@testing-library/react';
import { afterEach, expect, onTestFinished, test, vi } from 'vitest';
import { userEvent } from 'vitest/browser';
import type { ResolvedNavigationTarget } from '@/components/navigation-targets';
import { __resetPageListCacheForTests, setPageListCache } from '@/editor/page-list-cache';
import { launchAgentThread } from '@/lib/acp/launch-agent-thread';
import { getAgentThreadClient } from '@/lib/acp/thread-client';
import { stageThreadDraftContent } from '@/lib/acp/thread-draft-staging';
import {
  dropFirstMessage,
  holdFirstMessage,
  isFirstMessageHeld,
} from '@/lib/acp/unsent-first-message';
import { dynamicActivate } from '@/lib/activate-locale';
import { switchBrainScope } from '@/lib/brain-scope';
import { toast } from '@/lib/toast';
import { emulateForcedColors } from '../../../tests/foundation/forced-colors.test-helper';
import {
  connectThreads,
  dropThreadSocket,
  echoThread,
  framesOf,
  mountThread,
  nextFrame,
  openThreadSocket,
  receive,
  renderThread,
  resetThreadView,
} from './thread-view-socket.test-helper';

const editor = vi.hoisted((): { activeTarget: ResolvedNavigationTarget | null } => ({
  activeTarget: null,
}));

vi.mock('@/editor/DocumentContext', () => ({
  useDocumentContext: () => ({
    systemProvider: null,
    activeDocName: null,
    activeTarget: editor.activeTarget,
  }),
  useOptionalDocumentContext: () => ({
    systemProvider: null,
    activeDocName: null,
    activeTarget: editor.activeTarget,
  }),
}));

const { recordOnboardingUsedAgents } = vi.hoisted(() => ({
  recordOnboardingUsedAgents: vi.fn(),
}));
vi.mock('@/lib/onboarding-signals', () => ({ recordOnboardingUsedAgents }));

afterEach(() => {
  resetThreadView();
  recordOnboardingUsedAgents.mockClear();
  editor.activeTarget = null;
  switchBrainScope({ brainPath: null });
});

const CURRENT_HOST = { pathOnly: true, sendAcknowledgements: true, projectFiles: true };
const notePrompt = 'You are working in a note the person has open. Summarize the notes.';
const noteWording = 'Summarize the notes';
const notePassage: AttachmentPart = { kind: 'project-file', path: 'notes/q3.md', name: 'q3.md' };

const signInStop = {
  kind: 'status',
  status: 'auth_required',
  detail: 'sign in required',
  failure: {
    reason: 'auth-required',
    agentMessage: 'Authentication required',
    authMethods: [{ id: 'login', name: 'Log in' }],
  },
  ts: 2,
} satisfies ThreadEvent;
const errorStop = {
  kind: 'status',
  status: 'error',
  detail: 'agent failed to start',
  failure: { reason: 'connect', agentMessage: 'spawn failed' },
  ts: 2,
} satisfies ThreadEvent;
const exitStop = {
  kind: 'status',
  status: 'exited',
  detail: 'agent exited (1)',
  ts: 2,
} satisfies ThreadEvent;
const spawning = { kind: 'status', status: 'spawning', ts: 3 } satisfies ThreadEvent;
const ready = { kind: 'status', status: 'ready', ts: 4 } satisfies ThreadEvent;

const nextSeq = new Map<string, number>();

async function deliver(info: ThreadInfo, ...events: ThreadEvent[]): Promise<void> {
  for (const event of events) {
    const seq = nextSeq.get(info.threadId) ?? 0;
    nextSeq.set(info.threadId, seq + 1);
    await receive({ op: 'event', threadId: info.threadId, seq, event });
  }
}

function connectToCurrentHost(): void {
  connectThreads([]);
  getAgentThreadClient().receiveServerFrame(
    JSON.stringify({ op: 'threads', threads: [], attachmentCapabilities: CURRENT_HOST }),
  );
}

async function launchChat(
  request: Omit<Extract<Parameters<typeof launchAgentThread>[0], { stageDraft?: never }>, 'agent'>,
  creates = 1,
  created: Partial<ThreadInfo> = {},
): Promise<ThreadInfo> {
  const started = launchAgentThread({ agent: { source: 'custom', id: 'echo' }, ...request });
  const reqId = await nextFrame('create', creates);
  const info = echoThread({ status: 'spawning', ...created });
  await receive({ op: 'created', reqId, info });
  expect(await started).toBe('started');
  return info;
}

async function openChatFromNote(): Promise<ThreadInfo> {
  connectToCurrentHost();
  const info = await launchChat({
    prompt: notePrompt,
    titleHint: noteWording,
    attachments: [notePassage],
  });
  renderThread(info.threadId);
  return info;
}

function watchRosterRefresh(): (threads: ThreadInfo[]) => Promise<void> {
  const refreshes = vi.spyOn(getAgentThreadClient(), 'refreshThreads');
  onTestFinished(() => refreshes.mockRestore());
  return async (threads) => {
    await vi.waitFor(() => expect(refreshes).toHaveBeenCalledTimes(1));
    await openThreadSocket();
    await receive({ op: 'threads', threads, attachmentCapabilities: CURRENT_HOST });
    await act(async () => {
      await refreshes.mock.results[0]?.value;
    });
  };
}

function launchRequest(count: number): Extract<ThreadClientFrame, { op: 'create' }> {
  const frame = framesOf('create')[count - 1] as ThreadClientFrame | undefined;
  if (frame?.op !== 'create') throw new Error(`no launch request ${count}`);
  return frame;
}

function unsentBar(): HTMLElement | null {
  return screen.queryByTestId('agent-thread-unsent-first-message');
}

function composer(): HTMLElement {
  return screen.getByRole('textbox', { name: 'Message Echo' });
}

test("a note's first message stopped by sign-in waits in the chat, and goes once with its wording and passage when the person sends it", async () => {
  const info = await openChatFromNote();
  expect(unsentBar()).toBeNull();

  await deliver(info, signInStop);

  const bar = await screen.findByTestId('agent-thread-unsent-first-message');
  expect(bar.textContent).toContain(
    "Your message wasn't sent. You can send it once Echo is ready.",
  );
  expect(bar.textContent).toContain(noteWording);
  expect(bar.textContent).not.toContain(notePrompt);
  expect(bar.textContent).toContain('q3.md');
  expect(within(bar).queryByRole('button', { name: 'Send it' })).toBeNull();
  expect(screen.getByTestId('agent-thread-unsent-first-message-status').textContent).toBe(
    "Your message wasn't sent. You can send it once Echo is ready.",
  );

  await deliver(info, spawning, ready);

  const send = await within(bar).findByRole('button', { name: 'Send it' });
  expect(framesOf('prompt')).toHaveLength(0);
  await userEvent.click(send);

  const reqId = await nextFrame('prompt', 1);
  expect(framesOf('prompt')[0]).toEqual({
    op: 'prompt',
    threadId: info.threadId,
    reqId,
    content: notePrompt,
    shownAs: noteWording,
    attachments: [notePassage],
  });
  await receive({ op: 'message_accepted', reqId });

  await waitFor(() => expect(unsentBar()).toBeNull());
  await waitFor(() => expect(document.activeElement).toBe(composer()));
  expect(framesOf('prompt')).toHaveLength(1);
});

test('a first message the agent received is not offered again when the agent stops later', async () => {
  connectToCurrentHost();
  const info = await launchChat({ prompt: 'Summarize the notes' });
  renderThread(info.threadId);

  await deliver(
    info,
    ready,
    { kind: 'user_message', content: 'Summarize the notes', ts: 5 },
    { ...errorStop, ts: 6 },
  );

  await screen.findByText('Summarize the notes');
  expect(unsentBar()).toBeNull();
});

test('the first message waits while another message the person sent is still running', async () => {
  const info = await openChatFromNote();
  await deliver(
    info,
    signInStop,
    spawning,
    ready,
    { kind: 'user_message', content: 'Hello?', ts: 5 },
    {
      kind: 'turn_started',
      ts: 6,
    },
  );

  const bar = await screen.findByTestId('agent-thread-unsent-first-message');
  await waitFor(() =>
    expect(bar.textContent).toContain(
      "Your message wasn't sent. You can send it once Echo is ready.",
    ),
  );
  expect(within(bar).queryByRole('button', { name: 'Send it' })).toBeNull();

  await deliver(info, { kind: 'turn_ended', stopReason: 'end_turn', ts: 7 });

  await within(bar).findByRole('button', { name: 'Send it' });
});

test('the first message waits while a message typed in the input is on its way, saying it waits for that message, and is offered again once that turn ends', async () => {
  const info = await openChatFromNote();
  await deliver(info, signInStop, spawning, ready);
  const bar = await screen.findByTestId('agent-thread-unsent-first-message');
  await within(bar).findByRole('button', { name: 'Send it' });

  await userEvent.type(composer(), 'Hello?');
  await userEvent.click(screen.getByTestId('agent-thread-send'));
  const reqId = await nextFrame('prompt', 1);

  await waitFor(() =>
    expect(bar.textContent).toContain(
      "Your message wasn't sent. You can send it once your other message has finished sending.",
    ),
  );
  expect(bar.textContent).not.toContain('once Echo is ready');
  expect(within(bar).queryByRole('button', { name: 'Send it' })).toBeNull();

  await deliver(
    info,
    { kind: 'user_message', content: 'Hello?', ts: 5 },
    { kind: 'turn_started', ts: 6 },
  );
  await receive({ op: 'message_accepted', reqId });
  await waitFor(() => expect(bar.textContent).toContain(WAITING_HEADLINE));
  expect(within(bar).queryByRole('button', { name: 'Send it' })).toBeNull();
  await deliver(info, { kind: 'turn_ended', stopReason: 'end_turn', ts: 7 });

  await within(bar).findByRole('button', { name: 'Send it' });
  expect(framesOf('prompt')).toHaveLength(1);
});

test('a send whose answer is lost warns before sending again, and once the chat shows the message arrived the bar goes and Use with agents is checked off', async () => {
  const info = await openChatFromNote();
  await deliver(info, signInStop, spawning, ready);
  const bar = await screen.findByTestId('agent-thread-unsent-first-message');
  await userEvent.click(await within(bar).findByRole('button', { name: 'Send it' }));
  await nextFrame('prompt', 1);

  await dropThreadSocket();

  await waitFor(() =>
    expect(bar.textContent).toContain(
      'Your message may already have been sent. Check the chat before you send it again.',
    ),
  );
  expect(within(bar).queryByRole('button', { name: 'Send it' })).toBeNull();
  const echoSeq = nextSeq.get(info.threadId) ?? 0;
  await openThreadSocket();
  await receive({
    op: 'threads',
    threads: [{ ...info, status: 'ready', lastSeq: echoSeq }],
    attachmentCapabilities: CURRENT_HOST,
  });
  expect(unsentBar()).not.toBeNull();
  expect(within(bar).queryByRole('button', { name: 'Send it' })).toBeNull();
  expect(recordOnboardingUsedAgents).not.toHaveBeenCalled();
  await receive({
    op: 'events',
    threadId: info.threadId,
    fromSeq: echoSeq,
    events: [
      {
        kind: 'user_message',
        content: notePrompt,
        shownAs: noteWording,
        attachments: [notePassage],
        ts: 5,
      },
    ],
  });

  await waitFor(() => expect(unsentBar()).toBeNull());
  await waitFor(() => expect(document.activeElement).toBe(composer()));
  expect(framesOf('prompt')).toHaveLength(1);
  expect(recordOnboardingUsedAgents).toHaveBeenCalled();
});

test('an agent that exits before it is ready offers to send the first message in a new chat', async () => {
  const info = await openChatFromNote();

  await deliver(info, exitStop);

  const bar = await screen.findByTestId('agent-thread-unsent-first-message');
  expect(bar.textContent).toContain("Your message wasn't sent.");
  await userEvent.click(within(bar).getByRole('button', { name: 'Send in new chat' }));

  const reqId = await nextFrame('create', 2);
  const firstLaunch = launchRequest(1);
  expect(firstLaunch).toMatchObject({
    prompt: notePrompt,
    titleHint: noteWording,
    attachments: [notePassage],
  });
  const secondLaunch = launchRequest(2);
  expect(secondLaunch).toEqual({
    ...firstLaunch,
    reqId,
    submissionId: secondLaunch.submissionId,
    clickLead: { msToCreateCall: expect.any(Number), msToCreateFrame: expect.any(Number) },
  });
  expect(secondLaunch.submissionId).not.toBe(firstLaunch.submissionId);
  await receive({ op: 'created', reqId, info: echoThread({ status: 'spawning' }) });

  await waitFor(() => expect(unsentBar()).toBeNull());
});

test("on the desktop app, a new chat gets its own copies of the files staged in the failed chat's folder", async () => {
  const oldDraft = crypto.randomUUID();
  const drafts: string[] = [];
  const dispatch = async (request: ChatAttachmentRequest): Promise<ChatAttachmentResult> => {
    switch (request.kind) {
      case 'create': {
        const draftId = crypto.randomUUID();
        drafts.push(draftId);
        return { ok: true, kind: 'create', draftId, directory: `/drafts/${draftId}` };
      }
      case 'stage-path':
        return {
          ok: true,
          kind: 'stage',
          path: `/drafts/${request.draftId}/a1b2/receipt.pdf`,
          sizeBytes: 4,
          reused: false,
        };
      case 'associate':
        return { ok: true, kind: 'associate', directory: `/drafts/${request.draftId}` };
      default:
        return { ok: true, kind: request.kind === 'stage' ? 'discard' : request.kind };
    }
  };
  vi.stubGlobal('okDesktop', {
    platform: 'darwin',
    config: { cloudProject: null, projectPath: '', capabilities: { localFs: true } },
    chatAttachments: { dispatch },
  });
  const receipt: AttachmentPart = {
    kind: 'path',
    path: `/drafts/${oldDraft}/a1b2/receipt.pdf`,
    name: 'receipt.pdf',
    attachmentKind: 'file',
    sizeBytes: 4,
  };
  connectToCurrentHost();
  const info = await launchChat(
    { prompt: 'File this receipt', attachments: [receipt], attachmentDraftId: oldDraft },
    1,
    { attachmentDraftId: oldDraft },
  );
  expect(launchRequest(1).attachmentDraftId).toBe(oldDraft);
  renderThread(info.threadId);
  await deliver(info, exitStop);

  const bar = await screen.findByTestId('agent-thread-unsent-first-message');
  await userEvent.click(within(bar).getByRole('button', { name: 'Send in new chat' }));

  await nextFrame('create', 2);
  const newDraft = drafts.at(-1) ?? expect.unreachable('a draft was made for the new chat');
  expect(launchRequest(2)).toMatchObject({
    prompt: 'File this receipt',
    attachmentDraftId: newDraft,
    attachments: [{ ...receipt, path: `/drafts/${newDraft}/a1b2/receipt.pdf` }],
  });
});

test('on the desktop app, closing the chat while its files are copied stops the new chat and throws the copies away', async () => {
  const oldDraft = crypto.randomUUID();
  const newDraft = crypto.randomUUID();
  const requests: ChatAttachmentRequest[] = [];
  let finishCopy = (): void => {};
  const dispatch = (request: ChatAttachmentRequest): Promise<ChatAttachmentResult> => {
    requests.push(request);
    switch (request.kind) {
      case 'create':
        return Promise.resolve({
          ok: true,
          kind: 'create',
          draftId: newDraft,
          directory: `/drafts/${newDraft}`,
        });
      case 'stage-path':
        return new Promise((resolve) => {
          finishCopy = () =>
            resolve({
              ok: true,
              kind: 'stage',
              path: `/drafts/${request.draftId}/a1b2/receipt.pdf`,
              sizeBytes: 4,
              reused: false,
            });
        });
      case 'associate':
        return Promise.resolve({
          ok: true,
          kind: 'associate',
          directory: `/drafts/${request.draftId}`,
        });
      case 'stage':
        return Promise.resolve({ ok: false, reason: 'invalid-request' });
      default:
        return Promise.resolve({ ok: true, kind: request.kind });
    }
  };
  vi.stubGlobal('okDesktop', {
    platform: 'darwin',
    config: { cloudProject: null, projectPath: '', capabilities: { localFs: true } },
    chatAttachments: { dispatch },
  });
  const receipt: AttachmentPart = {
    kind: 'path',
    path: `/drafts/${oldDraft}/a1b2/receipt.pdf`,
    name: 'receipt.pdf',
    attachmentKind: 'file',
    sizeBytes: 4,
  };
  connectToCurrentHost();
  const info = await launchChat(
    { prompt: 'File this receipt', attachments: [receipt], attachmentDraftId: oldDraft },
    1,
    { attachmentDraftId: oldDraft },
  );
  renderThread(info.threadId);
  await deliver(info, exitStop);
  const bar = await screen.findByTestId('agent-thread-unsent-first-message');
  await userEvent.click(within(bar).getByRole('button', { name: 'Send in new chat' }));
  await waitFor(() => expect(requests.some((request) => request.kind === 'stage-path')).toBe(true));

  act(() => dropFirstMessage(info.threadId));
  await act(async () => finishCopy());

  await waitFor(() => expect(requests.at(-1)).toEqual({ kind: 'discard', draftId: newDraft }));
  expect(framesOf('create')).toHaveLength(1);
});

test('on the desktop app, a chat holds its first message once it is created, before its files are tied to it, and closing it drops the message for good', async () => {
  const draft = crypto.randomUUID();
  let finishAssociate = (): void => {};
  const dispatch = (request: ChatAttachmentRequest): Promise<ChatAttachmentResult> =>
    request.kind === 'associate'
      ? new Promise((resolve) => {
          finishAssociate = () =>
            resolve({ ok: true, kind: 'associate', directory: `/drafts/${request.draftId}` });
        })
      : Promise.resolve(
          request.kind === 'create'
            ? { ok: true, kind: 'create', draftId: draft, directory: `/drafts/${draft}` }
            : request.kind === 'retain' || request.kind === 'release'
              ? { ok: true, kind: request.kind }
              : { ok: false, reason: 'invalid-request' },
        );
  vi.stubGlobal('okDesktop', {
    platform: 'darwin',
    config: { cloudProject: null, projectPath: '', capabilities: { localFs: true } },
    chatAttachments: { dispatch },
  });
  connectToCurrentHost();
  const started = launchAgentThread({
    agent: { source: 'custom', id: 'echo' },
    prompt: 'Summarize the notes',
  });
  const reqId = await nextFrame('create', 1);
  const info = echoThread({ status: 'spawning', attachmentDraftId: draft });
  await receive({ op: 'created', reqId, info });
  expect(isFirstMessageHeld(info.threadId)).toBe(true);

  act(() => dropFirstMessage(info.threadId));
  await act(async () => finishAssociate());

  expect(await started).toBe('started');
  expect(isFirstMessageHeld(info.threadId)).toBe(false);
});

test('a discarded first message stays gone once the agent is ready', async () => {
  const info = await openChatFromNote();
  await deliver(info, errorStop);

  const bar = await screen.findByTestId('agent-thread-unsent-first-message');
  await userEvent.click(within(bar).getByRole('button', { name: 'Discard' }));

  await waitFor(() => expect(unsentBar()).toBeNull());
  await deliver(info, spawning, ready);
  await waitFor(() => expect(composer()).toBeDefined());
  expect(unsentBar()).toBeNull();
  expect(framesOf('prompt')).toHaveLength(0);
});

test('discarding in a chat whose agent exited moves focus to starting a new chat', async () => {
  const info = await openChatFromNote();
  await deliver(info, exitStop);

  const bar = await screen.findByTestId('agent-thread-unsent-first-message');
  await userEvent.click(within(bar).getByRole('button', { name: 'Discard' }));

  await waitFor(() => expect(unsentBar()).toBeNull());
  await waitFor(() =>
    expect(document.activeElement?.getAttribute('data-auth-offer-kind')).toBe('new-chat'),
  );
});

test('a first message the agent turns down stays in the chat with a readable reason, to send again', async () => {
  const info = await openChatFromNote();
  await deliver(info, signInStop, spawning, ready);

  const bar = await screen.findByTestId('agent-thread-unsent-first-message');
  await userEvent.click(await within(bar).findByRole('button', { name: 'Send it' }));
  const refused = await nextFrame('prompt', 1);
  await receive({ op: 'error', code: 'not-ready', message: 'Echo is busy', reqId: refused });

  await waitFor(() =>
    expect(bar.textContent).toContain(
      "Your message couldn't be sent. Try again, or start a new chat.",
    ),
  );
  expect(bar.textContent).not.toContain('Echo is busy');
  const again = within(bar).getByRole('button', { name: 'Send it' });
  await waitFor(() => expect(again.hasAttribute('disabled')).toBe(false));
  await userEvent.click(again);
  await nextFrame('prompt', 2);
});

test('a chat started without a message, or with only the prompt the app wrote, has nothing to send after a failed start', async () => {
  connectToCurrentHost();
  const empty = await launchChat({});
  const generated = await launchChat(
    {
      prompt: `${OK_THREAD_SURFACE_PREAMBLE} Read \`notes.md\` via the OpenKnowledge MCP server, then stop.`,
    },
    2,
  );
  renderThread(empty.threadId);

  await deliver(empty, signInStop, spawning, ready);
  await deliver(generated, signInStop);

  await waitFor(() => expect(composer()).toBeDefined());
  expect(unsentBar()).toBeNull();
  expect(isFirstMessageHeld(generated.threadId)).toBe(false);
});

test('a chat restored after a restart that cut off its start offers its first message for a new chat once its history has arrived', async () => {
  const info = echoThread({ status: 'exited', archived: true, lastSeq: 1 });
  holdFirstMessage(info.threadId, { content: 'Summarize the notes' });

  mountThread(info, [spawning]);
  await waitFor(() => expect(composer()).toBeDefined());
  expect(unsentBar()).toBeNull();
  await receive({
    op: 'events',
    threadId: info.threadId,
    fromSeq: 1,
    events: [{ kind: 'agent_stderr', line: 'starting', ts: 4 }],
  });

  const bar = await screen.findByTestId('agent-thread-unsent-first-message');
  expect(within(bar).getByRole('button', { name: 'Send in new chat' })).toBeTruthy();
});

test('a chat the app closes on its own keeps the first message for when the person comes back to it', async () => {
  const info = await openChatFromNote();
  await deliver(info, signInStop);
  await screen.findByTestId('agent-thread-unsent-first-message');

  act(() => getAgentThreadClient().closeThread(info.threadId));

  expect(isFirstMessageHeld(info.threadId)).toBe(true);
});

test('an Ask AI request with only a chosen file is kept, shown by the file and not by the prompt the app wrote', async () => {
  connectToCurrentHost();
  const prompt = `${OK_THREAD_SURFACE_PREAMBLE} Look at the attached file.`;
  const info = await launchChat({ prompt, attachments: [notePassage] });
  renderThread(info.threadId);

  await deliver(info, signInStop);

  const bar = await screen.findByTestId('agent-thread-unsent-first-message');
  expect(bar.textContent).toContain('q3.md');
  expect(bar.textContent).not.toContain(OK_THREAD_SURFACE_PREAMBLE);
});

test('each attached file is listed on its own line, with characters that hide or reorder its name shown', async () => {
  connectToCurrentHost();
  const spoofed: AttachmentPart = {
    kind: 'project-file',
    path: 'invoice\u202Efdp.exe',
    name: 'invoice\u202Efdp.exe',
  };
  const tabbed: AttachmentPart = { kind: 'project-file', path: 'a\tb.md', name: 'a\tb.md' };
  const info = await launchChat({
    prompt: 'Check these',
    attachments: [notePassage, spoofed, tabbed],
  });
  renderThread(info.threadId);

  await deliver(info, signInStop);

  const bar = await screen.findByTestId('agent-thread-unsent-first-message');
  expect(
    within(bar)
      .getAllByRole('listitem')
      .map((item) => item.textContent),
  ).toEqual(['q3.md', 'invoice\\u202efdp.exe', 'a\\u0009b.md']);
});

test('the same wording sent later from the input with another file does not stand in for the first message', async () => {
  connectToCurrentHost();
  const first: AttachmentPart = { kind: 'project-file', path: 'a.md', name: 'a.md' };
  const other: AttachmentPart = { kind: 'project-file', path: 'b.md', name: 'b.md' };
  const info = await launchChat({ prompt: 'Review this', attachments: [first] });
  renderThread(info.threadId);

  await deliver(info, signInStop, spawning, ready, {
    kind: 'user_message',
    content: 'Review this',
    attachments: [other],
    ts: 5,
  });

  const bar = await screen.findByTestId('agent-thread-unsent-first-message');
  expect(bar.textContent).toContain('a.md');
});

const WAITING_HEADLINE = "Your message wasn't sent. You can send it once Echo is ready.";
const UNCONFIRMED =
  'Your message may already have been sent. Check the chat before you send it again.';

function readable(element: HTMLElement): boolean {
  const box = element.getBoundingClientRect();
  const hit = document.elementFromPoint(box.left + 2, box.top + Math.min(box.height, 12) / 2);
  return hit !== null && element.contains(hit);
}

test('a long list of files scrolls in its own box keyboard users can reach, beside the wording and with room to sign in', async () => {
  connectToCurrentHost();
  const files = Array.from(
    { length: 40 },
    (_, index): AttachmentPart => ({
      kind: 'project-file',
      path: `notes/file-${index + 1}.md`,
      name: `file-${index + 1}.md`,
    }),
  );
  const info = await launchChat({ prompt: 'Compare these notes', attachments: files });
  renderThread(info.threadId);

  await deliver(info, signInStop);

  const wording = await screen.findByRole('region', { name: WAITING_HEADLINE });
  const list = screen.getByRole('list', { name: 'Attached files' });
  expect(getComputedStyle(list).listStyleType).not.toBe('none');
  expect(within(list).getAllByRole('listitem')).toHaveLength(40);
  expect(list.clientHeight).toBeLessThanOrEqual(48);
  expect(list.scrollHeight).toBeGreaterThan(list.clientHeight);
  expect(readable(within(wording).getByText('Compare these notes'))).toBe(true);

  const transcript = screen.getByTestId('agent-thread-transcript').getBoundingClientRect();
  const signIn = screen.getByTestId('agent-thread-auth-method').getBoundingClientRect();
  expect(signIn.top).toBeGreaterThanOrEqual(transcript.top);
  expect(signIn.bottom).toBeLessThanOrEqual(transcript.bottom);

  within(unsentBar() ?? document.body)
    .getByRole('button', { name: 'Discard' })
    .focus();
  await userEvent.keyboard('{Tab}');
  expect(document.activeElement).toBe(wording);
  await userEvent.keyboard('{Tab}');
  expect(document.activeElement).toBe(list);
  expect(list.getAttribute('tabindex')).toBe('0');
  await userEvent.keyboard('{End}');
  await waitFor(() =>
    expect(list.scrollTop + list.clientHeight).toBeGreaterThanOrEqual(list.scrollHeight - 1),
  );
});

test('a send that cannot reach the agent host says this try did not leave and to reconnect, without warning that it may have arrived', async () => {
  const info = await openChatFromNote();
  await deliver(info, signInStop, spawning, ready);
  const bar = await screen.findByTestId('agent-thread-unsent-first-message');
  const send = await within(bar).findByRole('button', { name: 'Send it' });
  await dropThreadSocket();
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });

  await act(async () => send.click());
  await act(async () => vi.advanceTimersByTimeAsync(8_000));

  expect(bar.textContent).toContain(
    "This try didn't leave this window. Reconnect and send it again.",
  );
  expect(bar.textContent).not.toContain('may already have been sent');
  expect(bar.textContent).not.toContain('Your draft was kept');
  expect(framesOf('prompt')).toHaveLength(0);
  expect(within(bar).getByRole('button', { name: 'Send it' })).toBeDefined();
});

test('the wording and the file list each get a visible focus mark in forced colors', async () => {
  await emulateForcedColors('light');
  const info = await openChatFromNote();
  await deliver(info, signInStop);
  const wording = await screen.findByRole('region', { name: WAITING_HEADLINE });
  const list = screen.getByRole('list', { name: 'Attached files' });
  const outline = (element: HTMLElement) => {
    const style = getComputedStyle(element);
    return `${style.outlineStyle} ${style.outlineWidth} ${style.outlineColor}`;
  };
  const unfocused = [outline(wording), outline(list)];

  within(unsentBar() ?? document.body)
    .getByRole('button', { name: 'Discard' })
    .focus();
  for (const [index, box] of [wording, list].entries()) {
    await userEvent.keyboard('{Tab}');
    expect(document.activeElement).toBe(box);
    const focused = getComputedStyle(box);
    expect(focused.outlineStyle).not.toBe('none');
    expect(Number.parseFloat(focused.outlineWidth)).toBeGreaterThan(0);
    expect(outline(box)).not.toBe(unfocused[index]);
  }
});

test('a long message and the files it carries both show without scrolling', async () => {
  connectToCurrentHost();
  const prompt = Array.from({ length: 30 }, (_, index) => `Line ${index + 1} of the request`).join(
    '\n',
  );
  const info = await launchChat({ prompt, attachments: [notePassage] });
  renderThread(info.threadId);

  await deliver(info, signInStop);

  const wording = await screen.findByRole('region', { name: WAITING_HEADLINE });
  const list = screen.getByRole('list', { name: 'Attached files' });
  const file = within(list).getByRole('listitem');
  expect(file.textContent).toBe('q3.md');
  expect(readable(file)).toBe(true);
  expect(readable(within(wording).getByText(/Line 1 of the request/))).toBe(true);
  expect(wording.scrollHeight).toBeGreaterThan(wording.clientHeight);
});

test('a message typed in the input whose answer is lost says it may already have been sent, keeps it, and keeps saying so when the same message is tried again and does not leave', async () => {
  connectToCurrentHost();
  const info = await launchChat({});
  renderThread(info.threadId);
  await deliver(info, ready);
  const typed = 'Rename the draft section';
  await userEvent.type(composer(), typed);
  await userEvent.click(screen.getByTestId('agent-thread-send'));
  await nextFrame('prompt', 1);

  await dropThreadSocket();

  const notice = screen.getByTestId('agent-thread-drop-notice');
  await waitFor(() => expect(notice.textContent).toBe(UNCONFIRMED));
  expect(composer().textContent).toContain(typed);

  const sending = screen.getByTestId('composer-submission-status');
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  await act(async () => screen.getByTestId('agent-thread-send').click());
  expect(sending.textContent).toBe('Sending');
  await act(async () => vi.advanceTimersByTimeAsync(8_000));

  expect(sending.textContent).toBe('');
  expect(notice.textContent).toBe(UNCONFIRMED);
  expect(composer().textContent).toContain(typed);
  expect(framesOf('prompt')).toHaveLength(1);
});

function openPage(docName: string): void {
  setPageListCache({
    pages: new Set([docName]),
    folderPaths: new Set(),
    pagesBySlug: new Map(),
    pageExtensions: new Map([[docName, '.md']]),
  });
  onTestFinished(() => __resetPageListCacheForTests());
  editor.activeTarget = { kind: 'doc', target: docName, docName };
}

test.for([
  { via: 'Send', control: 'agent-thread-send', op: 'prompt', turnRunning: false },
  { via: 'Steer now', control: 'agent-thread-steer', op: 'steer', turnRunning: true },
])(
  'a message typed in the input that names the open page, whose answer is lost, keeps that warning when the same message is tried again with $via and does not leave',
  async ({ control, op, turnRunning }) => {
    openPage('notes/plan');
    connectToCurrentHost();
    const info = await launchChat({});
    renderThread(info.threadId);
    await deliver(info, ready);
    if (turnRunning) await deliver(info, { kind: 'turn_started', ts: 5 });
    await act(async () =>
      stageThreadDraftContent(info.threadId, {
        doc: {
          type: 'doc',
          content: [
            {
              type: 'paragraph',
              content: [
                { type: 'text', text: 'Review ' },
                { type: 'composerMention', attrs: { path: 'notes/plan.md', label: 'plan' } },
              ],
            },
          ],
        },
        attachments: [],
      }),
    );
    expect(screen.getByTestId('agent-thread-open-file').textContent).toContain('plan');
    await userEvent.click(screen.getByTestId(control));
    await nextFrame(op, 1);
    expect(framesOf(op)[0]?.attachments).toEqual([
      { kind: 'project-file', path: 'notes/plan.md', name: 'plan', open: true },
    ]);

    await dropThreadSocket();

    const notice = screen.getByTestId('agent-thread-drop-notice');
    await waitFor(() => expect(notice.textContent).toBe(UNCONFIRMED));
    expect(screen.queryByTestId('agent-thread-open-file')).toBeNull();
    const sending = screen.getByTestId('composer-submission-status');
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    await act(async () => screen.getByTestId(control).click());
    expect(sending.textContent).toBe('Sending');
    await act(async () => vi.advanceTimersByTimeAsync(8_000));

    expect(sending.textContent).toBe('');
    expect(notice.textContent).toBe(UNCONFIRMED);
    expect(composer().textContent).toContain('Review');
    expect(framesOf(op)).toHaveLength(1);
  },
);

test('a send whose answer is lost and never arrived is offered again once the chat has caught up, and a later try that never leaves says so', async () => {
  const info = await openChatFromNote();
  await deliver(info, signInStop, spawning, ready);
  const bar = await screen.findByTestId('agent-thread-unsent-first-message');
  await userEvent.click(await within(bar).findByRole('button', { name: 'Send it' }));
  await nextFrame('prompt', 1);
  await dropThreadSocket();
  await waitFor(() => expect(bar.textContent).toContain('may already have been sent'));

  await openThreadSocket();
  await receive({
    op: 'threads',
    threads: [{ ...info, status: 'ready', lastSeq: (nextSeq.get(info.threadId) ?? 0) - 1 }],
    attachmentCapabilities: CURRENT_HOST,
  });
  const again = await within(bar).findByRole('button', { name: 'Send it' });
  await dropThreadSocket();
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  await act(async () => again.click());
  await act(async () => vi.advanceTimersByTimeAsync(8_000));

  expect(bar.textContent).toContain(
    "This try didn't leave this window. Reconnect, then check the chat before you send it again.",
  );
  expect(bar.textContent).not.toContain('Message not sent.');
  expect(framesOf('prompt')).toHaveLength(1);
});

test('a new chat whose start is not answered says it may already have started and to check Chat history, offers it again once the chat list is back, and a later try that never leaves says so', async () => {
  const info = await openChatFromNote();
  await deliver(info, exitStop);
  const bar = await screen.findByTestId('agent-thread-unsent-first-message');
  await userEvent.click(within(bar).getByRole('button', { name: 'Send in new chat' }));
  await nextFrame('create', 2);

  await dropThreadSocket();

  await waitFor(() =>
    expect(bar.textContent).toContain(
      'A new chat may already have started with your message. Check Chat history before you send it again.',
    ),
  );
  expect(bar.textContent).not.toContain('Check the chat before you send it again.');
  expect(bar.textContent).not.toContain("This chat's history wasn't fully saved");
  expect(within(bar).queryByRole('button', { name: 'Send in new chat' })).toBeNull();
  await openThreadSocket();
  await receive({
    op: 'threads',
    threads: [{ ...info, status: 'exited' }],
    attachmentCapabilities: CURRENT_HOST,
  });
  const again = await within(bar).findByRole('button', { name: 'Send in new chat' });
  await dropThreadSocket();
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });

  await act(async () => again.click());
  await act(async () => vi.advanceTimersByTimeAsync(8_000));

  expect(bar.textContent).toContain(
    "This try didn't leave this window. Reconnect, then check Chat history before you send it again.",
  );
  expect(bar.textContent).not.toContain('check the chat before you send it again');
  expect(framesOf('create')).toHaveLength(2);
});

test('a message typed in the input that cannot reach the agent host says it was not sent, and keeps it', async () => {
  connectToCurrentHost();
  const info = await launchChat({});
  renderThread(info.threadId);
  await deliver(info, ready);
  const typed = 'Rename the draft section';
  await userEvent.type(composer(), typed);
  await dropThreadSocket();
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });

  await act(async () => screen.getByTestId('agent-thread-send').click());
  await act(async () => vi.advanceTimersByTimeAsync(8_000));

  const alert = within(screen.getByTestId('agent-thread-drop-notice')).getByRole('alert');
  expect(alert.textContent).toBe('Message not sent. Your draft was kept. Reconnect and try again.');
  expect(composer().textContent).toContain(typed);
  expect(framesOf('prompt')).toHaveLength(0);
});

function desktopStub() {
  const newDraft = crypto.randomUUID();
  const requests: ChatAttachmentRequest[] = [];
  const holds = new Map<ChatAttachmentRequest['kind'], Promise<void>>();
  const dispatch = async (request: ChatAttachmentRequest): Promise<ChatAttachmentResult> => {
    requests.push(request);
    await holds.get(request.kind);
    switch (request.kind) {
      case 'create':
        return { ok: true, kind: 'create', draftId: newDraft, directory: `/drafts/${newDraft}` };
      case 'stage-path':
        return {
          ok: true,
          kind: 'stage',
          path: `/drafts/${request.draftId}/a1b2/receipt.pdf`,
          sizeBytes: 4,
          reused: false,
        };
      case 'associate':
        return { ok: true, kind: 'associate', directory: `/drafts/${request.draftId}` };
      case 'stage':
        return { ok: false, reason: 'invalid-request' };
      default:
        return { ok: true, kind: request.kind };
    }
  };
  vi.stubGlobal('okDesktop', {
    platform: 'darwin',
    config: { cloudProject: null, projectPath: '', capabilities: { localFs: true } },
    chatAttachments: { dispatch },
  });
  return { newDraft, requests, holds };
}

async function exitedDesktopChat(): Promise<ThreadInfo> {
  const oldDraft = crypto.randomUUID();
  const receipt: AttachmentPart = {
    kind: 'path',
    path: `/drafts/${oldDraft}/a1b2/receipt.pdf`,
    name: 'receipt.pdf',
    attachmentKind: 'file',
    sizeBytes: 4,
  };
  connectToCurrentHost();
  const info = await launchChat(
    { prompt: 'File this receipt', attachments: [receipt], attachmentDraftId: oldDraft },
    1,
    { attachmentDraftId: oldDraft },
  );
  renderThread(info.threadId);
  await deliver(info, exitStop);
  return info;
}

test('on the desktop app, closing the chat while the new chat is being set up stops it before it is sent', async () => {
  const { newDraft, requests, holds } = desktopStub();
  const info = await exitedDesktopChat();
  const bar = await screen.findByTestId('agent-thread-unsent-first-message');
  const retain = Promise.withResolvers<void>();
  holds.set('retain', retain.promise);
  await userEvent.click(within(bar).getByRole('button', { name: 'Send in new chat' }));
  await waitFor(() =>
    expect(requests).toContainEqual(expect.objectContaining({ kind: 'retain', draftId: newDraft })),
  );

  act(() => dropFirstMessage(info.threadId));
  await act(async () => retain.resolve());

  await waitFor(() => expect(requests.at(-1)).toEqual({ kind: 'discard', draftId: newDraft }));
  expect(requests).toContainEqual(expect.objectContaining({ kind: 'release', draftId: newDraft }));
  expect(framesOf('create')).toHaveLength(1);
});

test('on the desktop app, a new chat the agent host turns down gives back its copies', async () => {
  const { newDraft, requests } = desktopStub();
  await exitedDesktopChat();
  const bar = await screen.findByTestId('agent-thread-unsent-first-message');
  await userEvent.click(within(bar).getByRole('button', { name: 'Send in new chat' }));
  const reqId = await nextFrame('create', 2);

  await receive({ op: 'error', code: 'capacity', reqId, message: 'too many chats' });

  await waitFor(() => expect(requests.at(-1)).toEqual({ kind: 'discard', draftId: newDraft }));
  const retained = requests.find(
    (request) => request.kind === 'retain' && request.draftId === newDraft,
  );
  expect(requests).toContainEqual({
    kind: 'release',
    draftId: newDraft,
    deliveryId: retained?.kind === 'retain' ? retained.deliveryId : 'missing',
  });
});

test('focus stays where the person moved it when the message arrives after its send button went away', async () => {
  const outside = document.createElement('textarea');
  document.body.append(outside);
  onTestFinished(() => outside.remove());
  const info = await openChatFromNote();
  await deliver(info, signInStop, spawning, ready);
  const bar = await screen.findByTestId('agent-thread-unsent-first-message');
  await userEvent.click(await within(bar).findByRole('button', { name: 'Send it' }));
  const reqId = await nextFrame('prompt', 1);
  await deliver(info, spawning);
  await waitFor(() => expect(within(bar).queryByRole('button', { name: 'Send it' })).toBeNull());

  await userEvent.click(outside);
  await deliver(info, ready, {
    kind: 'user_message',
    content: notePrompt,
    shownAs: noteWording,
    attachments: [notePassage],
    ts: 5,
  });
  await receive({ op: 'message_accepted', reqId });

  await waitFor(() => expect(unsentBar()).toBeNull());
  expect(document.activeElement).toBe(outside);
});

test('a new chat the agent host turns down shows why in the bar without a toast, in the language the person picks', async () => {
  const shown = vi.spyOn(toast, 'show');
  onTestFinished(async () => {
    shown.mockRestore();
    await dynamicActivate('en');
  });
  const info = await openChatFromNote();
  await deliver(info, exitStop);
  const bar = await screen.findByTestId('agent-thread-unsent-first-message');
  await userEvent.click(within(bar).getByRole('button', { name: 'Send in new chat' }));
  const reqId = await nextFrame('create', 2);

  await receive({
    op: 'error',
    code: 'install-failed',
    installReason: 'download-failed',
    reqId,
    message: 'registry offline',
  });

  await waitFor(() =>
    expect(bar.textContent).toContain(
      "Echo couldn't be downloaded. Check your internet connection and try again. registry offline",
    ),
  );
  expect(shown).not.toHaveBeenCalled();
  await act(async () => dynamicActivate('fr'));
  await waitFor(() =>
    expect(bar.textContent).toContain(
      'Impossible de télécharger Echo. Vérifiez votre connexion Internet et réessayez. registry offline',
    ),
  );
});

test('a chat restored without its full history says the first message may already have been sent', async () => {
  const info = echoThread({
    status: 'exited',
    archived: true,
    lastSeq: 0,
    savedLog: { state: 'incomplete', reason: 'disk-full', since: 1 },
  });
  holdFirstMessage(info.threadId, { content: 'Summarize the notes' });

  mountThread(info, [spawning]);

  const bar = await screen.findByTestId('agent-thread-unsent-first-message');
  expect(bar.textContent).toContain(
    "This chat's history wasn't fully saved, so your message may already have been sent.",
  );
  const again = within(bar).getByRole('button', { name: 'Send in new chat' });
  await dropThreadSocket();
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });

  await act(async () => again.click());
  await act(async () => vi.advanceTimersByTimeAsync(8_000));

  expect(bar.textContent).toContain(
    "This try didn't leave this window. Reconnect, then check the chat before you send it again.",
  );
  expect(bar.textContent).not.toContain('Reconnect and send it again.');
  expect(framesOf('create')).toHaveLength(0);

  vi.useRealTimers();
  await openThreadSocket();
  await receive({ op: 'threads', threads: [info], attachmentCapabilities: CURRENT_HOST });
  const settleRosterRefresh = watchRosterRefresh();
  await userEvent.click(within(bar).getByRole('button', { name: 'Send in new chat' }));
  await nextFrame('create', 1);
  await dropThreadSocket();
  await settleRosterRefresh([info]);

  await waitFor(() =>
    expect(bar.textContent).toContain(
      'A new chat may already have started with your message. Check Chat history before you send it again.',
    ),
  );
  expect(bar.textContent).toContain(
    "This chat's history wasn't fully saved, so your message may already have been sent.",
  );
  expect(screen.getByTestId('agent-thread-unsent-first-message-status').textContent).toBe(
    "A new chat may already have started with your message. Check Chat history before you send it again. This chat's history wasn't fully saved, so your message may already have been sent.",
  );
});

test('in the shortest split pane, a held message with several files leaves room to scroll to the sign-in prompt', async () => {
  connectToCurrentHost();
  const files = Array.from(
    { length: 3 },
    (_, index): AttachmentPart => ({
      kind: 'project-file',
      path: `notes/file-${index + 1}.md`,
      name: `file-${index + 1}.md`,
    }),
  );
  const info = await launchChat({
    prompt: 'Compare these notes\nand list what changed\nthen draft a summary',
    attachments: files,
  });
  renderThread(info.threadId, true, undefined, { height: 240, width: 280 });

  await deliver(info, signInStop);

  await screen.findByTestId('agent-thread-unsent-first-message');
  const transcript = screen.getByTestId('agent-thread-transcript');
  expect(transcript.clientHeight).toBeGreaterThanOrEqual(80);
  expect(['auto', 'scroll']).toContain(getComputedStyle(transcript).overflowY);
  expect(transcript.scrollHeight).toBeGreaterThan(transcript.clientHeight);
  const signIn = screen.getByTestId('agent-thread-auth-method');
  const before = transcript.scrollTop;
  transcript.scrollTop +=
    signIn.getBoundingClientRect().top - transcript.getBoundingClientRect().top;
  expect(transcript.scrollTop).toBeGreaterThan(before);
  await waitFor(() => expect(readable(signIn)).toBe(true));
});

test('focus on Send it moves to the wording, not to Discard, when a lost answer takes the button away, so pressing Enter again keeps the message', async () => {
  const info = await openChatFromNote();
  const settleRosterRefresh = watchRosterRefresh();
  await deliver(info, signInStop, spawning, ready);
  const bar = await screen.findByTestId('agent-thread-unsent-first-message');
  const send = await within(bar).findByRole('button', { name: 'Send it' });
  await userEvent.click(send);
  await nextFrame('prompt', 1);
  expect(document.activeElement).toBe(send);

  await dropThreadSocket();
  await settleRosterRefresh([
    { ...info, status: 'ready', lastSeq: nextSeq.get(info.threadId) ?? 0 },
  ]);

  await waitFor(() => expect(within(bar).queryByRole('button', { name: 'Send it' })).toBeNull());
  await waitFor(() =>
    expect(document.activeElement).toBe(
      within(bar).getByRole('region', {
        name: 'Your message may already have been sent. Check the chat before you send it again.',
      }),
    ),
  );
  await userEvent.keyboard('{Enter}');
  expect(unsentBar()).not.toBeNull();
  expect(isFirstMessageHeld(info.threadId)).toBe(true);
});

test('focus on Send it moves to the file list when the message has no wording of its own and the button goes away', async () => {
  connectToCurrentHost();
  const prompt = `${OK_THREAD_SURFACE_PREAMBLE} Look at the attached file.`;
  const info = await launchChat({ prompt, attachments: [notePassage] });
  renderThread(info.threadId);
  await deliver(info, signInStop, spawning, ready);
  const bar = await screen.findByTestId('agent-thread-unsent-first-message');
  const send = await within(bar).findByRole('button', { name: 'Send it' });
  send.focus();
  expect(document.activeElement).toBe(send);
  expect(within(bar).queryByRole('region')).toBeNull();

  await deliver(info, spawning);

  await waitFor(() => expect(within(bar).queryByRole('button', { name: 'Send it' })).toBeNull());
  await waitFor(() =>
    expect(document.activeElement).toBe(within(bar).getByRole('list', { name: 'Attached files' })),
  );
});

test('focus the person moved to the input stays there when a lost answer takes Send it away', async () => {
  const info = await openChatFromNote();
  const settleRosterRefresh = watchRosterRefresh();
  await deliver(info, signInStop, spawning, ready);
  const bar = await screen.findByTestId('agent-thread-unsent-first-message');
  await userEvent.click(await within(bar).findByRole('button', { name: 'Send it' }));
  await nextFrame('prompt', 1);
  await userEvent.click(composer());
  expect(document.activeElement).toBe(composer());

  await dropThreadSocket();
  await settleRosterRefresh([
    { ...info, status: 'ready', lastSeq: nextSeq.get(info.threadId) ?? 0 },
  ]);

  await waitFor(() => expect(within(bar).queryByRole('button', { name: 'Send it' })).toBeNull());
  expect(document.activeElement).toBe(composer());
});

function limitFramesTo(info: ThreadInfo, status: ThreadInfo['status'], maxFrameBytes: number) {
  return receive({
    op: 'threads',
    threads: [{ ...info, status, lastSeq: (nextSeq.get(info.threadId) ?? 0) - 1 }],
    attachmentCapabilities: { ...CURRENT_HOST, maxFrameBytes },
  });
}

test('a held message too large to send in this chat says so and is offered for a new chat, where it fits', async () => {
  connectToCurrentHost();
  const info = await launchChat(
    { prompt: notePrompt, titleHint: noteWording, attachments: [notePassage] },
    1,
    {
      threadId: `thread-${Array.from({ length: 5 }, () => crypto.randomUUID()).join('-')}`,
    },
  );
  renderThread(info.threadId);
  await deliver(info, signInStop, spawning, ready);
  const createBytes = new TextEncoder().encode(
    JSON.stringify({
      ...launchRequest(1),
      clickLead: { msToCreateCall: 100_000, msToCreateFrame: 100_000 },
    }),
  ).byteLength;
  await limitFramesTo(info, 'ready', createBytes + 4096 + 4);
  const bar = await screen.findByTestId('agent-thread-unsent-first-message');

  await userEvent.click(await within(bar).findByRole('button', { name: 'Send it' }));

  await waitFor(() =>
    expect(bar.textContent).toContain(
      'This message is too large to send in this chat. Send it in a new chat, or discard it.',
    ),
  );
  expect(framesOf('prompt')).toHaveLength(0);
  await userEvent.click(within(bar).getByRole('button', { name: 'Send in new chat' }));
  const reqId = await nextFrame('create', 2);
  expect(within(bar).getByRole('button', { name: 'Send in new chat' })).toBeDefined();
  expect(within(bar).queryByRole('button', { name: 'Send it' })).toBeNull();
  await receive({ op: 'created', reqId, info: echoThread({ status: 'spawning' }) });

  await waitFor(() => expect(unsentBar()).toBeNull());
  expect(framesOf('prompt')).toHaveLength(0);
});

test('a new chat too large for the agent host offers no send that would be refused again, says to copy what to keep before discarding it and to start a new chat with a shorter message in the language the person picks, and moves focus to the wording', async () => {
  onTestFinished(async () => {
    await dynamicActivate('en');
  });
  const info = await openChatFromNote();
  await deliver(info, exitStop);
  await limitFramesTo(info, 'exited', 4097);
  const bar = await screen.findByTestId('agent-thread-unsent-first-message');
  const send = within(bar).getByRole('button', { name: 'Send in new chat' });
  send.focus();
  expect(document.activeElement).toBe(send);

  await userEvent.keyboard('{Enter}');

  await waitFor(() =>
    expect(bar.textContent).toContain(
      'This message is too large to send, even in a new chat. Copy what you want to keep from it, discard it, then start a new chat with a shorter message or fewer attachments.',
    ),
  );
  expect(bar.textContent).not.toContain('Your draft was kept');
  expect(within(bar).queryByRole('button', { name: 'Send in new chat' })).toBeNull();
  expect(within(bar).queryByRole('button', { name: 'Send it' })).toBeNull();
  expect(within(bar).getByRole('button', { name: 'Discard' })).toBeDefined();
  await waitFor(() =>
    expect(document.activeElement).toBe(
      within(bar).getByRole('region', { name: "Your message wasn't sent." }),
    ),
  );
  expect(framesOf('create')).toHaveLength(1);
  await act(async () => dynamicActivate('fr'));
  await waitFor(() =>
    expect(bar.textContent).toContain(
      'Ce message est trop volumineux pour être envoyé, même dans un nouveau chat. Copiez ce que vous voulez en garder, supprimez-le, puis démarrez un nouveau chat avec un message plus court ou moins de pièces jointes.',
    ),
  );
});

test('a new chat cut off when the agent host closes the connection over a too-large message, without saying which, is offered for a new chat again', async () => {
  const info = await openChatFromNote();
  await deliver(info, exitStop);
  const bar = await screen.findByTestId('agent-thread-unsent-first-message');
  const send = within(bar).getByRole('button', { name: 'Send in new chat' });
  await userEvent.click(send);
  await nextFrame('create', 2);
  expect(send.getAttribute('aria-busy')).toBe('true');

  await dropThreadSocket(1009);

  await waitFor(() =>
    expect(
      within(bar).getByRole('button', { name: 'Send in new chat' }).getAttribute('aria-busy'),
    ).toBe('false'),
  );
  expect(bar.textContent).not.toContain('even in a new chat');
  expect(isFirstMessageHeld(info.threadId)).toBe(true);
});

test('an edited message whose answer is lost keeps that warning when the same edit is sent again and does not leave', async () => {
  connectToCurrentHost();
  const info = await launchChat({});
  renderThread(info.threadId);
  await deliver(
    info,
    ready,
    { kind: 'user_message', content: 'Rename the draft section', ts: 5 },
    { kind: 'turn_started', ts: 6 },
    { kind: 'turn_ended', stopReason: 'end_turn', ts: 7 },
  );
  await userEvent.click(await screen.findByRole('button', { name: 'Edit and send again' }));
  await userEvent.click(await screen.findByTestId('agent-thread-user-message-edit-send'));
  await nextFrame('prompt', 1);
  expect(framesOf('prompt')[0]?.content).toBe('Rename the draft section');
  await dropThreadSocket();
  const notice = screen.getByTestId('agent-thread-drop-notice');
  await waitFor(() => expect(notice.textContent).toBe(UNCONFIRMED));
  const sendEdit = screen.getByTestId('agent-thread-user-message-edit-send');
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });

  await act(async () => sendEdit.click());
  expect(sendEdit.textContent).toContain('Sending…');
  await act(async () => vi.advanceTimersByTimeAsync(8_000));

  expect(sendEdit.textContent).not.toContain('Sending…');
  expect(notice.textContent).toBe(UNCONFIRMED);
  expect(framesOf('prompt')).toHaveLength(1);
});

test('a held first message sent with Send it checks off Use with agents once the agent accepts it', async () => {
  connectToCurrentHost();
  const info = await launchChat({ prompt: 'Summarize the notes' });
  renderThread(info.threadId);
  await deliver(info, signInStop);
  const bar = await screen.findByTestId('agent-thread-unsent-first-message');
  await deliver(info, spawning, ready);
  await userEvent.click(await within(bar).findByRole('button', { name: 'Send it' }));
  const reqId = await nextFrame('prompt', 1);
  expect(recordOnboardingUsedAgents).not.toHaveBeenCalled();

  await receive({ op: 'message_accepted', reqId });

  await waitFor(() => expect(recordOnboardingUsedAgents).toHaveBeenCalledTimes(1));
});
