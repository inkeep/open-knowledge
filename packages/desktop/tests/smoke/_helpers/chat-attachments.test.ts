import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, test } from 'vitest';
import { z } from 'zod';
import { attachmentReceipts, seedAttachmentAgent } from './chat-attachments.test-helper';

describe('attachment smoke agent', () => {
  test('the seeded process handshakes and records actual session directories and prompt blocks', () => {
    const root = mkdtempSync(join(tmpdir(), 'ok-attachment-echo-'));
    try {
      const local = join(root, 'local');
      const fixtures = join(root, 'fixtures');
      const receiptPath = seedAttachmentAgent(local, fixtures);
      const registry = z
        .array(z.object({ command: z.string(), args: z.array(z.string()) }))
        .parse(JSON.parse(readFileSync(join(local, 'acp-agents.json'), 'utf8')));
      const agent = registry[0];
      if (!agent) throw new Error('The seeded registry contains no agent');
      const prompt = [
        { type: 'text', text: 'Original path: /outside/report.pdf' },
        { type: 'image', data: 'cGl4ZWxz', mimeType: 'image/png' },
      ];
      const directories = [join(root, 'uploads', 'draft')];
      const messages = [
        { id: 1, method: 'initialize', params: { protocolVersion: 1, clientCapabilities: {} } },
        {
          id: 2,
          method: 'session/new',
          params: { cwd: root, mcpServers: [], additionalDirectories: directories },
        },
        { id: 3, method: 'session/prompt', params: { sessionId: 'attachment-session', prompt } },
        {
          id: 4,
          method: 'session/resume',
          params: {
            sessionId: 'attachment-session',
            cwd: root,
            additionalDirectories: directories,
          },
        },
        {
          id: 5,
          method: 'session/load',
          params: {
            sessionId: 'attachment-session',
            cwd: root,
            additionalDirectories: directories,
          },
        },
      ];
      const run = spawnSync(agent.command, agent.args, {
        input:
          messages.map((message) => JSON.stringify({ jsonrpc: '2.0', ...message })).join('\n') +
          '\n',
        encoding: 'utf8',
        timeout: 10_000,
        env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
      });
      expect(run.error).toBeUndefined();
      expect(run.signal).toBeNull();
      expect(run.status).toBe(0);
      expect(run.stderr).toBe('');
      const outputs = run.stdout
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line));
      expect(outputs.find((message) => message.id === 1)?.result.agentCapabilities).toMatchObject({
        promptCapabilities: { image: true, embeddedContext: true },
        sessionCapabilities: { additionalDirectories: {}, resume: {} },
        loadSession: true,
      });
      expect(outputs.find((message) => message.id === 3)?.result).toEqual({
        stopReason: 'end_turn',
      });
      expect(
        outputs.find((message) => message.method === 'session/update')?.params.update.content.text,
      ).toBe('attachment-received');
      const receipts = attachmentReceipts(receiptPath);
      expect(receipts.map((row) => row.method)).toEqual([
        'session/new',
        'session/prompt',
        'session/resume',
        'session/load',
      ]);
      expect(receipts[0]?.params.additionalDirectories).toEqual(directories);
      expect(receipts[1]?.params.prompt).toEqual(prompt);
      expect(receipts[2]?.params.additionalDirectories).toEqual(directories);
      expect(receipts[3]?.params.additionalDirectories).toEqual(directories);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
