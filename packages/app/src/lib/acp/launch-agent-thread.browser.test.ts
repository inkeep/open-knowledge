import { parseDeviceBrainId } from '@inkeep/openknowledge-core/names';
import type { JSONContent } from '@tiptap/core';
import { afterEach, expect, onTestFinished, test, vi } from 'vitest';
import { getBrainScope, switchBrainScope } from '@/lib/brain-scope';
import { enterListedBrain } from '@/lib/shown-brain-listing.test-helper';
import { launchAgentThread } from './launch-agent-thread';
import {
  adoptDraftLeftInUnsentChat,
  saveStoredThreadDraft,
  threadDraftPlace,
} from './thread-draft-storage';
import { isFirstMessageHeld } from './unsent-first-message';

const host = vi.hoisted(() => ({
  launches: [] as Array<{ resolve: (info: { threadId: string }) => void }>,
}));

vi.mock('@/lib/acp/thread-client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/acp/thread-client')>()),
  getAgentThreadClient: () => ({
    createThread: (_params: unknown, onCreated?: (info: { threadId: string }) => void) => {
      const launch = Promise.withResolvers<{ threadId: string }>();
      host.launches.push({
        resolve: (info) => {
          onCreated?.(info);
          launch.resolve(info);
        },
      });
      return launch.promise;
    },
    getThread: () => null,
    subscribe: () => () => {},
  }),
}));

afterEach(() => {
  host.launches.length = 0;
  switchBrainScope({ brainPath: null });
});

function enterNewBrain(name: string): void {
  const brainId = parseDeviceBrainId(crypto.randomUUID()) ?? expect.unreachable('the id parses');
  enterListedBrain({
    brain: { host: 'device', brainId },
    server: 'http://127.0.0.1:4310',
    name,
    folder: null,
  });
  onTestFinished(() => {
    for (const key of Object.keys(localStorage))
      if (key.includes(brainId)) localStorage.removeItem(key);
  });
}

function draft(text: string): JSONContent {
  return { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text }] }] };
}

test("a chat that starts after its brain was left keeps the shown brain's unsent draft for that brain's next chat", async () => {
  enterNewBrain('Atlas');
  const launched = launchAgentThread({ agent: { source: 'registry', id: 'claude-acp' } });
  const launch = host.launches.at(-1) ?? expect.unreachable('the launch asked for a chat');

  switchBrainScope(getBrainScope());
  enterNewBrain('Borealis');
  const left = threadDraftPlace('borealis-unsent-chat') ?? expect.unreachable('a brain is shown');
  saveStoredThreadDraft(left, draft('kept for Borealis'), { leftInUnsentChat: true });

  launch.resolve({ threadId: 'atlas-new-chat' });
  await expect(launched).resolves.toBe('started');

  expect(adoptDraftLeftInUnsentChat('borealis-next-chat')).toEqual(draft('kept for Borealis'));
});

test('a chat keeps the message it was started with only while its brain is shown', async () => {
  enterNewBrain('Atlas');
  const kept = launchAgentThread({
    agent: { source: 'registry', id: 'claude-acp' },
    prompt: 'Summarize the notes',
  });
  (host.launches.at(-1) ?? expect.unreachable('the launch asked for a chat')).resolve({
    threadId: 'atlas-chat',
  });
  await expect(kept).resolves.toBe('started');
  expect(isFirstMessageHeld('atlas-chat')).toBe(true);

  const left = launchAgentThread({
    agent: { source: 'registry', id: 'claude-acp' },
    prompt: 'Draft the summary',
  });
  const launch = host.launches.at(-1) ?? expect.unreachable('the launch asked for a chat');
  switchBrainScope(getBrainScope());
  enterNewBrain('Borealis');
  launch.resolve({ threadId: 'atlas-later-chat' });
  await expect(left).resolves.toBe('started');

  expect(isFirstMessageHeld('atlas-later-chat')).toBe(false);
});
