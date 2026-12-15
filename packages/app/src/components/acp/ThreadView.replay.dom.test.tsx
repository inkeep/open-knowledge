// @vitest-environment jsdom

import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AttachmentPart } from '@inkeep/openknowledge-core/acp/thread-protocol';
import { i18n } from '@lingui/core';
import { I18nProvider } from '@lingui/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, expect, test, vi } from 'vitest';
import { TooltipProvider } from '@/components/ui/tooltip';
import { QUICK_AGENT, startRealAgentHost } from '@/lib/acp/real-agent-host.test-helper';
import { getAgentThreadClient, useAgentThread } from '@/lib/acp/thread-client';
import { ThreadView } from './ThreadView';

vi.mock('@/editor/DocumentContext', () => ({
  useDocumentContext: () => ({ systemProvider: null, activeDocName: null }),
  useOptionalDocumentContext: () => ({ systemProvider: null, activeDocName: null }),
}));

afterEach(cleanup);

function ThreadHost({ threadId }: { threadId: string }) {
  const state = useAgentThread(threadId);
  return state === null ? null : <ThreadView info={state.info} />;
}

test('persisted attachment chips, inline bytes and refusal rows survive a host restart without the original files', async () => {
  i18n.load('en', {});
  i18n.activate('en');
  const home = mkdtempSync(join(tmpdir(), 'ok-attachment-replay-'));
  const pdfPath = join(home, 'outside-report.pdf');
  const imagePath = join(home, 'original-large.png');
  writeFileSync(pdfPath, '%PDF-original');
  writeFileSync(imagePath, 'original image bytes larger than the inline copy');
  const inline =
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aV1sAAAAASUVORK5CYII=';
  const attachments: AttachmentPart[] = [
    {
      kind: 'path',
      name: 'outside-report.pdf',
      path: pdfPath,
      attachmentKind: 'file',
      sizeBytes: 13,
    },
    {
      kind: 'image',
      name: 'original-large.png',
      path: imagePath,
      mimeType: 'image/png',
      data: inline,
    },
    { kind: 'file', name: 'refused.pdf', path: '../refused.pdf' },
    { kind: 'image', name: 'historic.png', mimeType: 'image/png', data: inline },
    {
      kind: 'blob',
      name: 'historic.txt',
      mimeType: 'text/plain',
      textPayload: true,
      data: 'Historical embedded text',
      sizeBytes: 24,
    },
  ];
  const host = await startRealAgentHost({
    agents: [QUICK_AGENT],
    brainSkillSourceDir: null,
    globalDir: home,
    promptCapabilities: { image: true },
    resumable: true,
  });
  const client = host.connect(getAgentThreadClient());
  const query = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  try {
    const info = await client.createThread({
      agent: { source: 'custom', id: QUICK_AGENT.id },
      prompt: 'Review my files',
      attachments,
    });
    await waitFor(() => expect(client.getThread(info.threadId)?.info.status).toBe('ready'));
    await waitFor(() =>
      expect(
        client
          .getThread(info.threadId)
          ?.events.some((event) => event.kind === 'attachment_dropped'),
      ).toBe(true),
    );
    const originalEvents = client.getThread(info.threadId)?.events;
    expect(originalEvents?.find((event) => event.kind === 'user_message')).toMatchObject({
      attachments,
    });
    await host.restart();
    rmSync(pdfPath);
    rmSync(imagePath);
    host.connect(client);
    await waitFor(() => expect(client.getThread(info.threadId)).not.toBeNull());
    render(
      <I18nProvider i18n={i18n}>
        <QueryClientProvider client={query}>
          <TooltipProvider>
            <ThreadHost threadId={info.threadId} />
          </TooltipProvider>
        </QueryClientProvider>
      </I18nProvider>,
    );
    await act(async () => {
      client.openArchivedThread(info.threadId);
    });
    await screen.findByText('@outside-report.pdf');
    const image = screen.getByRole('img', { name: 'original-large.png' });
    expect(image.getAttribute('src')).toBe(`data:image/png;base64,${inline}`);
    expect(screen.getByRole('img', { name: 'historic.png' }).getAttribute('src')).toBe(
      `data:image/png;base64,${inline}`,
    );
    expect(screen.getByText('historic.txt')).toBeDefined();
    expect(screen.getByText('@outside-report.pdf').closest('[title]')?.getAttribute('title')).toBe(
      pdfPath,
    );
    expect(await screen.findByText("An attachment wasn't sent. Attach it again.")).toBeDefined();
    expect(
      client.getThread(info.threadId)?.events.find((event) => event.kind === 'user_message'),
    ).toMatchObject({ attachments });
    fireEvent.click(screen.getByRole('button', { name: 'original-large.png' }));
    const preview = await screen.findByTestId('agent-thread-image-preview');
    expect(
      within(preview).getByRole('img', { name: 'original-large.png' }).getAttribute('src'),
    ).toBe(`data:image/png;base64,${inline}`);
  } finally {
    cleanup();
    query.clear();
    client.setUrl(null);
    await host.close();
    rmSync(home, { recursive: true, force: true });
  }
});

for (const pathOnly of [true, false]) {
  test(`edit and resend retains persisted attachments with path capability ${pathOnly}`, async () => {
    i18n.load('en', {});
    i18n.activate('en');
    const home = mkdtempSync(join(tmpdir(), 'ok-attachment-resend-'));
    const path = join(home, 'report.pdf');
    const attachments: AttachmentPart[] = [
      { kind: 'path', name: 'report.pdf', path, attachmentKind: 'file', sizeBytes: 10 },
      {
        kind: 'image',
        name: 'snapshot.png',
        path: join(home, 'snapshot.png'),
        mimeType: 'image/png',
        data: 'AAAA',
      },
    ];
    const host = await startRealAgentHost({
      agents: [QUICK_AGENT],
      brainSkillSourceDir: null,
      globalDir: home,
      promptCapabilities: { image: true },
      resumable: true,
    });
    const client = host.connect(getAgentThreadClient());
    const query = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    try {
      await waitFor(() => expect(client.getConnectionStatus()).toBe('open'));
      if (!pathOnly) client.receiveServerFrame(JSON.stringify({ op: 'threads', threads: [] }));
      const info = await client.createThread({
        agent: { source: 'custom', id: QUICK_AGENT.id },
        prompt: 'Original instruction',
        attachments,
      });
      await waitFor(() => expect(client.getThread(info.threadId)?.info.status).toBe('ready'));
      await waitFor(() =>
        expect(
          client.getThread(info.threadId)?.events.some((event) => event.kind === 'user_message'),
        ).toBe(true),
      );
      await host.restart();
      host.connect(client);
      await waitFor(() => expect(client.getThread(info.threadId)).not.toBeNull());
      render(
        <I18nProvider i18n={i18n}>
          <QueryClientProvider client={query}>
            <TooltipProvider>
              <ThreadHost threadId={info.threadId} />
            </TooltipProvider>
          </QueryClientProvider>
        </I18nProvider>,
      );
      await act(async () => {
        client.openArchivedThread(info.threadId);
      });
      await screen.findByText('Original instruction', { exact: false });
      await waitFor(() =>
        expect(screen.getByTestId('agent-thread-user-message-edit')).toBeDefined(),
      );
      const first = client
        .getThread(info.threadId)
        ?.events.find((event) => event.kind === 'user_message');
      if (first?.kind !== 'user_message') throw new Error('No replayed user message');
      if (pathOnly) {
        expect(screen.getByText('@report.pdf')).toBeDefined();
        expect(first.attachments).toEqual(attachments);
      } else {
        expect(screen.getByTestId('agent-thread-user-message').textContent).toContain(path);
        expect(first.attachments?.some((part) => part.kind === 'path')).toBe(false);
      }
      fireEvent.click(screen.getByTestId('agent-thread-user-message-edit'));
      const editor = screen.getByRole('textbox', { name: 'Edit and send again' });
      fireEvent.paste(editor, {
        clipboardData: {
          getData: (type: string) => (type === 'text/plain' ? ' Revised instruction' : ''),
          files: [],
          items: [],
          types: ['text/plain'],
        },
      });
      if (!pathOnly)
        client.receiveServerFrame(
          JSON.stringify({ op: 'threads', threads: host.manager.listThreads() }),
        );
      expect(
        (screen.getByTestId('agent-thread-user-message-edit-send') as HTMLButtonElement).disabled,
      ).toBe(false);
      fireEvent.click(screen.getByTestId('agent-thread-user-message-edit-send'));
      await waitFor(() =>
        expect(
          client.getThread(info.threadId)?.events.filter((event) => event.kind === 'user_message'),
        ).toHaveLength(2),
      );
      const messages =
        client.getThread(info.threadId)?.events.filter((event) => event.kind === 'user_message') ??
        [];
      expect(messages[0]).toEqual(first);
      expect(messages[1]?.attachments).toEqual(first.attachments);
      expect(messages[1]?.content).toContain('Revised instruction');
      if (!pathOnly) expect(messages[1]?.content).toContain(path);
    } finally {
      cleanup();
      query.clear();
      client.setUrl(null);
      await host.close();
      rmSync(home, { recursive: true, force: true });
    }
  });
}
