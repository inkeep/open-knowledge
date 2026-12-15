import type { ThreadClientFrame } from '@inkeep/openknowledge-core/acp/thread-protocol';
import { UNCLAIMED_AGENT_LIFETIME_MS } from '@inkeep/openknowledge-core/acp/thread-protocol';
import type { OkDesktopBridge } from '@inkeep/openknowledge-core/desktop-bridge';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { NewChatDraft } from './new-chat-draft';

vi.mock('./held-new-chat-settings', () => ({
  newChatSettingsFor: () => undefined,
  newChatSettingsToSend: () => undefined,
}));

const CODEX = { source: 'registry', id: 'codex-acp' } as const;

type IntentFrame = Extract<ThreadClientFrame, { op: 'intent' | 'intent_withdraw' }>;

let folderCreated: PromiseWithResolvers<void> | null = null;

function draftWithChannel() {
  const sent: IntentFrame[] = [];
  const open = Promise.withResolvers<boolean>();
  const socket = { open: true };
  const draft = new NewChatDraft({
    takesIntents: () => open.promise,
    isReady: () => true,
    send: (frame) => {
      if (!socket.open) return false;
      sent.push(frame);
      return true;
    },
  });
  return { draft, sent, open, socket };
}

function settled(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

beforeEach(() => {
  let folders = 0;
  window.okDesktop = {
    chatAttachments: {
      dispatch: async (request: { kind: string }) => {
        if (request.kind !== 'create') return { ok: true, kind: request.kind };
        await folderCreated?.promise;
        folders += 1;
        return { ok: true, kind: 'create', draftId: `draft-${folders}` };
      },
    },
  } as unknown as OkDesktopBridge;
});

afterEach(() => {
  vi.restoreAllMocks();
  folderCreated = null;
  delete window.okDesktop;
});

test('an intent from outside a composer is not sent once a composer stages the folder while it waits', async () => {
  const { draft, sent, open } = draftWithChannel();

  draft.startOutsideComposer(CODEX);
  await draft.composerFolder();
  open.resolve(true);
  await settled();

  expect(sent).toEqual([]);
});

test('an intent from outside a composer is not sent once a composer stages the folder it is still making', async () => {
  folderCreated = Promise.withResolvers<void>();
  const { draft, sent, open } = draftWithChannel();
  open.resolve(true);

  draft.startOutsideComposer(CODEX);
  await settled();
  const staged = draft.composerFolder();
  folderCreated.resolve();
  await staged;
  await settled();

  expect(sent).toEqual([]);
});

test('a composer that joins an outside intent for the same agent still sends it with its staged folder', async () => {
  const { draft, sent, open } = draftWithChannel();

  draft.startOutsideComposer(CODEX);
  const signalled = draft.signal(CODEX);
  const staged = await draft.composerFolder();
  open.resolve(true);
  await signalled;

  expect(sent).toEqual([expect.objectContaining({ op: 'intent', attachmentDraftId: staged })]);
});

test('a composer intent uses the folder that composer staged', async () => {
  const { draft, sent, open } = draftWithChannel();

  const signalled = draft.signal(CODEX);
  const staged = await draft.composerFolder();
  open.resolve(true);
  await signalled;

  expect(sent).toEqual([expect.objectContaining({ op: 'intent', attachmentDraftId: staged })]);
});

test('an outside start that finds the same agent already prepared takes nothing to release', async () => {
  const { draft, sent, open } = draftWithChannel();
  open.resolve(true);
  await draft.signal(CODEX);

  expect(draft.startOutsideComposer(CODEX)).toBeNull();
  expect(sent.map((frame) => frame.op)).toEqual(['intent']);
});

test('releasing an outside intent withdraws it only while it is still the intent', async () => {
  const { draft, sent, open } = draftWithChannel();
  open.resolve(true);

  const first = draft.startOutsideComposer(CODEX) ?? expect.unreachable();
  await settled();
  draft.releaseIntent(first);
  expect(sent.map((frame) => frame.op)).toEqual(['intent', 'intent_withdraw']);

  const second = draft.startOutsideComposer(CODEX) ?? expect.unreachable();
  await settled();
  await draft.signal({ source: 'registry', id: 'claude-acp' });
  await draft.signal(CODEX);
  draft.releaseIntent(second);
  expect(sent.map((frame) => frame.op)).toEqual([
    'intent',
    'intent_withdraw',
    'intent',
    'intent',
    'intent',
  ]);
});

test('a release after the intent was sent again on a new connection still withdraws it', async () => {
  const { draft, sent, open } = draftWithChannel();
  open.resolve(true);
  const ticket = draft.startOutsideComposer(CODEX) ?? expect.unreachable();
  await settled();

  draft.channelClosed();
  draft.channelReady();
  await settled();
  draft.releaseIntent(ticket);

  expect(sent.map((frame) => frame.op)).toEqual(['intent', 'intent', 'intent_withdraw']);
});

test('an outside intent stays unsent with a composer folder after its own create takes the intent', async () => {
  folderCreated = Promise.withResolvers<void>();
  const { draft, sent, open } = draftWithChannel();
  open.resolve(true);

  draft.startOutsideComposer(CODEX);
  await settled();
  const staged = draft.composerFolder();
  void draft.folderForCreate(CODEX, undefined);
  folderCreated.resolve();
  await staged;
  await settled();

  expect(sent).toEqual([]);
});

test('an outside start after the earlier intent outlived the early start sends a new intent', async () => {
  const { draft, sent, open } = draftWithChannel();
  open.resolve(true);
  const startedAt = Date.now();
  const now = vi.spyOn(Date, 'now').mockReturnValue(startedAt);
  draft.startOutsideComposer(CODEX);
  await settled();

  now.mockReturnValue(startedAt + UNCLAIMED_AGENT_LIFETIME_MS + 1);
  expect(draft.startOutsideComposer(CODEX)).not.toBeNull();
  await settled();

  expect(sent.map((frame) => frame.op)).toEqual(['intent', 'intent']);
});

test('an outside start finds a composer intent prepared while a reconnect sent it again within its lifetime', async () => {
  const { draft, sent, open } = draftWithChannel();
  open.resolve(true);
  const startedAt = Date.now();
  const now = vi.spyOn(Date, 'now').mockReturnValue(startedAt);
  await draft.signal(CODEX);

  now.mockReturnValue(startedAt + UNCLAIMED_AGENT_LIFETIME_MS - 1_000);
  draft.channelClosed();
  draft.channelReady();
  await settled();
  now.mockReturnValue(startedAt + UNCLAIMED_AGENT_LIFETIME_MS + 1_000);

  expect(draft.startOutsideComposer(CODEX)).toBeNull();
  expect(sent.map((frame) => frame.op)).toEqual(['intent', 'intent']);
});

test('an intent frame that never reached the socket does not count as a prepared agent', async () => {
  const { draft, sent, open, socket } = draftWithChannel();
  open.resolve(true);
  socket.open = false;
  await draft.signal(CODEX);
  socket.open = true;

  expect(draft.startOutsideComposer(CODEX)).not.toBeNull();
  await settled();
  expect(sent.map((frame) => frame.op)).toEqual(['intent']);
});
