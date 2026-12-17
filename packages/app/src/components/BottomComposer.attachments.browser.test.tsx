import {
  parseThreadClientFrame,
  type ThreadInfo,
} from '@inkeep/openknowledge-core/acp/thread-protocol';
import type {
  ChatAttachmentRequest,
  OkDesktopBridge,
} from '@inkeep/openknowledge-core/desktop-bridge';
import { act, cleanup, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { commands, userEvent } from 'vitest/browser';
import { setComposerDraftDoc } from '@/components/composer-draft-store';
import {
  type AgentThreadLaunchDetail,
  subscribeToAgentThreadLaunchRequests,
} from '@/components/handoff/thread-launch-events';
import { expectPageListDoublesToConform } from '@/components/page-list-contract.test-helper';
import { pageListDouble } from '@/components/page-list-double.test-helper';
import { attachmentChipEvidence } from '@/editor/composer-drop.test-helper';
import { registerAgent, reloadRegisteredAgentsFromStorage } from '@/lib/acp/registered-agents';
import { AgentThreadClient } from '@/lib/acp/thread-client';
import type { WireChatAttachmentRequest } from '../../tests/foundation/chat-attachment-store.test-helper';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';

vi.doMock('@/components/handoff/OpenInAgentMenuItem', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/components/handoff/OpenInAgentMenuItem')>();
  return {
    ...actual,
    TargetIcon: ({ id }: { id: string }) => <span data-testid={`target-icon-${id}`} />,
  };
});

let installStates: Record<string, { installed: boolean | null }> = {};
vi.doMock('@/components/handoff/useInstalledAgents', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/components/handoff/useInstalledAgents')>();
  return {
    ...actual,
    useInstalledAgents: () => ({ states: installStates, refresh: () => Promise.resolve() }),
  };
});

vi.doMock('@/lib/use-brain', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/use-brain')>();
  return { ...actual, useBrain: () => ({ contentDir: '/tmp/project', pathSeparator: '/' }) };
});

vi.doMock('@/hooks/use-selection-context', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/hooks/use-selection-context')>();
  return { ...actual, useSelectionContext: () => null, usePublishFrontmatterSelection: () => {} };
});

vi.doMock('@/components/PageListContext', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/components/PageListContext')>();
  return { ...actual, usePageList: () => pageListDouble() };
});

vi.doMock('@/lib/onboarding-signals', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/onboarding-signals')>();
  return { ...actual, recordOnboardingUsedAgents: () => {} };
});

vi.doMock('@/components/handoff/useHandoffDispatch', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/components/handoff/useHandoffDispatch')>();
  return {
    ...actual,
    useHandoffDispatch: () => ({
      dispatch: () => Promise.resolve({ ok: true }),
    }),
  };
});

const toastMessages: string[] = [];
vi.doMock(import('@/lib/toast'), async (load) => {
  const actual = await load();
  return {
    ...actual,
    toast: {
      ...actual.toast,
      show(notice) {
        if (typeof notice.title === 'string') toastMessages.push(notice.title);
        return actual.toast.show(notice);
      },
    },
  };
});
const { toast } = await import('@/lib/toast');

const ALL_INSTALLED: Record<string, { installed: boolean | null }> = {
  'claude-code': { installed: true },
  codex: { installed: true },
  cursor: { installed: true },
};

const INSTRUCTION = 'please describe the attached picture';

type DesktopDouble = {
  readonly [Member in keyof OkDesktopBridge]?: OkDesktopBridge[Member] extends (
    ...args: never[]
  ) => unknown
    ? OkDesktopBridge[Member]
    : Partial<OkDesktopBridge[Member]>;
};

function installDesktop(double: DesktopDouble): void {
  Object.defineProperty(window, 'okDesktop', { configurable: true, writable: true, value: double });
}

function toWire(request: ChatAttachmentRequest): WireChatAttachmentRequest {
  return request.kind === 'stage' ? { ...request, bytes: Array.from(request.bytes) } : request;
}

const storeChannel: NonNullable<OkDesktopBridge['chatAttachments']> = {
  dispatch: (request) =>
    commands.chatAttachmentStore({ kind: 'dispatch', request: toWire(request) }),
};

function dropFileOn(target: Element, file: File): void {
  const dataTransfer = new DataTransfer();
  dataTransfer.items.add(file);
  act(() => {
    for (const type of ['dragenter', 'dragover', 'drop']) {
      target.dispatchEvent(new DragEvent(type, { bubbles: true, cancelable: true, dataTransfer }));
    }
  });
}

class LaunchSocket {
  static OPEN = 1;
  static current: LaunchSocket;
  readyState = 1;
  sent: string[] = [];
  constructor() {
    LaunchSocket.current = this;
  }
  send(raw: string) {
    this.sent.push(raw);
  }
  close() {}
}

async function acceptLaunch(launch: AgentThreadLaunchDetail) {
  const agent = launch.agent;
  if (agent === null) throw new Error('The launch names no agent');
  vi.stubGlobal('WebSocket', LaunchSocket);
  const client = new AgentThreadClient();
  client.setUrl('ws://fixture/collab/thread');
  client.receiveServerFrame(
    JSON.stringify({
      op: 'threads',
      threads: [],
      attachmentCapabilities: { pathOnly: true, maxFrameBytes: 1024 * 1024 },
    }),
  );
  const pending = client
    .createThread({
      agent,
      attachments: launch.attachments ?? undefined,
      attachmentDraftId: launch.attachmentDraftId,
      prompt: launch.prompt ?? undefined,
    })
    .then(
      (value) => ({ ok: true as const, value }),
      (error: unknown) => ({ ok: false as const, error }),
    );
  try {
    await waitFor(() =>
      expect(
        LaunchSocket.current.sent
          .map(parseThreadClientFrame)
          .some((frame) => frame?.op === 'create'),
      ).toBe(true),
    );
    const frame = LaunchSocket.current.sent
      .map(parseThreadClientFrame)
      .find((frame) => frame?.op === 'create');
    if (frame?.op !== 'create') throw new Error('No create frame');
    const info: ThreadInfo = {
      threadId: 'accepted-thread',
      agent: { ...agent, name: 'Scripted agent' },
      lastSeq: -1,
      status: 'ready',
      createdAt: 1,
      lastActivityAt: 1,
      title: 'Accepted',
    };
    client.receiveServerFrame(JSON.stringify({ op: 'created', reqId: frame.reqId, info }));
    const outcome = await pending;
    if (!outcome.ok) throw outcome.error;
    return frame;
  } finally {
    client.setUrl(null);
  }
}

let activeSurface: 'ask' | 'create' = 'ask';

function sendButton() {
  return screen.getByTestId(activeSurface === 'ask' ? 'ask-ai-send' : 'create-with-agent');
}

async function renderComposer() {
  const { BottomComposer } = await import('./BottomComposer');
  const { TooltipProvider } = await import('@/components/ui/tooltip');
  const { TerminalLaunchProvider } = await import('@/components/handoff/TerminalLaunchContext');
  if (activeSurface === 'create') {
    const { CreatePromptComposer } = await import('./empty-state/CreatePromptComposer');
    return renderWithI18n(
      <TooltipProvider>
        <CreatePromptComposer scenario="new-project" />
      </TooltipProvider>,
    );
  }
  return renderWithI18n(
    <TooltipProvider>
      <TerminalLaunchProvider
        value={{ launchInTerminal: () => {}, installedClis: { claude: true } }}
      >
        <BottomComposer documentPath="notes.md" surface="wysiwyg" />
      </TerminalLaunchProvider>
    </TooltipProvider>,
  );
}

function seedInstructionDraft() {
  setComposerDraftDoc({
    type: 'doc',
    content: [{ type: 'paragraph', content: [{ type: 'text', text: INSTRUCTION }] }],
  });
}

function getInput() {
  return screen.getByRole('textbox', {
    name: activeSurface === 'ask' ? 'Ask AI' : 'Ask an agent',
  });
}

let launches: AgentThreadLaunchDetail[] = [];
let confirmLaunches = true;
let unsubscribeLaunches: (() => void) | null = null;
let consoleErrorSpy: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  activeSurface = 'ask';
  consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
  installStates = { ...ALL_INSTALLED };
  toast.clearAll();
  toastMessages.length = 0;
  launches = [];
  confirmLaunches = true;
  unsubscribeLaunches = subscribeToAgentThreadLaunchRequests((detail) => {
    launches.push(detail);
    if (confirmLaunches) queueMicrotask(() => detail.onSettled?.(true));
  });
  window.localStorage.clear();
  setComposerDraftDoc(null);
  reloadRegisteredAgentsFromStorage();
});

afterEach(async () => {
  cleanup();
  unsubscribeLaunches?.();
  consoleErrorSpy.mockRestore();
  vi.unstubAllGlobals();
  delete window.okDesktop;
  await commands.chatAttachmentStore({ kind: 'close' });
});

test.each(['ask', 'create'] as const)(
  '%s explains replacement allocation failure while preserving the edited draft',
  async (surface) => {
    activeSurface = surface;
    await commands.chatAttachmentStore({ kind: 'open' });
    installDesktop({
      getPathForFile: () => null,
      chatAttachments: storeChannel,
      platform: 'darwin',
      config: { cloudProject: null },
    });
    confirmLaunches = false;
    registerAgent({ source: 'custom', id: 'quick-agent', name: 'Scripted quick-agent' });
    seedInstructionDraft();
    try {
      await renderComposer();
      dropFileOn(getInput(), new File(['original'], 'retained.pdf', { type: 'application/pdf' }));
      await waitFor(() => expect(attachmentChipEvidence('retained.pdf')).not.toBeNull());
      await userEvent.click(sendButton());
      await waitFor(() => expect(launches).toHaveLength(1));
      await userEvent.fill(getInput(), 'Newer draft');
      await act(async () => launches[0]?.onSettled?.(true));
      expect(getInput().textContent).toContain('Newer draft');
      expect(attachmentChipEvidence('retained.pdf')).not.toBeNull();
      expect(screen.queryByRole('alert')).toBeNull();
      await commands.chatAttachmentStore({ kind: 'block-uploads' });
      await userEvent.click(sendButton());
      await waitFor(() =>
        expect(screen.getByRole('alert').textContent).toContain(
          'Attachments could not be prepared',
        ),
      );
      await waitFor(() => expect(screen.queryByText('Sending')).toBeNull());
      const feedback = [...toastMessages, screen.queryByRole('alert')?.textContent ?? ''].filter(
        Boolean,
      );
      expect(attachmentChipEvidence('retained.pdf')).not.toBeNull();
      expect(launches).toHaveLength(1);
      expect(getInput().textContent).toContain('Newer draft');
      expect(feedback.length).toBeGreaterThan(0);
      expect(screen.getByRole('alert').textContent).toContain('Attachments could not be prepared');
      expect(screen.getAllByRole('button', { name: 'Remove retained.pdf' })).toHaveLength(1);
      await commands.chatAttachmentStore({ kind: 'unblock-uploads' });
      await userEvent.click(sendButton());
      await waitFor(() => expect(launches).toHaveLength(2));
      await act(async () => launches[1]?.onSettled?.(true));
      expect(screen.queryByRole('alert')).toBeNull();
    } finally {
      await act(async () => {
        for (const launch of launches) launch.onSettled?.(false);
      });
    }
  },
);

test.each(['ask', 'create'] as const)(
  '%s does not grant a pending later file directory with a native-path launch',
  async (surface) => {
    activeSurface = surface;
    await commands.chatAttachmentStore({ kind: 'open' });
    const firstPath = await commands.chatAttachmentStore({
      kind: 'write',
      name: 'native-first.pem',
      text: 'first',
    });
    let releaseCheck: ((result: 'exists') => void) | undefined;
    let checking = false;
    installDesktop({
      getPathForFile: (file: File) => (file.name === 'native-first.pem' ? firstPath : null),
      chatAttachments: storeChannel,
      project: {
        checkTargetExists: () => {
          checking = true;
          const { promise, resolve } = Promise.withResolvers<'exists'>();
          releaseCheck = resolve;
          return promise;
        },
      },
      platform: 'darwin',
      config: { cloudProject: null },
    });
    confirmLaunches = false;
    registerAgent({ source: 'custom', id: 'quick-agent', name: 'Scripted quick-agent' });
    seedInstructionDraft();
    let releaseBytes: ((bytes: ArrayBuffer) => void) | undefined;
    try {
      await renderComposer();
      dropFileOn(
        getInput(),
        new File(['first'], 'native-first.pem', { type: 'application/x-pem-file' }),
      );
      await waitFor(() => expect(attachmentChipEvidence('native-first.pem')).not.toBeNull());
      await userEvent.click(sendButton());
      await waitFor(() => expect(checking).toBe(true));
      let reading = false;
      const { promise: bytes, resolve } = Promise.withResolvers<ArrayBuffer>();
      releaseBytes = resolve;
      const laterFile = new File(['private later'], 'later-private.pdf', {
        type: 'application/pdf',
      });
      Object.defineProperty(laterFile, 'arrayBuffer', {
        value: () => {
          reading = true;
          return bytes;
        },
      });
      dropFileOn(getInput(), laterFile);
      await waitFor(() => expect(reading).toBe(true));
      await act(async () => releaseCheck?.('exists'));
      await waitFor(() => expect(launches).toHaveLength(1));
      expect(launches[0]?.attachments?.map((p) => p.name)).toEqual(['native-first.pem']);
      expect(launches[0]?.attachments).toMatchObject([{ path: firstPath }]);
      await act(async () => releaseBytes?.(new TextEncoder().encode('private later').buffer));
      await waitFor(() => expect(attachmentChipEvidence('later-private.pdf')).not.toBeNull());
      const launch = launches[0];
      if (launch === undefined) throw new Error('No launch');
      const frame = await acceptLaunch(launch);
      if (frame.attachmentDraftId === undefined) throw new Error('No granted directory');
      const granted = await commands.chatAttachmentStore({
        kind: 'draft-contents',
        draftId: frame.attachmentDraftId,
      });
      expect(granted.names).toHaveLength(0);
    } finally {
      releaseCheck?.('exists');
      releaseBytes?.(new TextEncoder().encode('private later').buffer);
      await act(async () => {
        for (const launch of launches) launch.onSettled?.(false);
      });
    }
  },
);

test.each(['ask', 'create'] as const)(
  '%s submits its prepared files and keeps a later completed paste for the next request',
  async (surface) => {
    activeSurface = surface;
    const store = await commands.chatAttachmentStore({ kind: 'open' });
    let releaseCheck: ((value: 'exists') => void) | undefined;
    let checking = false;
    installDesktop({
      getPathForFile: () => null,
      chatAttachments: storeChannel,
      project: {
        checkTargetExists: () => {
          checking = true;
          const { promise, resolve } = Promise.withResolvers<'exists'>();
          releaseCheck = resolve;
          return promise;
        },
      },
      platform: 'darwin',
      config: { cloudProject: null },
    });
    confirmLaunches = false;
    registerAgent({ source: 'custom', id: 'quick-agent', name: 'Scripted quick-agent' });
    seedInstructionDraft();
    try {
      await renderComposer();
      dropFileOn(getInput(), new File(['first'], 'first.pdf', { type: 'application/pdf' }));
      await waitFor(() => expect(attachmentChipEvidence('first.pdf')).not.toBeNull());
      await userEvent.click(sendButton());
      await waitFor(() => expect(checking).toBe(true));
      dropFileOn(
        getInput(),
        new File([new Uint8Array([0, 255, 17])], 'later-binary.pdf', { type: 'application/pdf' }),
      );
      await waitFor(() => expect(attachmentChipEvidence('later-binary.pdf')).not.toBeNull());
      await act(async () => releaseCheck?.('exists'));
      await waitFor(() => expect(launches).toHaveLength(1));
      const launch = launches[0];
      if (launch?.attachmentDraftId === undefined) throw new Error('No prepared directory');
      expect(launch.attachments?.map((part) => part.name)).toEqual(['first.pdf']);
      const reserved = `${store.uploads}${store.separator}${launch.attachmentDraftId}`;
      const first = launch.attachments?.[0];
      if (first === undefined || !('path' in first) || first.path === undefined)
        throw new Error('No submitted path');
      expect(first.path.startsWith(`${reserved}${store.separator}`)).toBe(true);
      const staged = await commands.chatAttachmentStore({
        kind: 'draft-contents',
        draftId: launch.attachmentDraftId,
      });
      expect(staged.files).toEqual([[102, 105, 114, 115, 116]]);
      await act(async () => launch.onSettled?.(true));
      expect(attachmentChipEvidence('later-binary.pdf')).not.toBeNull();
      expect(attachmentChipEvidence('first.pdf')).toBeNull();
      expect(getInput().textContent).toContain(INSTRUCTION);
    } finally {
      releaseCheck?.('exists');
      await act(async () => {
        for (const launch of launches) launch.onSettled?.(false);
      });
    }
  },
);

test.each(['ask', 'create'] as const)(
  '%s keeps Browser draft behavior when another file is attached during a launch',
  async (surface) => {
    activeSurface = surface;
    confirmLaunches = false;
    delete window.okDesktop;
    registerAgent({ source: 'custom', id: 'quick-agent', name: 'Scripted quick-agent' });
    seedInstructionDraft();
    await renderComposer();
    dropFileOn(getInput(), new File(['first'], 'first.txt', { type: 'text/plain' }));
    await waitFor(() => expect(attachmentChipEvidence('first.txt')).not.toBeNull());
    await userEvent.click(sendButton());
    await waitFor(() => expect(launches).toHaveLength(1));
    dropFileOn(getInput(), new File(['later'], 'later.txt', { type: 'text/plain' }));
    await waitFor(() => expect(attachmentChipEvidence('later.txt')).not.toBeNull());
    await act(async () => launches[0]?.onSettled?.(true));
    expect(attachmentChipEvidence('first.txt')).not.toBeNull();
    expect(attachmentChipEvidence('later.txt')).not.toBeNull();
    expect(getInput().textContent).toContain(INSTRUCTION);
  },
);

expectPageListDoublesToConform('usePageList');
