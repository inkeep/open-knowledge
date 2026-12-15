import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, test } from 'vitest';
import {
  type RealAgentHost,
  type ScriptedAgent,
  startRealAgentHost,
} from './real-agent-host.test-helper';
import type { AgentThreadClient } from './thread-client';
import { buildThreadRenderModel, type RenderedItem } from './thread-event-model';

function signInFirstAgent(signedInMarker: string): ScriptedAgent {
  return {
    id: 'sign-in-first-agent',
    prompt: `
  const { existsSync } = await import('node:fs');
  if (!existsSync(${JSON.stringify(signedInMarker)})) {
    write({ jsonrpc: '2.0', id: msg.id, error: { code: -32000, message: 'Authentication required' } });
    return;
  }
  finish();
`,
  };
}

async function until(predicate: () => boolean, label: string, ms = 20_000): Promise<void> {
  const deadline = performance.now() + ms;
  while (!predicate()) {
    if (performance.now() > deadline) throw new Error(`timed out waiting for ${label}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

function userMessagesShown(client: AgentThreadClient, threadId: string): RenderedItem[] {
  const events = client.getThread(threadId)?.events ?? [];
  return buildThreadRenderModel(events, null).items.filter(
    (item) => item.kind === 'message' && item.role === 'user',
  );
}

let host: RealAgentHost | null = null;
const scratch: string[] = [];

afterEach(async () => {
  await host?.close();
  host = null;
  for (const dir of scratch.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe.skipIf(process.platform === 'win32')('a first message sent again after sign-in', () => {
  test('shows once in the chat built from what the server recorded', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'resend-after-sign-in-'));
    scratch.push(dir);
    const signedIn = join(dir, 'signed-in');
    const agent = signInFirstAgent(signedIn);
    host = await startRealAgentHost({ agents: [agent], brainSkillSourceDir: null });
    const client = host.connect();
    const info = await client.createThread({
      agent: { source: 'custom', id: agent.id },
      prompt: 'Help me migrate.',
    });
    const thread = () => client.getThread(info.threadId);
    const recorded = () =>
      (thread()?.events ?? []).filter((event) => event.kind === 'user_message');
    await until(
      () => thread()?.info.status === 'auth_required',
      'the first message to stop for sign-in',
    );

    writeFileSync(signedIn, '');
    expect((await client.retryThread(info.threadId)).status).toBe('ready');
    const [stranded] = userMessagesShown(client, info.threadId);
    if (stranded?.kind !== 'message' || stranded.role !== 'user' || stranded.seq === undefined) {
      throw new Error('the stopped message is not in the chat');
    }
    const receipt = await client.promptAndConfirm(
      info.threadId,
      stranded.text,
      undefined,
      undefined,
      stranded.seq,
    );
    expect(receipt.kind).toBe('accepted');
    await until(
      () =>
        recorded().length === 2 &&
        thread()?.events.at(-1)?.kind === 'status' &&
        thread()?.info.status === 'ready',
      'the message sent again to be answered',
    );

    expect(recorded()).toMatchObject([
      { content: 'Help me migrate.' },
      { content: 'Help me migrate.', resendOfSeq: stranded.seq },
    ]);
    expect(userMessagesShown(client, info.threadId)).toMatchObject([{ text: 'Help me migrate.' }]);
  }, 60_000);
});
