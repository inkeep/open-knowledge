import type { ResolvedNewChatSettings } from '@inkeep/openknowledge-core/acp/new-chat-settings';
import { describe, expect, test, vi } from 'vitest';
import type { AgentThreadLaunchDetail } from '@/components/handoff/thread-launch-events';
import type { ChatAgentRef } from './new-chat-draft';
import { createThreadLaunchQueue, type ThreadLaunchIntent } from './thread-launch-queue';

function launch(
  prompt: string,
  onSettled?: AgentThreadLaunchDetail['onSettled'],
  agent: ChatAgentRef | null = { source: 'registry', id: 'acme-agent' },
): AgentThreadLaunchDetail {
  return {
    agent,
    prompt,
    documentPath: null,
    titleHint: null,
    attachments: null,
    ...(onSettled === undefined ? {} : { onSettled }),
  };
}

const noHeldSettings = (): ResolvedNewChatSettings => ({ configOptions: {} });

describe('thread launch queue', () => {
  test('hands out launches one at a time in the order sent, each after the one before it was settled', () => {
    const queue = createThreadLaunchQueue(noHeldSettings);
    queue.add(launch('first'));
    queue.add(launch('second'));
    queue.add(launch('third'));

    const handedOut: Array<string | null | undefined> = [];
    for (let turn = 0; turn < 3; turn += 1) {
      const intent = queue.current();
      handedOut.push(intent?.prompt);
      expect(queue.current()).toBe(intent);
      intent?.onSettled?.(true);
    }

    expect(handedOut).toEqual(['first', 'second', 'third']);
    expect(queue.current()).toBeNull();
  });

  test('stamps a launch once, when it arrives, and keeps a stamp its sender took', async () => {
    let clock = 100;
    const settings = Promise.withResolvers<ResolvedNewChatSettings>();
    const queue = createThreadLaunchQueue(
      () => settings.promise,
      () => clock,
    );

    queue.add(launch('typed'));
    clock = 900;
    expect(queue.current()).toMatchObject({ settingsPending: true, clickedAt: 100 });
    settings.resolve({ configOptions: {} });
    await settings.promise;
    expect(queue.current()).toMatchObject({ settingsPending: false, clickedAt: 100 });

    queue.current()?.onSettled?.(true);
    queue.add({ ...launch('stamped by its composer'), clickedAt: 40 });
    expect(queue.current()?.clickedAt).toBe(40);
  });

  test('gives every launch its own nonce', () => {
    const queue = createThreadLaunchQueue(noHeldSettings);
    queue.add(launch('first'));
    queue.add(launch('second'));
    const first = queue.current();
    first?.onSettled?.(true);
    const second = queue.current();

    expect(first?.nonce).not.toBe(second?.nonce);
  });

  test('passes a later outcome of the same launch on to its sender, and moves on only for the first one', () => {
    const queue = createThreadLaunchQueue(noHeldSettings);
    const first = vi.fn();
    const second = vi.fn();
    queue.add(launch('first', first));
    queue.add(launch('second', second));

    const failedThenRetried = queue.current();
    failedThenRetried?.onSettled?.(false, 'Agent refused the chat.');
    const next = queue.current();
    failedThenRetried?.onSettled?.(true);

    expect(first.mock.calls).toEqual([
      [false, 'Agent refused the chat.'],
      [true, undefined],
    ]);
    expect(next?.prompt).toBe('second');
    expect(queue.current()).toBe(next);
    expect(second).not.toHaveBeenCalled();
  });

  test('moves on to the next launch even when a sender throws on its outcome', () => {
    const queue = createThreadLaunchQueue(noHeldSettings);
    queue.add(
      launch('first', () => {
        throw new Error('sender failed');
      }),
    );
    queue.add(launch('second'));

    expect(() => queue.current()?.onSettled?.(true)).toThrow('sender failed');

    expect(queue.current()?.prompt).toBe('second');
  });

  test('tells a subscriber each time the launch to handle changes, and stops after it unsubscribes', () => {
    const queue = createThreadLaunchQueue(noHeldSettings);
    const seen: Array<string | null> = [];
    const unsubscribe = queue.subscribe(() => seen.push(queue.current()?.prompt ?? null));

    queue.add(launch('first'));
    queue.add(launch('second'));
    queue.current()?.onSettled?.(true);
    unsubscribe();
    queue.current()?.onSettled?.(true);

    expect(seen).toEqual(['first', 'second']);
  });

  test('a launch that waits for an agent choice lets a later launch go first, and comes back when nothing else is left', () => {
    const queue = createThreadLaunchQueue(noHeldSettings);
    queue.add(launch('needs an agent', undefined, null));
    queue.add(launch('names its agent'));
    const waiting = queue.current();
    expect(waiting?.prompt).toBe('needs an agent');

    waiting?.park?.();
    expect(queue.current()?.prompt).toBe('names its agent');
    queue.current()?.onSettled?.(true);

    expect(queue.current()).toBe(waiting);
    waiting?.park?.();
    expect(queue.current()).toBe(waiting);
    waiting?.onSettled?.(true);
    expect(queue.current()).toBeNull();
  });

  test('two launches that both wait for an agent choice start in the order sent once one is chosen', () => {
    const queue = createThreadLaunchQueue(noHeldSettings);
    queue.add(launch('first without agent', undefined, null));
    queue.current()?.park?.();
    queue.add(launch('second without agent', undefined, null));
    expect(queue.current()?.prompt).toBe('second without agent');
    queue.current()?.park?.();

    const started: Array<string | null | undefined> = [];
    for (let turn = 0; turn < 2; turn += 1) {
      const intent = queue.current();
      started.push(intent?.prompt);
      intent?.begin?.();
      intent?.onSettled?.(true);
    }

    expect(started).toEqual(['first without agent', 'second without agent']);
    expect(queue.current()).toBeNull();
  });

  test('a launch keeps the new chat settings held when it was sent, not the ones held when its turn comes', () => {
    const held = new Map<string, ResolvedNewChatSettings>([
      ['acme-agent', { configOptions: { model: 'small' } }],
    ]);
    const queue = createThreadLaunchQueue((agentId) => held.get(agentId) ?? { configOptions: {} });
    queue.add(launch('first'));
    queue.add(launch('second'));
    held.set('acme-agent', { configOptions: { model: 'large' } });

    queue.current()?.onSettled?.(true);

    expect(queue.current()).toMatchObject({
      prompt: 'second',
      newChatSettings: { configOptions: { model: 'small' } },
    });
  });

  test('a launch whose settings are not held takes what the read started at send returns, and a change after that read does not reach it', async () => {
    let saved: ResolvedNewChatSettings = { configOptions: { model: 'small' } };
    const queue = createThreadLaunchQueue(async () => saved);
    queue.add(launch('first'));
    queue.add(launch('second'));
    saved = { configOptions: { model: 'large' } };
    await vi.waitFor(() =>
      expect(queue.current()).toMatchObject({ prompt: 'first', settingsPending: false }),
    );

    queue.current()?.onSettled?.(true);

    expect(queue.current()).toMatchObject({
      prompt: 'second',
      settingsPending: false,
      newChatSettings: { configOptions: { model: 'small' } },
    });
  });

  test('a launch is handed out from the start as waiting for its settings, keeps its place, and is handed out again with them', async () => {
    const settingsRead = Promise.withResolvers<ResolvedNewChatSettings>();
    const queue = createThreadLaunchQueue((agentId) =>
      agentId === 'slow-settings' ? settingsRead.promise : { configOptions: {} },
    );
    queue.add(launch('first', undefined, { source: 'registry', id: 'slow-settings' }));
    queue.add(launch('second'));
    const waiting = queue.current();
    expect(waiting).toMatchObject({ prompt: 'first', settingsPending: true });
    const seenByTheSubscriber: Array<ThreadLaunchIntent | null> = [];
    queue.subscribe(() => seenByTheSubscriber.push(queue.current()));

    settingsRead.resolve({ configOptions: { model: 'small' } });

    await vi.waitFor(() => expect(seenByTheSubscriber).toHaveLength(1));
    expect(seenByTheSubscriber[0]).toMatchObject({
      prompt: 'first',
      nonce: waiting?.nonce,
      settingsPending: false,
      newChatSettings: { configOptions: { model: 'small' } },
    });
    queue.current()?.onSettled?.(true);
    expect(queue.current()?.prompt).toBe('second');
  });

  test('a launch whose settings cannot be read stops waiting and is handed out with none', async () => {
    const queue = createThreadLaunchQueue(() => Promise.reject(new Error('settings unread')));
    queue.add(launch('first'));
    expect(queue.current()).toMatchObject({ prompt: 'first', settingsPending: true });
    const seenByTheSubscriber: Array<ThreadLaunchIntent | null> = [];
    queue.subscribe(() => seenByTheSubscriber.push(queue.current()));

    await vi.waitFor(() => expect(seenByTheSubscriber).toHaveLength(1));

    expect(seenByTheSubscriber[0]).toMatchObject({ prompt: 'first', settingsPending: false });
    expect(seenByTheSubscriber[0]?.newChatSettings).toBeUndefined();
  });

  test('settings that a launch carries itself are used, and the held ones are not read', () => {
    const readHeld = vi.fn(() => ({ configOptions: { model: 'held' } }));
    const queue = createThreadLaunchQueue(readHeld);
    queue.add({ ...launch('forwarded'), newChatSettings: { configOptions: { model: 'sent' } } });

    expect(queue.current()?.newChatSettings).toEqual({ configOptions: { model: 'sent' } });
    expect(readHeld).not.toHaveBeenCalled();
  });

  test('a launch that waited for an agent and then began stays the one to handle until its first outcome', () => {
    const queue = createThreadLaunchQueue(noHeldSettings);
    queue.add(launch('waited for an agent', undefined, null));
    const resumed = queue.current();
    resumed?.park?.();

    resumed?.begin?.();
    queue.add(launch('sent while the first one starts'));

    expect(queue.current()).toBe(resumed);
    resumed?.onSettled?.(true);
    expect(queue.current()?.prompt).toBe('sent while the first one starts');
  });
});
