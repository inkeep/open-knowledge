import { join } from 'node:path';
import type { BackgroundHostStatus } from '@inkeep/openknowledge-core/desktop-bridge';
import { ControlError } from '@inkeep/openknowledge-core/server';
import type { SyncedItem, SyncedLocation } from '@inkeep/openknowledge-daemon/bindings';
import { afterEach, describe, expect, test, vi } from 'vitest';
import {
  createSyncedItemResolver,
  SYNCED_AGENT_CONNECT_WAIT_MS,
  SYNCED_LOCATION_ANSWER_WAIT_MS,
  type SyncedItemResolver,
} from './synced-item-resolver.ts';
import type { CloudWindowSpec } from './types.ts';

const BRAIN_A = 'https://cloud.example/projects/11111111-1111-4111-8111-111111111111';
const BRAIN_B = 'https://cloud.example/projects/22222222-2222-4222-8222-222222222222';
const FOLDER_A = join('/', 'Users', 'me', 'Documents', 'Notes');
const EDITOR_WINDOW = 7;

function spec(brainUrl: string): CloudWindowSpec {
  return {
    origin: 'https://cloud.example',
    projectId: brainUrl.split('/').at(-1) ?? '',
    projectUrl: brainUrl,
    issuer: 'https://cloud.example',
    projectName: 'Team notes',
  };
}

interface AgentFake {
  readonly asks: { projectUrl: string; item: SyncedItem }[];
  syncedLocation(brainUrl: string, item: SyncedItem): Promise<SyncedLocation>;
}

function agentAnswering(
  answer: (brainUrl: string, item: SyncedItem) => Promise<SyncedLocation>,
): AgentFake {
  const asks: AgentFake['asks'] = [];
  return {
    asks,
    syncedLocation(brainUrl, item) {
      asks.push({ projectUrl: brainUrl, item });
      return answer(brainUrl, item);
    },
  };
}

function hostAt(initial: BackgroundHostStatus) {
  let status = initial;
  const listeners = new Set<(status: BackgroundHostStatus) => void>();
  return {
    status: () => status,
    onStatus(listener: (status: BackgroundHostStatus) => void) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    set(next: BackgroundHostStatus) {
      status = next;
      for (const listener of listeners) listener(next);
    },
  };
}

const resolvers: SyncedItemResolver[] = [];

afterEach(() => {
  for (const resolver of resolvers.splice(0)) resolver.dispose();
});

function rig(
  agent: AgentFake,
  options: {
    readonly host?: ReturnType<typeof hostAt> | null;
    readonly windows?: ReadonlyMap<number, CloudWindowSpec>;
  } = {},
) {
  const windows = options.windows ?? new Map([[EDITOR_WINDOW, spec(BRAIN_A)]]);
  const host = options.host === undefined ? hostAt('running') : options.host;
  const warnings: { data: Record<string, unknown>; message: string }[] = [];
  const resolver = createSyncedItemResolver({
    windows: {
      cloudWindowSpec: (id) => (id === undefined ? null : (windows.get(id) ?? null)),
    },
    folderBindings: agent,
    backgroundHost: host,
    logger: {
      info: () => undefined,
      warn: (data, message) => {
        if (typeof data.event === 'string' && data.event.startsWith('cloud.synced-agent.')) return;
        warnings.push({ data, message });
      },
    },
  });
  resolvers.push(resolver);
  return { resolver, host, warnings };
}

describe('resolving a synced item for a cloud window', () => {
  test("a cloud window's document the agent synced resolves to the folder the agent reported and the path it names inside it", async () => {
    const agent = agentAnswering(async (brainUrl, item) =>
      brainUrl === BRAIN_A && item.kind === 'document'
        ? { kind: 'synced', folder: FOLDER_A, relPath: 'plans/Notes.mdx', entry: 'file' }
        : { kind: 'not-bound' },
    );
    const { resolver } = rig(agent);

    await expect(
      resolver.resolve(EDITOR_WINDOW, { kind: 'document', documentPath: 'plans/notes' }),
    ).resolves.toEqual({
      kind: 'synced',
      folder: FOLDER_A,
      relPath: 'plans/Notes.mdx',
      entry: 'file',
    });
  });

  test('a sender that is not a cloud window is refused and the agent is not asked', async () => {
    const agent = agentAnswering(async () => ({
      kind: 'synced',
      folder: FOLDER_A,
      relPath: 'Notes.md',
      entry: 'file',
    }));
    const { resolver } = rig(agent);

    await expect(resolver.resolve(99, { kind: 'root' })).resolves.toEqual({
      kind: 'refused',
      reason: 'not-cloud-window',
    });
    expect(agent.asks).toEqual([]);
  });

  test("the folder root resolves to the folder itself, and the agent's refusals become the matching typed refusals", async () => {
    const answers = new Map<string, SyncedLocation>([
      ['root', { kind: 'synced', folder: FOLDER_A, relPath: '', entry: 'folder' }],
      ['unbound', { kind: 'not-bound' }],
      ['held', { kind: 'not-in-folder' }],
      ['moved', { kind: 'folder-missing' }],
      ['odd', { kind: 'invalid-item' }],
      ['slow', { kind: 'unanswered', reason: 'busy' }],
      ['broken', { kind: 'unanswered', reason: 'error' }],
    ]);
    const agent = agentAnswering(async (_brainUrl, item) => {
      const key = item.kind === 'document' ? item.documentPath : item.kind;
      return answers.get(key) ?? { kind: 'not-bound' };
    });
    const { resolver } = rig(agent);
    const document = (documentPath: string): SyncedItem => ({ kind: 'document', documentPath });

    await expect(resolver.resolve(EDITOR_WINDOW, { kind: 'root' })).resolves.toEqual({
      kind: 'synced',
      folder: FOLDER_A,
      relPath: '',
      entry: 'folder',
    });
    await expect(resolver.resolve(EDITOR_WINDOW, document('unbound'))).resolves.toEqual({
      kind: 'refused',
      reason: 'not-bound',
    });
    await expect(resolver.resolve(EDITOR_WINDOW, document('held'))).resolves.toEqual({
      kind: 'refused',
      reason: 'not-in-folder',
    });
    await expect(resolver.resolve(EDITOR_WINDOW, document('moved'))).resolves.toEqual({
      kind: 'refused',
      reason: 'folder-missing',
    });
    await expect(resolver.resolve(EDITOR_WINDOW, document('odd'))).resolves.toEqual({
      kind: 'refused',
      reason: 'invalid-item',
    });
    await expect(resolver.resolve(EDITOR_WINDOW, document('slow'))).resolves.toEqual({
      kind: 'refused',
      reason: 'busy',
    });
    await expect(resolver.resolve(EDITOR_WINDOW, document('broken'))).resolves.toEqual({
      kind: 'refused',
      reason: 'error',
    });
  });

  test('a disk error while the agent looks the item up refuses as a disk failure, and the agent is still asked next time', async () => {
    const agent = agentAnswering(async () => ({ kind: 'disk-error' }) as SyncedLocation);
    const { resolver, warnings } = rig(agent);
    const item: SyncedItem = { kind: 'asset', relPath: 'locked/shot.png' };

    await expect(resolver.resolve(EDITOR_WINDOW, item)).resolves.toEqual({
      kind: 'refused',
      reason: 'disk',
    });
    expect(resolver.agentAnswers()).toBe(true);
    await expect(resolver.resolve(EDITOR_WINDOW, item)).resolves.toEqual({
      kind: 'refused',
      reason: 'disk',
    });
    expect(agent.asks).toHaveLength(2);
    expect(warnings).toEqual([]);
  });

  test('an answer this app does not know, as from a newer background host, refuses as a failure rather than acting or calling the item absent', async () => {
    const agent = agentAnswering(
      async () => ({ kind: 'quarantined', folder: FOLDER_A }) as unknown as SyncedLocation,
    );
    const { resolver, warnings } = rig(agent);

    await expect(
      resolver.resolve(EDITOR_WINDOW, { kind: 'asset', relPath: 'shot.png' }),
    ).resolves.toEqual({ kind: 'refused', reason: 'error' });
    expect(warnings).toEqual([
      { data: { answerKind: 'quarantined' }, message: 'synced item answer unreadable' },
    ]);
  });

  test('each window is served for its own brain, a cloud note window included', async () => {
    const NOTE_WINDOW = 12;
    const FOLDER_B = join('/', 'Users', 'me', 'Work');
    const agent = agentAnswering(async (brainUrl) => {
      if (brainUrl === BRAIN_A)
        return { kind: 'synced', folder: FOLDER_A, relPath: 'a.md', entry: 'file' };
      if (brainUrl === BRAIN_B)
        return { kind: 'synced', folder: FOLDER_B, relPath: 'b.md', entry: 'file' };
      return { kind: 'not-bound' };
    });
    const { resolver } = rig(agent, {
      windows: new Map([
        [EDITOR_WINDOW, spec(BRAIN_A)],
        [NOTE_WINDOW, spec(BRAIN_B)],
      ]),
    });
    const item: SyncedItem = { kind: 'document', documentPath: 'x' };

    await expect(resolver.resolve(NOTE_WINDOW, item)).resolves.toMatchObject({
      folder: FOLDER_B,
      relPath: 'b.md',
    });
    await expect(resolver.resolve(EDITOR_WINDOW, item)).resolves.toMatchObject({
      folder: FOLDER_A,
      relPath: 'a.md',
    });
  });
});

describe('resolving while the sync agent is not running', () => {
  const syncedEverywhere = () =>
    agentAnswering(async () => ({
      kind: 'synced',
      folder: FOLDER_A,
      relPath: 'Notes.md',
      entry: 'file',
    }));

  test.each(['connecting', 'could-not-start', 'newer-host', 'unverified'] as const)(
    'a background host that is %s refuses as not running without asking the agent',
    async (status) => {
      const agent = syncedEverywhere();
      const { resolver } = rig(agent, { host: hostAt(status) });

      await expect(
        resolver.resolve(EDITOR_WINDOW, { kind: 'document', documentPath: 'notes' }),
      ).resolves.toEqual({ kind: 'refused', reason: 'not-running' });
      expect(agent.asks).toEqual([]);
    },
  );

  test('an app with no background host at all refuses as not running without asking', async () => {
    const agent = syncedEverywhere();
    const { resolver } = rig(agent, { host: null });

    await expect(resolver.resolve(EDITOR_WINDOW, { kind: 'root' })).resolves.toEqual({
      kind: 'refused',
      reason: 'not-running',
    });
    expect(agent.asks).toEqual([]);
  });

  test('a relay that rejects because the background host stopped while it was asked refuses as not running', async () => {
    const host = hostAt('running');
    const agent = agentAnswering(async () => {
      host.set('could-not-start');
      throw new ControlError('failed', 'Control socket closed.');
    });
    const { resolver, warnings } = rig(agent, { host });

    await expect(
      resolver.resolve(EDITOR_WINDOW, { kind: 'document', documentPath: 'notes' }),
    ).resolves.toEqual({ kind: 'refused', reason: 'not-running' });
    expect(warnings).toEqual([{ data: { code: 'failed' }, message: 'synced item query failed' }]);
  });

  test.each([
    ['ECONNRESET', 'read'],
    ['EPIPE', 'write'],
  ])(
    'a relay that rejects with the control socket error %s before the host reports the connection closed refuses as not running and logs the error code',
    async (code, syscall) => {
      const host = hostAt('running');
      const agent = agentAnswering(async () => {
        throw Object.assign(new Error(`${syscall} ${code}`), { code, syscall });
      });
      const { resolver, warnings } = rig(agent, { host });

      await expect(
        resolver.resolve(EDITOR_WINDOW, { kind: 'document', documentPath: 'notes' }),
      ).resolves.toEqual({ kind: 'refused', reason: 'not-running' });
      expect(host.status()).toBe('running');
      expect(warnings).toEqual([
        { data: { code: 'connection-ended', errCode: code }, message: 'synced item query failed' },
      ]);
    },
  );

  test.each([
    [
      'the relay rejected with an error that is not a control error',
      'error',
      new TypeError('fetch failed'),
      { code: 'error', errName: 'TypeError' },
    ],
    [
      'the call failed on a running connection',
      'error',
      new ControlError('failed', 'Control socket did not answer.'),
      { code: 'failed' },
    ],
    [
      'the background host was busy',
      'busy',
      new ControlError('busy', 'The background process is busy.'),
      { code: 'busy' },
    ],
  ] as const)(
    'a relay that rejects because %s while the background host runs refuses as %s, logs only bounded facts about the failure, and the next choice asks again',
    async (_, reason, error, logged) => {
      let calls = 0;
      const agent = agentAnswering(async () => {
        calls++;
        if (calls === 1) throw error;
        return { kind: 'synced', folder: FOLDER_A, relPath: 'Notes.md', entry: 'file' };
      });
      const { resolver, warnings } = rig(agent);
      const item: SyncedItem = { kind: 'document', documentPath: 'notes' };

      await expect(resolver.resolve(EDITOR_WINDOW, item)).resolves.toEqual({
        kind: 'refused',
        reason,
      });
      expect(warnings).toEqual([{ data: logged, message: 'synced item query failed' }]);
      expect(resolver.agentAnswers()).toBe(true);
      await expect(resolver.resolve(EDITOR_WINDOW, item)).resolves.toMatchObject({
        kind: 'synced',
      });
      expect(agent.asks).toHaveLength(2);
    },
  );

  test('an older background host that does not relay the query is not running until its connection changes, and the app can read that', async () => {
    let relayed = false;
    const agent = agentAnswering(async () => {
      if (!relayed) throw new ControlError('unsupported', 'Method syncedLocation is not relayed.');
      return { kind: 'synced', folder: FOLDER_A, relPath: 'Notes.md', entry: 'file' };
    });
    const { resolver, host } = rig(agent);
    const item: SyncedItem = { kind: 'document', documentPath: 'notes' };
    if (host === null) throw new Error('rig without a host');

    await expect(resolver.resolve(EDITOR_WINDOW, item)).resolves.toEqual({
      kind: 'refused',
      reason: 'not-running',
    });
    expect(resolver.agentAnswers()).toBe(false);
    await expect(resolver.resolve(EDITOR_WINDOW, item)).resolves.toEqual({
      kind: 'refused',
      reason: 'not-running',
    });
    expect(agent.asks).toHaveLength(1);

    relayed = true;
    host.set('could-not-start');
    host.set('running');
    expect(resolver.agentAnswers()).toBe(true);
    await expect(resolver.resolve(EDITOR_WINDOW, item)).resolves.toMatchObject({
      kind: 'synced',
    });
    expect(agent.asks).toHaveLength(2);
  });

  test('an unsupported reply that lands after the connection changed is not remembered for the new connection', async () => {
    let reject: (error: Error) => void = () => undefined;
    const agent = agentAnswering(() => {
      const { promise, reject: fail } = Promise.withResolvers<SyncedLocation>();
      reject = fail;
      return promise;
    });
    const { resolver, host } = rig(agent);
    if (host === null) throw new Error('rig without a host');

    const pending = resolver.resolve(EDITOR_WINDOW, { kind: 'root' });
    await expect.poll(() => agent.asks.length).toBe(1);
    host.set('could-not-start');
    host.set('running');
    reject(new ControlError('unsupported', 'Method syncedLocation is not relayed.'));

    await expect(pending).resolves.toEqual({ kind: 'refused', reason: 'not-running' });
    expect(resolver.agentAnswers()).toBe(true);
  });
});

test('an unsupported reply to a query asked before a reconnect leaves a newer connection marked as not relaying the query', async () => {
  let rejectFirst: (error: Error) => void = () => undefined;
  const agent = agentAnswering(() => {
    if (agent.asks.length === 1) {
      const { promise, reject } = Promise.withResolvers<SyncedLocation>();
      rejectFirst = reject;
      return promise;
    }
    return Promise.reject(new ControlError('unsupported', 'Method syncedLocation is not relayed.'));
  });
  const { resolver, host } = rig(agent);
  if (host === null) throw new Error('rig without a host');
  const unsupported = new ControlError('unsupported', 'Method syncedLocation is not relayed.');

  const earlier = resolver.resolve(EDITOR_WINDOW, { kind: 'root' });
  await expect.poll(() => agent.asks.length).toBe(1);
  host.set('could-not-start');
  host.set('running');
  await expect(resolver.resolve(EDITOR_WINDOW, { kind: 'root' })).resolves.toEqual({
    kind: 'refused',
    reason: 'not-running',
  });
  expect(resolver.agentAnswers()).toBe(false);

  rejectFirst(unsupported);
  await expect(earlier).resolves.toEqual({ kind: 'refused', reason: 'not-running' });
  expect(resolver.agentAnswers()).toBe(false);
  await expect(resolver.resolve(EDITOR_WINDOW, { kind: 'root' })).resolves.toEqual({
    kind: 'refused',
    reason: 'not-running',
  });
  expect(agent.asks).toHaveLength(2);
});

describe('resolving while the background host does not answer', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  function agentHoldingFirstAsk() {
    let rejectFirst: (error: Error) => void = () => undefined;
    const agent = agentAnswering(() => {
      if (agent.asks.length === 1) {
        const { promise, reject } = Promise.withResolvers<SyncedLocation>();
        rejectFirst = reject;
        return promise;
      }
      return Promise.resolve({
        kind: 'synced',
        folder: FOLDER_A,
        relPath: 'Notes.md',
        entry: 'file',
      });
    });
    return { agent, rejectFirst: (error: Error) => rejectFirst(error) };
  }

  test('a running background host that never answers refuses as busy once the answer wait ends, without latching it as not running, and its late failure changes nothing', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const { agent, rejectFirst } = agentHoldingFirstAsk();
    const { resolver, warnings } = rig(agent);
    const item: SyncedItem = { kind: 'document', documentPath: 'notes' };

    let settled: unknown = 'pending';
    void resolver.resolve(EDITOR_WINDOW, item).then((resolution) => {
      settled = resolution;
    });
    expect(agent.asks).toHaveLength(1);
    expect(vi.getTimerCount()).toBe(1);

    await vi.advanceTimersByTimeAsync(SYNCED_LOCATION_ANSWER_WAIT_MS - 1);
    expect(settled).toBe('pending');

    await vi.advanceTimersByTimeAsync(1);
    expect(settled).toEqual({ kind: 'refused', reason: 'busy' });
    expect(warnings).toEqual([
      {
        data: { code: 'answer-wait-expired', waitMs: SYNCED_LOCATION_ANSWER_WAIT_MS },
        message: 'synced item query failed',
      },
    ]);
    expect(resolver.agentAnswers()).toBe(true);

    rejectFirst(new ControlError('unsupported', 'Method syncedLocation is not relayed.'));
    await vi.advanceTimersByTimeAsync(0);
    expect(resolver.agentAnswers()).toBe(true);
    expect(warnings).toHaveLength(1);

    await expect(resolver.resolve(EDITOR_WINDOW, item)).resolves.toMatchObject({
      kind: 'synced',
    });
    expect(agent.asks).toHaveLength(2);
    expect(vi.getTimerCount()).toBe(0);
  });

  test('a background host that stops answering and leaves the running state while asked refuses as not running once the answer wait ends', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const { agent } = agentHoldingFirstAsk();
    const { resolver, host } = rig(agent);
    if (host === null) throw new Error('rig without a host');

    const pending = resolver.resolve(EDITOR_WINDOW, { kind: 'root' });
    expect(agent.asks).toHaveLength(1);
    expect(vi.getTimerCount()).toBe(1);
    host.set('connecting');

    await vi.advanceTimersByTimeAsync(SYNCED_LOCATION_ANSWER_WAIT_MS);
    await expect(pending).resolves.toEqual({ kind: 'refused', reason: 'not-running' });
  });
});

describe('locating a handed file around the background host connecting', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  const NOTES: SyncedItem = { kind: 'document', documentPath: 'notes' };
  const SYNCED_NOTES = {
    kind: 'synced',
    folder: FOLDER_A,
    relPath: 'Notes.md',
    entry: 'file',
  } as const satisfies SyncedLocation;

  function locateNotes(host: ReturnType<typeof hostAt>) {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const agent = agentAnswering(async () => SYNCED_NOTES);
    const { resolver } = rig(agent, { host });
    const located: { settled: unknown } = { settled: 'pending' };
    void resolver.locate(BRAIN_A, NOTES).then((resolution) => {
      located.settled = resolution;
    });
    return { agent, located };
  }

  test('a host that finishes connecting is asked as soon as it answers, before the connection wait would end, and its answer stands', async () => {
    const host = hostAt('connecting');
    const { agent, located } = locateNotes(host);
    expect(vi.getTimerCount()).toBe(1);
    expect(agent.asks).toEqual([]);

    host.set('running');
    await vi.advanceTimersByTimeAsync(SYNCED_AGENT_CONNECT_WAIT_MS - 1);

    expect(located.settled).toEqual(SYNCED_NOTES);
    expect(agent.asks).toEqual([{ projectUrl: BRAIN_A, item: NOTES }]);
    expect(vi.getTimerCount()).toBe(0);
  });

  test('a host that stops instead of connecting refuses as not running as soon as it stops, without asking', async () => {
    const host = hostAt('connecting');
    const { agent, located } = locateNotes(host);
    expect(vi.getTimerCount()).toBe(1);

    host.set('could-not-start');
    await vi.advanceTimersByTimeAsync(SYNCED_AGENT_CONNECT_WAIT_MS - 1);

    expect(located.settled).toEqual({ kind: 'refused', reason: 'not-running' });
    expect(agent.asks).toEqual([]);
    expect(vi.getTimerCount()).toBe(0);
  });

  test('a host that is still connecting when the connection wait ends refuses as not running at that bound, without asking', async () => {
    const { agent, located } = locateNotes(hostAt('connecting'));
    expect(vi.getTimerCount()).toBe(1);

    await vi.advanceTimersByTimeAsync(SYNCED_AGENT_CONNECT_WAIT_MS - 1);
    expect(located.settled).toBe('pending');

    await vi.advanceTimersByTimeAsync(1);
    expect(located.settled).toEqual({ kind: 'refused', reason: 'not-running' });
    expect(agent.asks).toEqual([]);
  });

  test.each([
    ['running', SYNCED_NOTES, 1],
    ['could-not-start', { kind: 'refused', reason: 'not-running' }, 0],
  ] as const)(
    'a host that is %s when the file is handed over answers without waiting for a connection',
    async (status, expected, asks) => {
      const { agent, located } = locateNotes(hostAt(status));

      await vi.advanceTimersByTimeAsync(SYNCED_AGENT_CONNECT_WAIT_MS - 1);

      expect(located.settled).toEqual(expected);
      expect(agent.asks).toHaveLength(asks);
    },
  );
});
