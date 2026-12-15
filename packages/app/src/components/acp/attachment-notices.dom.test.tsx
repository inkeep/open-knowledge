// @vitest-environment jsdom
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { logsCurrentPath, PinoLogger } from '@inkeep/openknowledge-server';
import { i18n } from '@lingui/core';
import { cleanup, waitFor } from '@testing-library/react';
import { afterEach, expect, test } from 'vitest';
import { startRealAgentHost } from '@/lib/acp/real-agent-host.test-helper';
import { buildThreadRenderModel } from '@/lib/acp/thread-event-model';

afterEach(cleanup);

test('actual host attachment events remain visible after client replay, including image path fallback', async () => {
  i18n.load('en', {});
  i18n.activate('en');
  const home = mkdtempSync(join(tmpdir(), 'ok-attachment-notices-'));
  const echo = {
    id: 'attachment-echo',
    prompt: `notify({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: JSON.stringify(msg.params.prompt) } }); finish();`,
  };
  const logger = new PinoLogger('attachment-notice', {
    options: { level: 'info' },
    consoleFormat: 'json',
    fileSink: { projectDir: home, maxBytes: 1_000_000 },
  });
  const host = await startRealAgentHost({
    agents: [echo],
    brainSkillSourceDir: null,
    log: logger,
    globalDir: home,
    promptCapabilities: { image: false },
  });
  try {
    const client = host.connect();
    const info = await client.createThread({
      agent: { source: 'custom', id: echo.id },
      prompt: 'Read these attachments',
      attachments: [
        { kind: 'file', path: '../nonce-refused-secret.pdf', name: 'nonce-refused-secret.pdf' },
        {
          kind: 'image',
          path: '/Downloads/nonce-inline-original.png',
          name: 'original.png',
          mimeType: 'image/png',
          data: 'AAAA',
        },
      ],
    });
    await waitFor(() =>
      expect(
        client
          .getThread(info.threadId)
          ?.events.some(
            (event) => event.kind === 'attachment_dropped' && event.reason === 'image-path-only',
          ),
      ).toBe(true),
    );
    const events = client.getThread(info.threadId)?.events ?? [];
    const model = buildThreadRenderModel(JSON.parse(JSON.stringify(events)), null);
    const notices = model.items.filter((item) => item.kind === 'notice');
    expect(notices).toHaveLength(2);
    expect(notices.map((item) => item.text)).toEqual(
      expect.arrayContaining([
        "This agent can't view images inline. The file path was sent.",
        "An attachment wasn't sent. Attach it again.",
      ]),
    );
    await waitFor(() =>
      expect(
        client
          .getThread(info.threadId)
          ?.events.some(
            (event) =>
              event.kind === 'session_update' &&
              event.update.sessionUpdate === 'agent_message_chunk',
          ),
      ).toBe(true),
    );
    const response = client
      .getThread(info.threadId)
      ?.events.find(
        (event) =>
          event.kind === 'session_update' && event.update.sessionUpdate === 'agent_message_chunk',
      );
    if (
      response?.kind !== 'session_update' ||
      response.update.sessionUpdate !== 'agent_message_chunk' ||
      response.update.content.type !== 'text'
    )
      throw new Error('No echo response');
    const blocks: unknown[] = JSON.parse(response.update.content.text);
    expect(blocks).toEqual([
      { type: 'text', text: expect.stringMatching(/^\/Downloads\/nonce-inline-original\.png\n\n/) },
    ]);
    expect(JSON.stringify(blocks)).toContain('Read these attachments');
    expect(JSON.stringify(blocks)).not.toContain('nonce-refused-secret');
    await logger.flushFileSink();
    const output = readFileSync(logsCurrentPath(home), 'utf8');
    expect(output).toContain('image-path-only');
    expect(output).toContain('dropped attachment parts');
    expect(output).not.toContain('nonce-inline-original');
    expect(output).not.toContain('nonce-refused-secret');
  } finally {
    await host.close();
    rmSync(home, { recursive: true, force: true });
  }
});
