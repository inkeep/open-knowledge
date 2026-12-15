// @vitest-environment jsdom

import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Hocuspocus } from '@hocuspocus/server';
import type {
  AttachmentPart,
  ThreadClientFrame,
  ThreadServerFrame,
} from '@inkeep/openknowledge-core/acp/thread-protocol';
import type { OkDesktopBridge } from '@inkeep/openknowledge-core/desktop-bridge';
import { createCollaborationHost, getLogger } from '@inkeep/openknowledge-server';
import { i18n } from '@lingui/core';
import { I18nProvider } from '@lingui/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, test, vi } from 'vitest';
import { WebSocket as NodeWebSocket } from 'ws';
import { TooltipProvider } from '@/components/ui/tooltip';
import { createChatLaunches } from '@/lib/acp/chat-launch';
import { QUICK_AGENT, startRealAgentHost } from '@/lib/acp/real-agent-host.test-helper';
import { getAgentThreadClient, useAgentThread } from '@/lib/acp/thread-client';
import {
  readThreadDraft,
  resetStagedThreadDrafts,
  stageThreadDraftContent,
} from '@/lib/acp/thread-draft-staging';
import { createThreadLaunchQueue } from '@/lib/acp/thread-launch-queue';
import {
  type AgentThreadLaunchDetail,
  requestAgentThreadLaunch,
  subscribeToAgentThreadLaunchRequests,
} from '../handoff/thread-launch-events';
import { SessionsHost } from '../SessionsHost';
import { ThreadView } from './ThreadView';

vi.mock('@/editor/DocumentContext', () => ({
  useDocumentContext: () => ({ systemProvider: null, activeDocName: null }),
  useOptionalDocumentContext: () => ({ systemProvider: null, activeDocName: null }),
}));

afterEach(cleanup);

test('a rejected frame keeps the exact rich draft across the actual client and server composition', async () => {
  i18n.load('en', {});
  i18n.activate('en');
  const home = mkdtempSync(join(tmpdir(), 'ok-send-recovery-'));
  const host = await startRealAgentHost({
    agents: [QUICK_AGENT],
    brainSkillSourceDir: null,
    globalDir: home,
    promptCapabilities: { image: true },
  });
  const client = host.connect(getAgentThreadClient());
  try {
    const info = await client.createThread({
      agent: { source: 'custom', id: QUICK_AGENT.id },
      prompt: 'hello',
    });
    await waitFor(() => expect(client.getThread(info.threadId)?.info.status).toBe('ready'));
    await waitFor(() =>
      expect(
        client.getThread(info.threadId)?.events.some((event) => event.kind === 'user_message'),
      ).toBe(true),
    );
    const messageCount = client
      .getThread(info.threadId)
      ?.events.filter((event) => event.kind === 'user_message').length;
    const readyInfo = client.getThread(info.threadId)?.info;
    if (readyInfo === undefined) throw new Error('No ready thread');
    const query = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <I18nProvider i18n={i18n}>
        <QueryClientProvider client={query}>
          <TooltipProvider>
            <ThreadView info={readyInfo} />
          </TooltipProvider>
        </QueryClientProvider>
      </I18nProvider>,
    );
    const doc = {
      type: 'doc',
      content: [
        {
          type: 'paragraph',
          content: [{ type: 'text', text: 'Keep this exact instruction' }],
        },
      ],
    };
    await act(async () =>
      stageThreadDraftContent(info.threadId, {
        doc,
        attachments: [
          {
            kind: 'blob',
            name: 'Passage',
            mimeType: 'text/plain',
            textPayload: true,
            data: '界'.repeat(400_000),
            sizeBytes: 1_200_000,
          },
        ],
      }),
    );
    const composer = screen.getByRole('textbox', { name: 'Message Scripted quick-agent' });
    expect(composer.textContent).toContain('Keep this exact instruction');
    const beforeHtml = composer.innerHTML;
    fireEvent.click(screen.getByTestId('agent-thread-send'));
    const notice = await screen.findByRole('alert');
    expect(notice.textContent).toContain('Message too large');
    expect(composer.textContent).toContain('Keep this exact instruction');
    expect(composer.innerHTML).toBe(beforeHtml);
    expect(
      client.getThread(info.threadId)?.events.filter((event) => event.kind === 'user_message'),
    ).toHaveLength(messageCount);
    await waitFor(() =>
      expect(screen.getByRole('button', { name: 'Remove Passage' })).toBeDefined(),
    );
    expect(notice.textContent).toContain('Your draft was kept');
    fireEvent.click(screen.getByRole('button', { name: 'Remove Passage' }));
    fireEvent.click(screen.getByTestId('agent-thread-send'));
    await waitFor(() => expect(composer.textContent).not.toContain('Keep this exact instruction'));
    await waitFor(() =>
      expect(
        client.getThread(info.threadId)?.events.filter((event) => event.kind === 'user_message'),
      ).toHaveLength((messageCount ?? 0) + 1),
    );
    query.clear();
  } finally {
    client.setUrl(null);
    await host.close();
    rmSync(home, { recursive: true, force: true });
  }
});

test('a launch request reports an oversized create through the real session host and client', async () => {
  i18n.load('en', {});
  i18n.activate('en');
  const host = await startRealAgentHost({ agents: [QUICK_AGENT], brainSkillSourceDir: null });
  const client = host.connect(getAgentThreadClient());
  const query = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const settled = vi.fn();
  let produced: AgentThreadLaunchDetail | undefined;
  const unsubscribe = subscribeToAgentThreadLaunchRequests((detail) => {
    produced = detail;
  });
  try {
    requestAgentThreadLaunch({
      agent: { source: 'custom', id: QUICK_AGENT.id },
      prompt: 'Keep the launch instruction',
      docName: null,
      titleHint: null,
      attachments: [
        {
          kind: 'blob',
          name: 'Passage',
          mimeType: 'text/plain',
          textPayload: true,
          data: '界'.repeat(400_000),
          sizeBytes: 1_200_000,
        },
      ],
      onSettled: settled,
    });
    if (produced === undefined) throw new Error('No launch request');
    const launches = createChatLaunches({ queue: createThreadLaunchQueue(() => undefined) });
    launches.request(produced);
    render(
      <I18nProvider i18n={i18n}>
        <QueryClientProvider client={query}>
          <TooltipProvider>
            <SessionsHost
              bridge={null}
              surface="agents-panel"
              agentsVisibilityRestoreSettled
              visible
              onVisibleChange={() => {}}
              container={document.body}
              isShowing
              onRequestEditorFocus={() => {}}
              chatLaunches={launches}
            />
          </TooltipProvider>
        </QueryClientProvider>
      </I18nProvider>,
    );
    await waitFor(() =>
      expect(settled).toHaveBeenCalledWith(false, expect.stringContaining('Message too large')),
    );
    expect(client.getThreads()).toHaveLength(0);
  } finally {
    unsubscribe();
    cleanup();
    query.clear();
    client.setUrl(null);
    await host.close();
  }
});

async function mountPendingThread() {
  i18n.load('en', {});
  i18n.activate('en');
  const host = await startRealAgentHost({
    brainSkillSourceDir: null,
    agents: [
      {
        id: QUICK_AGENT.id,
        prompt: `if (JSON.stringify(msg.params.prompt).includes('HOLD_RUNTIME')) {
        while (!cancelled) await new Promise(resolve => setTimeout(resolve, 10));
        finishCancelled();
      } else { finish(); }`,
      },
    ],
    promptCapabilities: { image: true, embeddedContext: true },
  });
  const sent: ThreadClientFrame[] = [];
  const received: ThreadServerFrame[] = [];
  const held: Array<() => void> = [];
  let hold = false;
  class ObservedSocket extends NodeWebSocket {
    override send(data: string | ArrayBufferLike | Blob | ArrayBufferView): void {
      if (typeof data === 'string') sent.push(JSON.parse(data) as ThreadClientFrame);
      super.send(data);
    }
    override set onmessage(listener: NodeWebSocket['onmessage']) {
      super.onmessage =
        listener === null
          ? null
          : (event) => {
              const frame = JSON.parse(String(event.data)) as ThreadServerFrame;
              received.push(frame);
              if (hold && frame.op === 'message_accepted')
                held.push(() => listener.call(this, event));
              else listener.call(this, event);
            };
    }
    override get onmessage(): NodeWebSocket['onmessage'] {
      return super.onmessage;
    }
  }
  vi.stubGlobal('WebSocket', ObservedSocket);
  const local = createCollaborationHost({
    hocuspocus: new Hocuspocus({ quiet: true }),
    acpThreadManager: host.manager,
    log: getLogger('composer-test'),
  });
  const http = createServer();
  http.on('upgrade', (request, socket, head) => local.handleUpgrade(request, socket, head));
  http.listen(0, '127.0.0.1');
  await once(http, 'listening');
  const address = http.address();
  if (address === null || typeof address === 'string') throw new Error('No test server address');
  const client = getAgentThreadClient();
  client.setUrl(`ws://127.0.0.1:${address.port}/collab/thread`);
  const query = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const release = () => {
    hold = false;
    for (const deliver of held.splice(0)) deliver();
  };
  const close = async () => {
    release();
    cleanup();
    query.clear();
    resetStagedThreadDrafts();
    delete window.okDesktop;
    client.setUrl(null);
    await local.shutdown();
    await new Promise<void>((resolve, reject) =>
      http.close((error) => (error ? reject(error) : resolve())),
    );
    await host.close();
  };
  try {
    const info = await client.createThread({
      agent: { source: 'custom', id: QUICK_AGENT.id },
      prompt: 'HOLD_RUNTIME',
    });
    await waitFor(() => expect(client.getThread(info.threadId)?.info.status).toBe('running'));
    function LiveThread({ threadId }: { threadId: string }) {
      const state = useAgentThread(threadId);
      return state === null ? null : <ThreadView info={state.info} />;
    }
    const view = (threadId: string) => (
      <I18nProvider i18n={i18n}>
        <QueryClientProvider client={query}>
          <TooltipProvider>
            <LiveThread threadId={threadId} />
          </TooltipProvider>
        </QueryClientProvider>
      </I18nProvider>
    );
    const mounted = render(view(info.threadId));
    await screen.findByTestId('agent-thread-cancel');
    return {
      client,
      threadId: info.threadId,
      sent,
      received,
      input: screen.getByRole('textbox', { name: 'Message Scripted quick-agent' }),
      hold: () => {
        hold = true;
      },
      release,
      close,
      prompts: () => sent.filter((frame) => frame.op === 'prompt'),
      switchThread: async () => {
        const next = await client.createThread({
          agent: { source: 'custom', id: QUICK_AGENT.id },
          prompt: 'HOLD_RUNTIME',
        });
        await waitFor(() =>
          expect(
            client.getThreadModel(next.threadId)?.turnActive,
            'the new thread has delivered its turn_started event',
          ).toBe(true),
        );
        mounted.rerender(view(next.threadId));
        return next.threadId;
      },
    };
  } catch (error) {
    await close();
    throw error;
  }
}

const pendingDraftFile: AttachmentPart = {
  kind: 'blob',
  path: '/Downloads/draft.txt',
  name: 'draft.txt',
  mimeType: 'text/plain',
  data: 'original',
  textPayload: true,
  sizeBytes: 8,
};

const pendingRichDoc = {
  type: 'doc',
  content: [
    {
      type: 'paragraph',
      content: [
        { type: 'text', text: 'Review this ' },
        {
          type: 'composerMention',
          attrs: { path: 'notes/reference.md', label: 'Reference', mentionKind: 'file' },
        },
      ],
    },
  ],
};

test.each(['preflight', 'acknowledgment'] as const)(
  'ThreadView admits one pending submission during %s',
  async (delay) => {
    const rig = await mountPendingThread();
    const checks: Array<(value: 'exists') => void> = [];
    let holdChecks = delay === 'preflight';
    window.okDesktop = {
      project: {
        checkTargetExists: () =>
          holdChecks
            ? new Promise<'exists'>((resolve) => checks.push(resolve))
            : Promise.resolve('exists'),
      },
    } as unknown as OkDesktopBridge;
    try {
      await act(async () =>
        stageThreadDraftContent(rig.threadId, {
          doc: pendingRichDoc,
          attachments: [pendingDraftFile],
        }),
      );
      expect(
        rig.input.querySelector('[data-composer-mention="notes/reference.md"]'),
      ).not.toBeNull();
      const sendingStatus = screen.getByTestId('composer-submission-status');
      expect(sendingStatus.textContent).toBe('');
      rig.hold();
      await act(async () => fireEvent.click(screen.getByTestId('agent-thread-send')));
      if (delay === 'preflight') await waitFor(() => expect(checks.length).toBeGreaterThan(0));
      else await waitFor(() => expect(rig.prompts()).toHaveLength(1));
      expect(screen.getByText('Sending').getAttribute('role')).toBe('status');
      expect(screen.getByText('Sending')).toBe(sendingStatus);
      expect(sendingStatus.closest('button, [aria-busy="true"]')).toBeNull();
      await act(async () => fireEvent.keyDown(rig.input, { key: 'Enter', code: 'Enter' }));
      await act(async () => {
        holdChecks = false;
        for (const resolve of checks.splice(0)) resolve('exists');
      });
      await waitFor(() => expect(rig.prompts().length).toBeGreaterThan(0));
      await act(async () => {
        rig.input.innerHTML = '<p>Newer draft survives</p>';
        fireEvent.input(rig.input);
      });
      await waitFor(() => expect(readThreadDraft(rig.threadId)?.text).toBe('Newer draft survives'));
      await act(async () => rig.release());
      await waitFor(() => {
        for (const frame of rig.prompts())
          expect(
            rig.received.some(
              (receipt) =>
                'reqId' in receipt &&
                receipt.reqId === frame.reqId &&
                receipt.op === 'message_accepted',
            ),
          ).toBe(true);
      });
      await act(async () => {});
      expect(rig.prompts(), 'one intended turn before the first submission settles').toHaveLength(
        1,
      );
      expect(rig.prompts()[0]?.content).toContain('Review this');
      expect(rig.prompts()[0]?.content).toContain('notes/reference.md');
      expect(rig.prompts()[0]?.attachments).toEqual([
        { kind: 'project-file', path: 'notes/reference.md', name: 'Reference' },
        pendingDraftFile,
      ]);
      expect(rig.input.textContent).toBe('Newer draft survives');
      expect(readThreadDraft(rig.threadId)?.text).toBe('Newer draft survives');
      await act(async () => fireEvent.click(screen.getByTestId('agent-thread-send')));
      await waitFor(() => expect(rig.prompts()).toHaveLength(2));
      await waitFor(() => expect(rig.input.textContent).toBe(''));
    } finally {
      holdChecks = false;
      for (const resolve of checks.splice(0)) resolve('exists');
      await rig.close();
    }
  },
);

test.each(['missing', 'removed', 'unavailable'] as const)(
  'ThreadView can submit again after %s preparation',
  async (exit) => {
    const rig = await mountPendingThread();
    let mode: 'exists' | 'missing' | 'held' | 'unavailable' = 'exists';
    const checks: Array<(value: 'exists') => void> = [];
    window.okDesktop = {
      project: {
        checkTargetExists: () =>
          mode === 'held'
            ? new Promise<'exists'>((resolve) => checks.push(resolve))
            : mode === 'unavailable'
              ? Promise.reject(new Error('IPC channel closed'))
              : Promise.resolve(mode),
      },
    } as unknown as OkDesktopBridge;
    try {
      await act(async () =>
        stageThreadDraftContent(rig.threadId, {
          doc: { type: 'doc', content: [{ type: 'paragraph' }] },
          attachments: [pendingDraftFile],
        }),
      );
      mode = exit === 'removed' ? 'held' : exit;
      await act(async () => fireEvent.click(screen.getByTestId('agent-thread-send')));
      if (exit === 'removed') {
        await waitFor(() => expect(checks.length).toBeGreaterThan(0));
        fireEvent.click(screen.getByRole('button', { name: 'Remove draft.txt' }));
        await act(async () => {
          for (const resolve of checks.splice(0)) resolve('exists');
        });
        expect(rig.prompts()).toHaveLength(0);
      } else if (exit === 'missing') {
        await screen.findByText('This file is no longer available. Attach it again.');
        expect(rig.prompts()).toHaveLength(0);
      } else {
        await waitFor(() => expect(rig.prompts()).toHaveLength(1));
        await waitFor(() =>
          expect(screen.queryByRole('button', { name: 'Remove draft.txt' })).toBeNull(),
        );
      }
      mode = 'exists';
      const beforeRetry = rig.prompts().length;
      await act(async () =>
        stageThreadDraftContent(rig.threadId, {
          doc: pendingRichDoc,
          attachments: [pendingDraftFile],
        }),
      );
      fireEvent.click(screen.getByTestId('agent-thread-send'));
      await waitFor(() => expect(rig.prompts()).toHaveLength(beforeRetry + 1));
      await waitFor(() => expect(rig.input.textContent).toBe(''));
    } finally {
      for (const resolve of checks.splice(0)) resolve('exists');
      await rig.close();
    }
  },
);

test('ThreadView keeps the complete refused draft and accepts an intentional retry after empty and refused submissions', async () => {
  const rig = await mountPendingThread();
  try {
    await act(async () => fireEvent.keyDown(rig.input, { key: 'Enter', code: 'Enter' }));
    expect(rig.prompts()).toHaveLength(0);
    await act(async () =>
      stageThreadDraftContent(rig.threadId, {
        doc: pendingRichDoc,
        attachments: [
          {
            kind: 'blob',
            name: 'Passage',
            mimeType: 'text/plain',
            textPayload: true,
            data: '界'.repeat(400_000),
            sizeBytes: 1_200_000,
          },
        ],
      }),
    );
    expect(rig.input.textContent).toContain('Review this');
    expect(rig.input.querySelector('[data-composer-mention="notes/reference.md"]')).not.toBeNull();
    const before = rig.input.innerHTML;
    fireEvent.click(screen.getByTestId('agent-thread-send'));
    await waitFor(() =>
      expect(screen.getByRole('alert').textContent).toContain('Message too large'),
    );
    expect(rig.input.innerHTML).toBe(before);
    expect(screen.getByRole('button', { name: 'Remove Passage' })).toBeDefined();
    expect(rig.prompts()).toHaveLength(0);
    fireEvent.click(screen.getByRole('button', { name: 'Remove Passage' }));
    await act(async () =>
      stageThreadDraftContent(rig.threadId, { attachments: [pendingDraftFile] }),
    );
    fireEvent.click(screen.getByTestId('agent-thread-send'));
    await waitFor(() => expect(rig.prompts()).toHaveLength(1));
    expect(rig.prompts()[0]?.content).toContain('Review this');
    expect(rig.prompts()[0]?.content).toContain('notes/reference.md');
    expect(rig.prompts()[0]?.attachments).toEqual([
      { kind: 'project-file', path: 'notes/reference.md', name: 'Reference' },
      pendingDraftFile,
    ]);
    await waitFor(() => expect(rig.input.textContent).toBe(''));
  } finally {
    await rig.close();
  }
});

test('ThreadView can submit the new thread draft after an old preparation is invalidated', async () => {
  const rig = await mountPendingThread();
  let hold = true;
  const checks: Array<(value: 'exists') => void> = [];
  window.okDesktop = {
    project: {
      checkTargetExists: () =>
        hold ? new Promise<'exists'>((resolve) => checks.push(resolve)) : Promise.resolve('exists'),
    },
  } as unknown as OkDesktopBridge;
  try {
    await act(async () =>
      stageThreadDraftContent(rig.threadId, {
        doc: pendingRichDoc,
        attachments: [pendingDraftFile],
      }),
    );
    fireEvent.click(screen.getByTestId('agent-thread-send'));
    await waitFor(() => expect(checks.length).toBeGreaterThan(0));
    let nextId = '';
    await act(async () => {
      nextId = await rig.switchThread();
    });
    await act(async () => {
      hold = false;
      for (const resolve of checks.splice(0)) resolve('exists');
    });
    expect(rig.prompts()).toHaveLength(0);
    await act(async () =>
      stageThreadDraftContent(nextId, { doc: pendingRichDoc, attachments: [pendingDraftFile] }),
    );
    expect(screen.getByTestId('agent-thread-send').hasAttribute('disabled')).toBe(false);
    fireEvent.click(screen.getByTestId('agent-thread-send'));
    await waitFor(() => expect(rig.prompts()).toHaveLength(1));
    expect(rig.prompts()[0]?.threadId).toBe(nextId);
    expect(rig.prompts()[0]?.attachments).toEqual([
      { kind: 'project-file', path: 'notes/reference.md', name: 'Reference' },
      pendingDraftFile,
    ]);
    await waitFor(() => expect(rig.input.textContent).toBe(''));
  } finally {
    for (const resolve of checks.splice(0)) resolve('exists');
    await rig.close();
  }
});

test.each(['send', 'steer'] as const)(
  'ThreadView preserves newer rich edits made during %s attachment preflight',
  async (gesture) => {
    const rig = await mountPendingThread();
    const checks: Array<(value: 'exists') => void> = [];
    window.okDesktop = {
      project: {
        checkTargetExists: () => new Promise<'exists'>((resolve) => checks.push(resolve)),
      },
    } as unknown as OkDesktopBridge;
    try {
      await act(async () =>
        stageThreadDraftContent(rig.threadId, {
          doc: pendingRichDoc,
          attachments: [pendingDraftFile],
        }),
      );
      const button = await screen.findByTestId(`agent-thread-${gesture}`);
      await waitFor(() => expect(button.hasAttribute('disabled')).toBe(false));
      rig.hold();
      fireEvent.click(button);
      await waitFor(() => expect(checks.length).toBeGreaterThan(0));
      await act(async () =>
        stageThreadDraftContent(rig.threadId, {
          doc: {
            type: 'doc',
            content: [
              {
                type: 'paragraph',
                content: [
                  { type: 'text', text: 'New preflight instruction ' },
                  {
                    type: 'composerMention',
                    attrs: { path: 'notes/new.md', label: 'New reference', mentionKind: 'file' },
                  },
                ],
              },
            ],
          },
          attachments: [],
        }),
      );
      const newer = rig.input.innerHTML;
      await act(async () => {
        for (const resolve of checks.splice(0)) resolve('exists');
      });
      await waitFor(() =>
        expect(
          rig.sent.filter((frame) => frame.op === (gesture === 'send' ? 'prompt' : 'steer')),
        ).toHaveLength(1),
      );
      const frame = rig.sent.find(
        (frame) => frame.op === (gesture === 'send' ? 'prompt' : 'steer'),
      );
      expect(frame).toMatchObject({ content: expect.stringContaining('Review this') });
      expect(frame).toMatchObject({
        attachments: [
          { kind: 'project-file', path: 'notes/reference.md', name: 'Reference' },
          pendingDraftFile,
        ],
      });
      await waitFor(() =>
        expect(rig.received.some((receipt) => receipt.op === 'message_accepted')).toBe(true),
      );
      await act(async () => rig.release());
      expect(rig.input.innerHTML).toBe(newer);
      expect(rig.input.querySelector('[data-composer-mention="notes/new.md"]')).not.toBeNull();
    } finally {
      for (const resolve of checks.splice(0)) resolve('exists');
      await rig.close();
    }
  },
);

test('Steer delivers a newer draft while an earlier send awaits acknowledgment', async () => {
  const rig = await mountPendingThread();
  try {
    await act(async () =>
      stageThreadDraftContent(rig.threadId, { doc: pendingRichDoc, attachments: [] }),
    );
    rig.hold();
    fireEvent.click(screen.getByTestId('agent-thread-send'));
    await waitFor(() => expect(rig.sent.filter((frame) => frame.op === 'prompt')).toHaveLength(1));
    await act(async () =>
      stageThreadDraftContent(rig.threadId, {
        doc: {
          type: 'doc',
          content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Steer instead' }] }],
        },
        attachments: [],
      }),
    );
    fireEvent.click(screen.getByTestId('agent-thread-steer'));
    fireEvent.click(screen.getByTestId('agent-thread-steer'));
    await act(async () => rig.release());
    await waitFor(() => expect(rig.sent.filter((frame) => frame.op === 'steer')).toHaveLength(1));
    expect(rig.sent.find((frame) => frame.op === 'steer')).toMatchObject({
      content: 'Steer instead',
    });
    await waitFor(() => expect(rig.input.textContent).toBe(''));
    expect(rig.sent.filter((frame) => frame.op === 'steer')).toHaveLength(1);
    expect(rig.sent.filter((frame) => frame.op === 'prompt')).toHaveLength(1);
  } finally {
    await rig.close();
  }
});

test('Steer delivers a draft whose attachments changed while an earlier send awaits acknowledgment', async () => {
  const rig = await mountPendingThread();
  const replacement: AttachmentPart = {
    ...pendingDraftFile,
    path: '/Downloads/replacement.txt',
    name: 'replacement.txt',
    data: 'replacement',
    sizeBytes: 11,
  };
  try {
    await act(async () =>
      stageThreadDraftContent(rig.threadId, {
        doc: pendingRichDoc,
        attachments: [pendingDraftFile],
      }),
    );
    rig.hold();
    fireEvent.click(screen.getByTestId('agent-thread-send'));
    await waitFor(() => expect(rig.sent.filter((frame) => frame.op === 'prompt')).toHaveLength(1));
    await act(async () =>
      stageThreadDraftContent(rig.threadId, { doc: pendingRichDoc, attachments: [replacement] }),
    );
    fireEvent.click(screen.getByTestId('agent-thread-steer'));
    await act(async () => rig.release());
    await waitFor(() => expect(rig.sent.filter((frame) => frame.op === 'steer')).toHaveLength(1));
    expect(rig.sent.find((frame) => frame.op === 'steer')).toMatchObject({
      attachments: expect.arrayContaining([expect.objectContaining({ name: 'replacement.txt' })]),
    });
    await waitFor(() => expect(rig.input.textContent).toBe(''));
  } finally {
    await rig.close();
  }
});

test('Steer and Send share one pending draft from preflight through acknowledgment', async () => {
  const rig = await mountPendingThread();
  const checks: Array<(value: 'exists') => void> = [];
  window.okDesktop = {
    project: {
      checkTargetExists: () => new Promise<'exists'>((resolve) => checks.push(resolve)),
    },
  } as unknown as OkDesktopBridge;
  try {
    await act(async () =>
      stageThreadDraftContent(rig.threadId, {
        doc: pendingRichDoc,
        attachments: [pendingDraftFile],
      }),
    );
    rig.hold();
    fireEvent.click(screen.getByTestId('agent-thread-steer'));
    await waitFor(() => expect(checks.length).toBe(1));
    fireEvent.click(screen.getByTestId('agent-thread-steer'));
    fireEvent.click(screen.getByTestId('agent-thread-send'));
    expect(checks).toHaveLength(1);
    await act(async () => {
      for (const resolve of checks.splice(0)) resolve('exists');
    });
    await waitFor(() => expect(rig.sent.filter((frame) => frame.op === 'steer')).toHaveLength(1));
    fireEvent.click(screen.getByTestId('agent-thread-steer'));
    fireEvent.click(screen.getByTestId('agent-thread-send'));
    expect(checks).toHaveLength(0);
    await act(async () => rig.release());
    await waitFor(() => expect(rig.input.textContent).toBe(''));
    expect(rig.sent.filter((frame) => frame.op === 'steer' || frame.op === 'prompt')).toHaveLength(
      1,
    );
  } finally {
    for (const resolve of checks.splice(0)) resolve('exists');
    await rig.close();
  }
});
