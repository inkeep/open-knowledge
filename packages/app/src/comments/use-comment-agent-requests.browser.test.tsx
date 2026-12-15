import type { ThreadInfo } from '@inkeep/openknowledge-core/acp/thread-protocol';
import { parseDeviceBrainId } from '@inkeep/openknowledge-core/names';
import { act, renderHook } from '@testing-library/react';
import { expect, onTestFinished, test } from 'vitest';
import { getAgentThreadClient } from '@/lib/acp/thread-client';
import { enterBrain, switchBrainScope } from '@/lib/brain-scope';
import { claimCommentAgentLaunch, recordCommentAgentChat } from './comment-agent-launches';
import { useCommentAgentRequests } from './use-comment-agent-requests';

test('a mounted comment listener follows the shown brain and its chat updates', async () => {
  const show = (id: string) => {
    const brainId = parseDeviceBrainId(id) ?? expect.unreachable();
    switchBrainScope({ brainPath: `/this-device/${brainId}` });
    enterBrain({ brain: { host: 'device', brainId }, server: 'http://127.0.0.1:4321' });
  };
  const seed = async (id: string) => {
    const threadId = crypto.randomUUID();
    const row = { threadId, requestMessageId: crypto.randomUUID(), agentId: 'held' };
    await claimCommentAgentLaunch(row);
    await recordCommentAgentChat(row, { chatId: id, sinceSeq: -1 });
    const info: ThreadInfo = {
      threadId: id,
      agent: { source: 'custom', id: 'held', name: 'Held' },
      title: id,
      status: 'running',
      createdAt: 1,
      lastActivityAt: 1,
      lastSeq: -1,
    };
    getAgentThreadClient().receiveServerFrame(JSON.stringify({ op: 'threads', threads: [info] }));
    return info;
  };
  const p = '588e5d17-b174-4c99-a633-333e93532dc0';
  const q = 'ab8bb5a9-6e4e-452f-9b52-d7962ad7f3da';
  onTestFinished(() => switchBrainScope({ brainPath: null }));
  show(q);
  const second = await seed('second-chat');
  show(p);
  const first = await seed('first-chat');
  const viewer = renderHook(() => useCommentAgentRequests(true));
  onTestFinished(() => viewer.unmount());
  const displayed = () => viewer.result.current.map(({ chatId, state }) => [chatId, state]);
  await expect.poll(displayed).toContainEqual([first.threadId, 'working']);
  act(() => show(q));
  await expect.poll(displayed).toContainEqual([second.threadId, 'working']);
  expect(displayed()).not.toContainEqual([first.threadId, 'working']);
  act(() =>
    getAgentThreadClient().receiveServerFrame(
      JSON.stringify({ op: 'info', info: { ...second, status: 'awaiting_permission' } }),
    ),
  );
  expect(displayed()).toContainEqual([second.threadId, 'needs-you']);
});
