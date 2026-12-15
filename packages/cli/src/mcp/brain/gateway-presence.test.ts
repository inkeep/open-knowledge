import { spawn } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as wait } from 'node:timers/promises';
import { formatStartErrorMarker } from '@inkeep/openknowledge-core';
import type { LocalBrainEntry } from '@inkeep/openknowledge-local-brain';
import {
  acquireServerLock,
  markServerLockDraining,
  readServerLock,
  releaseServerLock,
  updateServerLockPort,
} from '@inkeep/openknowledge-server';
import type { ForwardedAgentIdentity } from '@inkeep/openknowledge-server/brain-forwarding';
import { loadFederatedTools, loadGatewayFetch } from '@inkeep/openknowledge-server/brain-mcp';
import { expect, test, vi } from 'vitest';
import { BROADCASTER_EVICTION_MS } from '../../../../server/src/agent-presence.ts';
import { KEEPALIVE_PRESENCE_REFRESH_MS } from '../../../../server/src/collaboration-host.ts';
import { createHolderStop } from '../../background-host/children/brain-server-operation.ts';
import { createBrainSupervisor } from '../../background-host/children/supervisor.ts';
import { BRAIN_KEEPALIVE_TTL_MS, START_BRAIN_CONVERTED_EXIT_CODE } from '../../constants.ts';
import { BRAIN_CONVERTED_ERROR_NAME } from './brain-error-names.ts';
import { createGatewayBrains } from './gateway-brains.ts';
import { createLocalBrains } from './local-brains.ts';
import { serveBrain } from './presence-host.test-helper.ts';

function writingKey(
  presence: Readonly<Record<string, { currentDoc: string | null }>>,
  doc: string,
) {
  const key = Object.entries(presence).find(([, entry]) => entry.currentDoc === doc)?.[0];
  if (key === undefined) throw new Error(`expected an agent on ${doc}`);
  return key;
}

function observeReconnectStarts(logs: string[]) {
  const schedule = globalThis.setTimeout;
  const reached = Promise.withResolvers<void>();
  let scheduledReconnect = false;
  let started = 0;
  const timer = vi.spyOn(globalThis, 'setTimeout').mockImplementation((callback, ms, ...args) => {
    if (!scheduledReconnect) return schedule(callback, ms, ...args);
    scheduledReconnect = false;
    return schedule(() => {
      callback();
      started++;
      reached.resolve();
    }, ms);
  });
  return {
    log(message: string) {
      logs.push(message);
      if (message.includes('"event":"scheduling reconnect"')) scheduledReconnect = true;
    },
    started: () => started,
    reached: reached.promise,
    restore: () => timer.mockRestore(),
  };
}

test('Cloud-only gateway calls preserve connection identity without opening a local host', async () => {
  const target = { id: 'cloud-project', scope: 'team', name: 'notes' };
  const identities: (ForwardedAgentIdentity | undefined)[] = [];
  let localStarts = 0;
  const local = createLocalBrains({
    discover: () => [],
    startFolder: async () => {
      localStarts++;
      throw new Error('No local host');
    },
  });
  const brains = createGatewayBrains({
    local,
    discover: () => [],
    cloud: {
      owns: (brain) => brain.id === target.id,
      list: async () => [target],
      notice: () => undefined,
      complete: () => true,
      outcomeId: () => 0,
      bound: () => undefined,
      call: async (_brain, call) => {
        identities.push(call.identity);
        return { content: [] };
      },
    },
  });
  const gateway = await loadGatewayFetch({
    version: 'test',
    tokenPath: 'test',
    token: () => 'secret',
    projectsFor: (scope) => brains.brainsFor(scope),
  });
  const { forwardToolCall } = await loadFederatedTools();
  try {
    for (const connectionId of ['cloud-a', 'cloud-b']) {
      await forwardToolCall(
        gateway,
        'http://127.0.0.1/mcp',
        {
          host: '127.0.0.1',
          authorization: 'Bearer secret',
          'openknowledge-connection-type': 'local_mcp',
        },
        {
          tool: 'exec',
          readOnly: true,
          arguments: { brain: 'team/notes', command: 'pwd' },
          client: { name: 'claude-code' },
          identity: { connectionId, agentName: 'claude-code' },
          signal: new AbortController().signal,
        },
        () => {
          throw new Error('Unavailable');
        },
      );
    }
    expect(identities).toEqual([
      { connectionId: 'cloud-a', agentName: 'claude-code', connectionType: 'local_mcp' },
      { connectionId: 'cloud-b', agentName: 'claude-code', connectionType: 'local_mcp' },
    ]);
    expect(localStarts).toBe(0);
  } finally {
    await brains.close();
  }
});

test('two gateway agents retain distinct presence in two brains beyond expiry and release independently', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'gateway-presence-'));
  const brainId = '42345678-1234-4234-8234-123456789012';
  const otherId = '52345678-1234-4234-8234-123456789012';
  const notes = await serveBrain(directory, brainId);
  const wiki = await serveBrain(directory, otherId);
  const longConnection = 'a'.repeat(64);
  const entries: LocalBrainEntry[] = [
    {
      kind: 'imported',
      contentRoot: directory,
      projectRoot: directory,
      scope: 'this-device',
      alias: 'notes',
      projectId: brainId,
      directory,
      databasePath: join(directory, 'project.sqlite'),
      lockDir: directory,
    },
    {
      kind: 'imported',
      contentRoot: directory,
      projectRoot: directory,
      scope: 'this-device',
      alias: 'wiki',
      projectId: otherId,
      directory,
      databasePath: join(directory, `${otherId}.sqlite`),
      lockDir: directory,
    },
  ];
  const local = createLocalBrains({
    discover: () => entries,
    startFolder: async (brain) => (brain.projectId === brainId ? notes.base : wiki.base),
    log: () => undefined,
  });
  const brains = createGatewayBrains({ local, discover: () => entries, stateRoot: directory });
  const { forwardToolCall } = await loadFederatedTools();
  const gateway = await loadGatewayFetch({
    version: 'test',
    tokenPath: 'test',
    token: () => 'secret',
    projectsFor: (scope) => brains.brainsFor(scope),
  });
  const call = async (connectionId: string, document: string, target = 'notes') =>
    forwardToolCall(
      gateway,
      'http://127.0.0.1/mcp',
      {
        host: '127.0.0.1',
        authorization: 'Bearer secret',
        'openknowledge-connection-type': 'local_mcp',
      },
      {
        tool: 'exec',
        readOnly: false,
        arguments: { brain: `projects/${target}`, command: `echo hello > ${document}.md` },
        client: {
          name: connectionId === 'pipe-b' ? 'Claude Code' : 'claude-code',
          version: 'test',
        },
        identity: {
          connectionId,
          agentName: connectionId === 'pipe-b' ? 'Claude Code' : 'claude-code',
        },
        signal: new AbortController().signal,
      },
      () => {
        throw new Error('Gateway unavailable');
      },
    );
  const presence = () => notes.project.runtime.agentPresence.getPresenceMap();
  const otherPresence = () => wiki.project.runtime.agentPresence.getPresenceMap();
  try {
    expect(await call('pipe-a', 'first')).not.toHaveProperty('isError', true);
    expect(await call('pipe-b', 'second')).not.toHaveProperty('isError', true);
    expect(await call(longConnection, 'long-id', 'wiki')).not.toHaveProperty('isError', true);
    expect(await call('pipe-a', 'other', 'wiki')).not.toHaveProperty('isError', true);
    const pipeA = writingKey(presence(), 'first.md');
    const pipeB = writingKey(presence(), 'second.md');
    const longKey = writingKey(otherPresence(), 'long-id.md');
    expect(writingKey(otherPresence(), 'other.md')).toBe(pipeA);
    expect(new Set([pipeA, pipeB, longKey]).size).toBe(3);
    expect(Object.keys(presence()).sort()).toEqual([pipeA, pipeB].sort());
    expect(Object.keys(otherPresence()).sort()).toEqual([longKey, pipeA].sort());
    await expect.poll(() => presence()[pipeA]?.displayName).toBe('Claude');
    const writtenAt = Date.now();
    await wait(BROADCASTER_EVICTION_MS);
    await expect
      .poll(
        () =>
          [...Object.values(presence()), ...Object.values(otherPresence())].filter(
            (entry) => entry.ts > writtenAt + BROADCASTER_EVICTION_MS,
          ).length,
        { timeout: KEEPALIVE_PRESENCE_REFRESH_MS * 3 },
      )
      .toBe(4);
    expect(Object.keys(presence()).sort()).toEqual([pipeA, pipeB].sort());
    expect(Object.keys(otherPresence()).sort()).toEqual([longKey, pipeA].sort());
    for (const entry of [...Object.values(presence()), ...Object.values(otherPresence())]) {
      expect(entry.ts).toBeGreaterThan(writtenAt + BROADCASTER_EVICTION_MS);
    }
    expect(await call('pipe-a', 'again')).not.toHaveProperty('isError', true);
    expect(Object.keys(presence()).sort()).toEqual([pipeA, pipeB].sort());
    brains.release('pipe-a', otherId);
    await expect.poll(() => Object.keys(otherPresence())).toEqual([longKey]);
    expect(Object.keys(presence()).sort()).toEqual([pipeA, pipeB].sort());
    brains.release('pipe-a');
    await expect.poll(() => Object.keys(presence())).toEqual([pipeB]);
    expect(presence()[pipeB]?.displayName).toBe('Claude');
    await brains.close();
    await expect.poll(() => Object.keys(presence())).toEqual([]);
    await expect.poll(() => Object.keys(otherPresence())).toEqual([]);
  } finally {
    await brains.close();
    await Promise.all([notes.close(), wiki.close()]);
    await rm(directory, { recursive: true, force: true });
  }
}, 45_000);

test('unidentified gateway calls preserve anonymous sessions without process-owned agent leases', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'gateway-unidentified-'));
  const id = '62345678-1234-4234-8234-123456789012';
  const host = await serveBrain(directory, id);
  const entries: LocalBrainEntry[] = [
    {
      kind: 'imported',
      contentRoot: directory,
      projectRoot: directory,
      scope: 'this-device',
      alias: 'notes',
      projectId: id,
      directory,
      databasePath: join(directory, `${id}.sqlite`),
      lockDir: directory,
    },
  ];
  const local = createLocalBrains({
    discover: () => entries,
    keepalive: 'caller',
    startFolder: async () => host.base,
    log: () => undefined,
  });
  const brains = createGatewayBrains({ local, discover: () => entries, stateRoot: directory });
  const gateway = await loadGatewayFetch({
    version: 'test',
    tokenPath: 'test',
    token: () => 'secret',
    projectsFor: (scope) => brains.brainsFor(scope),
  });
  const { forwardToolCall } = await loadFederatedTools();
  try {
    for (const [index, connectionId] of [
      undefined,
      'invalid/connection',
      'sign-in-abc',
    ].entries()) {
      const response = await forwardToolCall(
        gateway,
        'http://127.0.0.1/mcp',
        {
          host: '127.0.0.1',
          authorization: 'Bearer secret',
          'openknowledge-connection-type': 'local_mcp',
          ...(connectionId === undefined ? {} : { 'openknowledge-session-id': connectionId }),
        },
        {
          tool: 'exec',
          readOnly: false,
          arguments: { brain: 'projects/notes', command: `echo hello > anonymous-${index}.md` },
          client: { name: 'Claude Code' },
          identity: { connectionId },
          signal: new AbortController().signal,
        },
        () => {
          throw new Error('Unavailable');
        },
      );
      expect(response).not.toHaveProperty('isError', true);
    }
    const writes = host.mcpRequests.filter((headers) => headers['mcp-method'] === 'tools/call');
    expect(writes).toHaveLength(3);
    for (const headers of writes) expect(headers['openknowledge-session-id']).toBeUndefined();
    const db = new DatabaseSync(join(directory, `${id}.sqlite`), { readOnly: true });
    try {
      const sessions = db
        .prepare(
          "SELECT DISTINCT session FROM doc_updates WHERE session LIKE 'mcp-%' ORDER BY session",
        )
        .all();
      expect(sessions).toHaveLength(3);
    } finally {
      db.close();
    }
    expect(host.keepalives()).toBe(0);
    expect(Object.keys(host.project.runtime.agentPresence.getPresenceMap())).toEqual([
      writingKey(host.project.runtime.agentPresence.getPresenceMap(), 'anonymous-2.md'),
    ]);
  } finally {
    await brains.close();
    await host.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test('an unidentified standalone owner keeps host liveness without claiming an agent identity', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'standalone-liveness-'));
  const id = '82345678-1234-4234-8234-123456789012';
  const host = await serveBrain(directory, id);
  const local = createLocalBrains({
    discover: () => [
      {
        kind: 'imported',
        contentRoot: directory,
        projectRoot: directory,
        scope: 'this-device',
        alias: 'notes',
        projectId: id,
        directory,
        databasePath: join(directory, `${id}.sqlite`),
        lockDir: directory,
      },
    ],
    startFolder: async () => host.base,
    log: () => undefined,
  });
  const [target] = await local.list();
  try {
    expect(
      await local.call(target, {
        tool: 'exec',
        readOnly: true,
        arguments: { command: 'pwd' },
        client: { name: 'claude-code' },
        signal: new AbortController().signal,
      }),
    ).not.toHaveProperty('isError', true);
    await expect.poll(host.keepalives).toBe(1);
    expect(host.project.runtime.agentPresence.getPresenceMap()).toEqual({});
    for (const headers of host.mcpRequests)
      expect(headers['openknowledge-session-id']).toBeUndefined();
    await local.close();
    await expect.poll(host.keepalives).toBe(0);
  } finally {
    await local.close();
    await host.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test('aborting the first call after its lease opens removes its socket and presence', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'gateway-aborted-'));
  const id = '82345678-1234-4234-8234-123456789012';
  const host = await serveBrain(directory, id);
  const { promise: forwarding, resolve: entered } = Promise.withResolvers<void>();
  const local = createLocalBrains({
    discover: () => [
      {
        kind: 'imported',
        contentRoot: directory,
        projectRoot: directory,
        scope: 'this-device',
        alias: 'notes',
        projectId: id,
        directory,
        databasePath: join(directory, `${id}.sqlite`),
        lockDir: directory,
      },
    ],
    startFolder: async () => host.base,
    log: () => undefined,
    fetch: async (request, init) => {
      if (init) return fetch(request, init);
      if (!(request instanceof Request)) throw new Error('Expected a forwarded request');
      entered();
      return new Promise<Response>((_resolve, reject) => {
        request.signal.addEventListener('abort', () => reject(request.signal.reason), {
          once: true,
        });
      });
    },
  });
  const controller = new AbortController();
  const [target] = await local.list();
  const call = local.call(target, {
    tool: 'exec',
    readOnly: true,
    arguments: { command: 'pwd' },
    identity: { connectionId: 'aborted-pipe' },
    client: { name: 'claude-code' },
    signal: controller.signal,
  });
  const settled = call.catch(() => undefined);
  try {
    await forwarding;
    await expect.poll(host.keepalives).toBe(1);
    controller.abort();
    await settled;
    await expect.poll(host.keepalives).toBe(0);
    await expect
      .poll(() => Object.keys(host.project.runtime.agentPresence.getPresenceMap()))
      .toEqual([]);
  } finally {
    controller.abort();
    await settled;
    await local.close();
    await host.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test.each(['release', 'unpin', 'close'] as const)(
  'a pending reconnect cannot revive leases after %s',
  async (ending) => {
    const directory = await mkdtemp(join(tmpdir(), 'gateway-reconnect-release-'));
    const id = 'a2345678-1234-4234-8234-123456789012';
    const host = await serveBrain(directory, id);
    let replacement: Awaited<ReturnType<typeof serveBrain>> | undefined;
    let starts = 0;
    const { promise: pending, resolve: releaseStart } = Promise.withResolvers<void>();
    const { promise: entered, resolve: enterStart } = Promise.withResolvers<void>();
    const local = createLocalBrains({
      discover: () => [
        {
          kind: 'imported',
          contentRoot: directory,
          projectRoot: directory,
          scope: 'this-device',
          alias: 'notes',
          projectId: id,
          directory,
          databasePath: join(directory, `${id}.sqlite`),
          lockDir: directory,
        },
      ],
      startFolder: async () => {
        starts++;
        return host.base;
      },
      fetch: async (request, init) => {
        if (init && replacement && String(request).startsWith(replacement.base)) {
          enterStart();
          await pending;
        }
        return fetch(request, init);
      },
      log: () => undefined,
    });
    const [target] = await local.list();
    try {
      expect(
        await local.call(target, {
          tool: 'exec',
          readOnly: true,
          arguments: { command: 'pwd' },
          identity: { connectionId: 'released-pipe' },
          client: { name: 'claude-code' },
          signal: new AbortController().signal,
        }),
      ).not.toHaveProperty('isError', true);
      await expect.poll(host.keepalives).toBe(1);
      acquireServerLock(directory, {
        port: Number(new URL(host.base).port),
        url: host.base,
        worktreeRoot: directory,
      });
      await host.close();
      releaseServerLock(directory);
      replacement = await serveBrain(directory, id);
      acquireServerLock(directory, {
        port: Number(new URL(replacement.base).port),
        url: replacement.base,
        worktreeRoot: directory,
      });
      await Promise.race([
        entered,
        wait(10_000).then(() => {
          throw new Error('Reconnect did not discover the host');
        }),
      ]);
      if (ending === 'release') local.release('released-pipe');
      else if (ending === 'unpin') local.releaseBrain(id);
      else await local.close();
      releaseStart();
      await wait(KEEPALIVE_PRESENCE_REFRESH_MS);
      expect(starts).toBe(1);
      expect(replacement.keepalives()).toBe(0);
      expect(Object.keys(replacement.project.runtime.agentPresence.getPresenceMap())).toEqual([]);
    } finally {
      releaseStart();
      await local.close();
      releaseServerLock(directory);
      await host.close();
      await replacement?.close();
      await rm(directory, { recursive: true, force: true });
    }
  },
);

test('a restarted named host retargets idle agents on that brain without disturbing another brain', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'gateway-restarted-'));
  const id = '72345678-1234-4234-8234-123456789012';
  let host = await serveBrain(directory, id);
  const otherId = '92345678-1234-4234-8234-123456789012';
  const other = await serveBrain(directory, otherId);
  const entries: LocalBrainEntry[] = [
    {
      kind: 'imported',
      contentRoot: directory,
      projectRoot: directory,
      scope: 'this-device',
      alias: 'notes',
      projectId: id,
      directory,
      databasePath: join(directory, `${id}.sqlite`),
      lockDir: directory,
    },
    {
      kind: 'imported',
      contentRoot: directory,
      projectRoot: directory,
      scope: 'this-device',
      alias: 'wiki',
      projectId: otherId,
      directory,
      databasePath: join(directory, `${otherId}.sqlite`),
      lockDir: directory,
    },
  ];
  const local = createLocalBrains({
    discover: () => entries,
    startFolder: async (brain) => (brain.projectId === id ? host.base : other.base),
    log: () => undefined,
  });
  const [target, otherTarget] = await local.list();
  const call = (file: string, connectionId = 'restart-pipe', brain = target) =>
    local.call(brain, {
      tool: 'exec',
      readOnly: false,
      arguments: { command: `echo hello > ${file}.md` },
      client: { name: 'claude-code' },
      identity: { connectionId },
      signal: new AbortController().signal,
    });
  try {
    expect(await call('before')).not.toHaveProperty('isError', true);
    expect(await call('idle', 'idle-pipe')).not.toHaveProperty('isError', true);
    expect(await call('unrelated', 'unrelated-pipe', otherTarget)).not.toHaveProperty(
      'isError',
      true,
    );
    await expect.poll(host.keepalives).toBe(2);
    const oldBase = host.base;
    acquireServerLock(directory, {
      port: Number(new URL(host.base).port),
      url: host.base,
      worktreeRoot: directory,
    });
    await host.close();
    releaseServerLock(directory);
    host = await serveBrain(directory, id);
    acquireServerLock(directory, {
      port: Number(new URL(host.base).port),
      url: host.base,
      worktreeRoot: directory,
    });
    expect(host.base).not.toBe(oldBase);
    const writtenAt = Date.now();
    await expect.poll(host.keepalives, { timeout: 10_000 }).toBe(2);
    expect(Object.keys(host.project.runtime.agentPresence.getPresenceMap()).sort()).toEqual([
      'agent-mcp-idle-pipe',
      'agent-mcp-restart-pipe',
    ]);
    await wait(BROADCASTER_EVICTION_MS);
    for (const key of ['agent-mcp-idle-pipe', 'agent-mcp-restart-pipe']) {
      await expect
        .poll(() => host.project.runtime.agentPresence.getPresenceMap()[key]?.ts ?? 0, {
          timeout: KEEPALIVE_PRESENCE_REFRESH_MS * 3,
        })
        .toBeGreaterThan(writtenAt + BROADCASTER_EVICTION_MS);
    }
    expect(Object.keys(other.project.runtime.agentPresence.getPresenceMap())).toEqual([
      writingKey(other.project.runtime.agentPresence.getPresenceMap(), 'unrelated.md'),
    ]);
    expect(other.keepalives()).toBe(1);
    local.release('idle-pipe');
    await expect
      .poll(() => Object.keys(host.project.runtime.agentPresence.getPresenceMap()))
      .toEqual(['agent-mcp-restart-pipe']);
  } finally {
    await local.close();
    releaseServerLock(directory);
    await host.close();
    await other.close();
    await rm(directory, { recursive: true, force: true });
  }
}, 45_000);

test('an idle lease never starts a named host after an external stop', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'gateway-external-stop-'));
  const id = 'b2345678-1234-4234-8234-123456789012';
  const host = await serveBrain(directory, id);
  let starts = 0;
  const logs: string[] = [];
  const local = createLocalBrains({
    discover: () => [
      {
        kind: 'imported',
        contentRoot: directory,
        projectRoot: directory,
        scope: 'this-device',
        alias: 'notes',
        projectId: id,
        directory,
        databasePath: join(directory, `${id}.sqlite`),
        lockDir: directory,
      },
    ],
    startFolder: async () => {
      starts++;
      return host.base;
    },
    log: (message) => logs.push(message),
  });
  const [target] = await local.list();
  try {
    expect(
      await local.call(target, {
        tool: 'exec',
        readOnly: true,
        arguments: { command: 'pwd' },
        identity: { connectionId: 'idle-pipe' },
        signal: new AbortController().signal,
      }),
    ).not.toHaveProperty('isError', true);
    await expect.poll(host.keepalives).toBe(1);
    await host.close();
    await expect
      .poll(
        () => logs.filter((message) => message.includes('"event":"scheduling reconnect"')).length,
        { timeout: 10_000 },
      )
      .toBeGreaterThanOrEqual(2);
    expect(starts).toBe(1);
  } finally {
    await local.close();
    await host.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test('idle reconnect probes once per tick and release aborts a held readiness request', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'gateway-bounded-probe-'));
  const id = 'b3345678-1234-4234-8234-123456789012';
  const host = await serveBrain(directory, id);
  acquireServerLock(directory, {
    port: Number(new URL(host.base).port),
    url: host.base,
    worktreeRoot: directory,
  });
  const logs: string[] = [];
  const local = createLocalBrains({
    discover: () => [
      {
        kind: 'imported',
        contentRoot: directory,
        projectRoot: directory,
        scope: 'this-device',
        alias: 'notes',
        projectId: id,
        directory,
        databasePath: join(directory, `${id}.sqlite`),
        lockDir: directory,
      },
    ],
    startFolder: async () => host.base,
    log: (message) => logs.push(message),
  });
  const [target] = await local.list();
  let hold: ReturnType<typeof host.holdNextReadinessRequest> | undefined;
  try {
    expect(
      await local.call(target, {
        tool: 'exec',
        readOnly: true,
        arguments: { command: 'pwd' },
        identity: { connectionId: 'bounded-probe-pipe' },
        signal: new AbortController().signal,
      }),
    ).not.toHaveProperty('isError', true);
    await expect.poll(host.keepalives).toBe(1);
    host.setReadinessStatus(503);
    host.disconnectKeepalives();
    await expect
      .poll(
        () => logs.filter((message) => message.includes('"event":"scheduling reconnect"')).length,
        { timeout: 5_000 },
      )
      .toBeGreaterThanOrEqual(2);
    expect(host.readinessRequests()).toBe(1);
    hold = host.holdNextReadinessRequest();
    await Promise.race([
      hold.entered,
      wait(10_000).then(() => {
        throw new Error('A second reconnect probe did not start');
      }),
    ]);
    local.release('bounded-probe-pipe');
    await Promise.race([
      hold.aborted,
      wait(3_000).then(() => {
        throw new Error('Release did not abort the held reconnect probe');
      }),
    ]);
    expect(host.readinessRequests()).toBe(2);
  } finally {
    hold?.release();
    await local.close();
    releaseServerLock(directory);
    await host.close();
    await rm(directory, { recursive: true, force: true });
  }
}, 30_000);

test('wrong-brain reconnect refusal dedupes across probes and release adds no refusal', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'gateway-reconnect-logs-'));
  const id = 'b6345678-1234-4234-8234-123456789012';
  const wrongId = 'b7345678-1234-4234-8234-123456789012';
  const first = await serveBrain(directory, id);
  let wrong: Awaited<ReturnType<typeof serveBrain>> | undefined;
  acquireServerLock(directory, {
    port: Number(new URL(first.base).port),
    url: first.base,
    worktreeRoot: directory,
  });
  const logs: string[] = [];
  const local = createLocalBrains({
    discover: () => [
      {
        kind: 'imported',
        contentRoot: directory,
        projectRoot: directory,
        scope: 'this-device',
        alias: 'notes',
        projectId: id,
        directory,
        databasePath: join(directory, `${id}.sqlite`),
        lockDir: directory,
      },
    ],
    startFolder: async () => first.base,
    log: (message) => logs.push(message),
  });
  const [target] = await local.list();
  try {
    expect(
      await local.call(target, {
        tool: 'exec',
        readOnly: true,
        arguments: { command: 'pwd' },
        identity: { connectionId: 'wrong-project-pipe' },
        signal: new AbortController().signal,
      }),
    ).not.toHaveProperty('isError', true);
    await expect.poll(first.keepalives).toBe(1);
    wrong = await serveBrain(directory, wrongId);
    wrong.setReadinessStatus(503);
    updateServerLockPort(directory, Number(new URL(wrong.base).port), wrong.base);
    expect(readServerLock(directory)?.url).toBe(wrong.base);
    await first.close();
    await expect.poll(wrong.readinessRequests, { timeout: 10_000 }).toBeGreaterThanOrEqual(2);
    const held = wrong.holdNextReadinessRequest();
    await Promise.race([
      held.entered,
      wait(10_000).then(() => {
        throw new Error('A third wrong-brain probe did not start');
      }),
    ]);
    local.release('wrong-project-pipe');
    await Promise.race([
      held.aborted,
      wait(3_000).then(() => {
        throw new Error('Release did not abort the wrong-brain probe');
      }),
    ]);
    await wait(50);
    const refusals = logs
      .filter((message) => message.includes('"event":"reconnect-refused"'))
      .map((message) => JSON.parse(message));
    expect(refusals).toEqual([expect.objectContaining({ brainId: id, reason: 'other-project' })]);
    expect(JSON.stringify(refusals)).not.toContain(wrong.base);
  } finally {
    await local.close();
    releaseServerLock(directory);
    await first.close();
    await wrong?.close();
    await rm(directory, { recursive: true, force: true });
  }
}, 30_000);

test('a real child start failure reaches the active lease logger as a bounded cause', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'gateway-start-cause-'));
  const id = 'b9345678-1234-4234-8234-123456789012';
  const descriptor = {
    kind: 'imported' as const,
    contentRoot: directory,
    projectRoot: directory,
    scope: 'this-device',
    alias: 'secret-name',
    projectId: id,
    directory,
    databasePath: join(directory, `${id}.sqlite`),
    lockDir: directory,
  };
  const supervisor = createBrainSupervisor({
    cliEntry: process.execPath,
    channel: 'stable',
    runtimeVersion: 'test',
    protocolVersion: 1,
    readyTimeoutMs: 1_000,
    home: directory,
    authorityRegistryPath: join(directory, 'server-authority.sqlite'),
    stopHolder: createHolderStop(() => undefined),
    spawn: (file, _args, options) => spawn(file, ['-e', 'process.exit(1)'], options),
  });
  let startError: Error | undefined;
  try {
    await supervisor.startFolder(descriptor);
  } catch (error) {
    if (error instanceof Error) startError = error;
  }
  expect(startError?.constructor.name).toBe('ChildStartError');
  const host = await serveBrain(directory, id);
  const logs: string[] = [];
  const reconnect = observeReconnectStarts(logs);
  let starts = 0;
  const { promise: nextHost, reject: rejectNext } = Promise.withResolvers<string>();
  let failForward = false;
  const local = createLocalBrains({
    discover: () => [descriptor],
    startFolder: async () => (++starts === 1 ? host.base : nextHost),
    fetch: async (input, init) => {
      if (failForward && input instanceof Request) {
        failForward = false;
        throw new Error('Cached brain transport stopped answering');
      }
      return fetch(input, init);
    },
    log: reconnect.log,
  });
  const [target] = await local.list();
  const call = () =>
    local.call(target, {
      tool: 'exec',
      readOnly: true,
      arguments: { command: 'pwd' },
      identity: { connectionId: 'start-cause-pipe' },
      signal: new AbortController().signal,
    });
  try {
    expect(await call()).not.toHaveProperty('isError', true);
    await expect.poll(host.keepalives).toBe(1);
    failForward = true;
    const retrying = call();
    await expect.poll(() => starts).toBe(2);
    host.disconnectKeepalives();
    await expect
      .poll(() => logs.filter((line) => line.includes('"event":"scheduling reconnect"')).length)
      .toBeGreaterThanOrEqual(1);
    await reconnect.reached;
    expect(reconnect.started()).toBe(1);
    if (!startError) throw new Error('Missing supervised start failure');
    rejectNext(startError);
    expect(await retrying).toHaveProperty('isError', true);
    await expect
      .poll(() => logs.filter((line) => line.includes('"event":"resolveWsUrl threw"')).length)
      .toBe(1);
    const warning = JSON.parse(
      logs.find((line) => line.includes('"event":"resolveWsUrl threw"')) ?? '{}',
    );
    expect(warning).toMatchObject({
      brainId: id,
      errorName: 'ChildStartError',
      errorMessage: 'Brain host could not start.',
    });
    expect(JSON.stringify(logs)).not.toContain('secret-name');
  } finally {
    rejectNext(startError ?? new Error('Test teardown'));
    await local.close();
    reconnect.restore();
    supervisor.close();
    await host.close();
    await rm(directory, { recursive: true, force: true });
  }
}, 30_000);

test('a real converted-brain start failure reaches the active lease logger as the Cloud move', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'gateway-converted-cause-'));
  const id = 'bd345678-1234-4234-8234-123456789012';
  const conversion = {
    state: 'converted' as const,
    projectUrl: 'https://cloud.example/brains/handbook',
  };
  const descriptor = {
    kind: 'imported' as const,
    contentRoot: directory,
    projectRoot: directory,
    scope: 'this-device',
    alias: 'handbook',
    projectId: id,
    directory,
    databasePath: join(directory, `${id}.sqlite`),
    lockDir: directory,
  };
  const supervisor = createBrainSupervisor({
    cliEntry: process.execPath,
    channel: 'stable',
    runtimeVersion: 'test',
    protocolVersion: 1,
    readyTimeoutMs: 1_000,
    home: directory,
    authorityRegistryPath: join(directory, 'server-authority.sqlite'),
    stopHolder: createHolderStop(() => undefined),
    spawn: (file, _args, options) =>
      spawn(
        file,
        [
          '-e',
          `console.error(${JSON.stringify(formatStartErrorMarker({ kind: 'project-converted', conversion }).trim())}); process.exitCode = ${START_BRAIN_CONVERTED_EXIT_CODE};`,
        ],
        options,
      ),
  });
  let startError: Error | undefined;
  try {
    await supervisor.startFolder(descriptor);
  } catch (error) {
    if (error instanceof Error) startError = error;
  }
  expect(startError?.name).toBe(BRAIN_CONVERTED_ERROR_NAME);
  const host = await serveBrain(directory, id);
  const logs: string[] = [];
  const reconnect = observeReconnectStarts(logs);
  let starts = 0;
  const { promise: nextHost, reject: rejectNext } = Promise.withResolvers<string>();
  let failForward = false;
  const local = createLocalBrains({
    discover: () => [descriptor],
    startFolder: async () => (++starts === 1 ? host.base : nextHost),
    fetch: async (input, init) => {
      if (failForward && input instanceof Request) {
        failForward = false;
        throw new Error('Cached brain transport stopped answering');
      }
      return fetch(input, init);
    },
    log: reconnect.log,
  });
  const [target] = await local.list();
  const call = () =>
    local.call(target, {
      tool: 'exec',
      readOnly: true,
      arguments: { command: 'pwd' },
      identity: { connectionId: 'converted-cause-pipe' },
      signal: new AbortController().signal,
    });
  try {
    expect(await call()).not.toHaveProperty('isError', true);
    await expect.poll(host.keepalives).toBe(1);
    failForward = true;
    const retrying = call();
    await expect.poll(() => starts).toBe(2);
    host.disconnectKeepalives();
    await expect
      .poll(() => logs.filter((line) => line.includes('"event":"scheduling reconnect"')).length)
      .toBeGreaterThanOrEqual(1);
    await reconnect.reached;
    expect(reconnect.started()).toBe(1);
    if (!startError) throw new Error('Missing supervised converted start failure');
    rejectNext(startError);
    expect(await retrying).toHaveProperty('isError', true);
    await expect
      .poll(() => logs.filter((line) => line.includes('"event":"resolveWsUrl threw"')).length)
      .toBe(1);
    const warning = JSON.parse(
      logs.find((line) => line.includes('"event":"resolveWsUrl threw"')) ?? '{}',
    );
    expect(warning).toMatchObject({
      brainId: id,
      errorName: BRAIN_CONVERTED_ERROR_NAME,
      errorMessage: 'Brain moved to Cloud.',
    });
  } finally {
    rejectNext(startError ?? new Error('Test teardown'));
    await local.close();
    reconnect.restore();
    supervisor.close();
    await host.close();
    await rm(directory, { recursive: true, force: true });
  }
}, 30_000);

test('a real wrong-brain host error reaches the active lease logger as bounded readiness', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'gateway-readiness-cause-'));
  const id = 'ba345678-1234-4234-8234-123456789012';
  const wrongId = 'bb345678-1234-4234-8234-123456789012';
  const first = await serveBrain(directory, id);
  const wrong = await serveBrain(directory, wrongId);
  const logs: string[] = [];
  const reconnect = observeReconnectStarts(logs);
  let starts = 0;
  const { promise: nextHost, resolve: resolveNext } = Promise.withResolvers<string>();
  let failForward = false;
  const local = createLocalBrains({
    discover: () => [
      {
        kind: 'imported',
        contentRoot: directory,
        projectRoot: directory,
        scope: 'this-device',
        alias: 'notes',
        projectId: id,
        directory,
        databasePath: join(directory, `${id}.sqlite`),
        lockDir: directory,
      },
    ],
    startFolder: async () => (++starts === 1 ? first.base : nextHost),
    fetch: async (input, init) => {
      if (failForward && input instanceof Request) {
        failForward = false;
        throw new Error('Cached brain transport stopped answering');
      }
      return fetch(input, init);
    },
    log: reconnect.log,
  });
  const [target] = await local.list();
  const call = () =>
    local.call(target, {
      tool: 'exec',
      readOnly: true,
      arguments: { command: 'pwd' },
      identity: { connectionId: 'readiness-cause-pipe' },
      signal: new AbortController().signal,
    });
  try {
    expect(await call()).not.toHaveProperty('isError', true);
    await expect.poll(first.keepalives).toBe(1);
    failForward = true;
    const retrying = call();
    await expect.poll(() => starts).toBe(2);
    first.disconnectKeepalives();
    await expect
      .poll(() => logs.filter((line) => line.includes('"event":"scheduling reconnect"')).length)
      .toBeGreaterThanOrEqual(1);
    await reconnect.reached;
    expect(reconnect.started()).toBe(1);
    resolveNext(wrong.base);
    expect(await retrying).toHaveProperty('isError', true);
    await expect
      .poll(() => logs.filter((line) => line.includes('"event":"resolveWsUrl threw"')).length)
      .toBe(1);
    const warning = JSON.parse(
      logs.find((line) => line.includes('"event":"resolveWsUrl threw"')) ?? '{}',
    );
    expect(warning).toMatchObject({
      brainId: id,
      errorName: 'HostNotReadyError',
      errorMessage: 'Host readiness other-project.',
    });
    expect(JSON.stringify(logs)).not.toContain(wrong.base);
  } finally {
    resolveNext(wrong.base);
    await local.close();
    reconnect.restore();
    await first.close();
    await wrong.close();
    await rm(directory, { recursive: true, force: true });
  }
}, 30_000);

test('keepalive constructor warnings retain a safe cause without logging endpoint secrets', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'gateway-safe-logs-'));
  const id = 'b8345678-1234-4234-8234-123456789012';
  const host = await serveBrain(directory, id);
  const logs: string[] = [];
  vi.stubGlobal(
    'WebSocket',
    class {
      constructor() {
        throw new TypeError('bad ws://127.0.0.1:4567/collab/keepalive?token=secret-value');
      }
    },
  );
  const local = createLocalBrains({
    discover: () => [
      {
        kind: 'imported',
        contentRoot: directory,
        projectRoot: directory,
        scope: 'this-device',
        alias: 'notes',
        projectId: id,
        directory,
        databasePath: join(directory, `${id}.sqlite`),
        lockDir: directory,
      },
    ],
    startFolder: async () => host.base,
    log: (message) => logs.push(message),
  });
  const [target] = await local.list();
  try {
    expect(
      await local.call(target, {
        tool: 'exec',
        readOnly: true,
        arguments: { command: 'pwd' },
        identity: { connectionId: 'safe-logs-pipe' },
        signal: new AbortController().signal,
      }),
    ).not.toHaveProperty('isError', true);
    await expect
      .poll(() => logs.filter((message) => message.includes('WebSocket constructor failed')).length)
      .toBe(1);
    const warning = JSON.parse(
      logs.find((message) => message.includes('WebSocket constructor failed')) ?? '{}',
    );
    expect(warning).toMatchObject({ brainId: id, errorName: 'TypeError' });
    expect(warning.errorMessage).toMatch(/socket/i);
    expect(JSON.stringify(logs)).not.toContain('secret-value');
    expect(JSON.stringify(logs)).not.toContain('/collab/keepalive?');
  } finally {
    await local.close();
    vi.unstubAllGlobals();
    await host.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test('a draining live lock cannot admit an idle lease reconnect', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'gateway-draining-lock-'));
  const id = 'b4345678-1234-4234-8234-123456789012';
  const host = await serveBrain(directory, id);
  acquireServerLock(directory, {
    port: Number(new URL(host.base).port),
    url: host.base,
    worktreeRoot: directory,
  });
  const logs: string[] = [];
  const local = createLocalBrains({
    discover: () => [
      {
        kind: 'imported',
        contentRoot: directory,
        projectRoot: directory,
        scope: 'this-device',
        alias: 'notes',
        projectId: id,
        directory,
        databasePath: join(directory, `${id}.sqlite`),
        lockDir: directory,
      },
    ],
    startFolder: async () => host.base,
    log: (message) => logs.push(message),
  });
  const [target] = await local.list();
  try {
    expect(
      await local.call(target, {
        tool: 'exec',
        readOnly: true,
        arguments: { command: 'pwd' },
        identity: { connectionId: 'draining-pipe' },
        signal: new AbortController().signal,
      }),
    ).not.toHaveProperty('isError', true);
    await expect.poll(host.keepalives).toBe(1);
    markServerLockDraining(directory);
    host.disconnectKeepalives();
    await expect
      .poll(
        () => logs.filter((message) => message.includes('"event":"scheduling reconnect"')).length,
        { timeout: 10_000 },
      )
      .toBeGreaterThanOrEqual(2);
    expect(host.keepalives()).toBe(0);
  } finally {
    await local.close();
    releaseServerLock(directory);
    await host.close();
    await rm(directory, { recursive: true, force: true });
  }
}, 20_000);

test('a same-URL lock replacement during readiness cannot admit the old lease probe', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'gateway-replaced-lock-'));
  const id = 'b5345678-1234-4234-8234-123456789012';
  const host = await serveBrain(directory, id);
  const lock = () =>
    acquireServerLock(directory, {
      port: Number(new URL(host.base).port),
      url: host.base,
      worktreeRoot: directory,
    });
  lock();
  const logs: string[] = [];
  let holdProbe = false;
  const { promise: entered, resolve: enterProbe } = Promise.withResolvers<void>();
  const { promise: held, resolve: resumeProbe } = Promise.withResolvers<void>();
  const local = createLocalBrains({
    discover: () => [
      {
        kind: 'imported',
        contentRoot: directory,
        projectRoot: directory,
        scope: 'this-device',
        alias: 'notes',
        projectId: id,
        directory,
        databasePath: join(directory, `${id}.sqlite`),
        lockDir: directory,
      },
    ],
    startFolder: async () => host.base,
    fetch: async (input, init) => {
      const response = await fetch(input, init);
      if (holdProbe && typeof input === 'string' && input.endsWith('/brain-mcp')) {
        holdProbe = false;
        enterProbe();
        await held;
      }
      return response;
    },
    log: (message) => logs.push(message),
  });
  const [target] = await local.list();
  try {
    expect(
      await local.call(target, {
        tool: 'exec',
        readOnly: true,
        arguments: { command: 'pwd' },
        identity: { connectionId: 'replaced-lock-pipe' },
        signal: new AbortController().signal,
      }),
    ).not.toHaveProperty('isError', true);
    await expect.poll(host.keepalives).toBe(1);
    const firstStartedAt = readServerLock(directory)?.startedAt;
    holdProbe = true;
    host.disconnectKeepalives();
    await Promise.race([
      entered,
      wait(10_000).then(() => {
        throw new Error('The reconnect readiness request did not start');
      }),
    ]);
    releaseServerLock(directory);
    await wait(5);
    lock();
    expect(readServerLock(directory)?.startedAt).not.toBe(firstStartedAt);
    resumeProbe();
    await expect
      .poll(
        () => logs.filter((message) => message.includes('"event":"scheduling reconnect"')).length,
        { timeout: 10_000 },
      )
      .toBeGreaterThanOrEqual(2);
    expect(host.keepalives()).toBe(0);
  } finally {
    resumeProbe();
    await local.close();
    releaseServerLock(directory);
    await host.close();
    await rm(directory, { recursive: true, force: true });
  }
}, 25_000);

test('a first answered tool error retains the caller presence lease', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'gateway-tool-error-'));
  const id = 'c2345678-1234-4234-8234-123456789012';
  const host = await serveBrain(directory, id);
  const local = createLocalBrains({
    discover: () => [
      {
        kind: 'imported',
        contentRoot: directory,
        projectRoot: directory,
        scope: 'this-device',
        alias: 'notes',
        projectId: id,
        directory,
        databasePath: join(directory, `${id}.sqlite`),
        lockDir: directory,
      },
    ],
    startFolder: async () => host.base,
    log: () => undefined,
  });
  const [target] = await local.list();
  try {
    const result = await local.call(target, {
      tool: 'missing-tool',
      readOnly: true,
      arguments: {},
      identity: { connectionId: 'error-pipe' },
      signal: new AbortController().signal,
    });
    expect(result).toHaveProperty('isError', true);
    await expect.poll(host.keepalives).toBe(1);
    await expect
      .poll(() => Object.keys(host.project.runtime.agentPresence.getPresenceMap()))
      .toEqual(['agent-mcp-error-pipe']);
  } finally {
    await local.close();
    await host.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test('a live-lock folder lease expires after its last brain tool call', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'gateway-live-lock-'));
  const id = 'd2345678-1234-4234-8234-123456789012';
  const host = await serveBrain(directory, id, { folderPath: true });
  acquireServerLock(directory, {
    port: Number(new URL(host.base).port),
    url: host.base,
    worktreeRoot: directory,
  });
  const ttl: (() => void)[] = [];
  const schedule = globalThis.setTimeout;
  const timer = vi.spyOn(globalThis, 'setTimeout').mockImplementation((callback, ms, ...args) => {
    if (ms === BRAIN_KEEPALIVE_TTL_MS) ttl.push(() => callback(...args));
    return schedule(callback, ms, ...args);
  });
  let starts = 0;
  const local = createLocalBrains({
    discover: () => [
      {
        kind: 'imported',
        scope: 'this-device',
        alias: 'notes',
        projectId: id,
        directory,
        databasePath: join(directory, `${id}.sqlite`),
        contentRoot: directory,
        projectRoot: directory,
        lockDir: directory,
      },
    ],
    startFolder: async () => {
      starts++;
      return host.base;
    },
    log: () => undefined,
  });
  const [target] = await local.list();
  try {
    expect(
      await local.call(target, {
        tool: 'exec',
        readOnly: true,
        arguments: { command: 'pwd' },
        identity: { connectionId: 'folder-pipe' },
        signal: new AbortController().signal,
      }),
    ).not.toHaveProperty('isError', true);
    expect(starts).toBe(0);
    const readLeaseState = () => ({
      keepalives: host.keepalives(),
      presence: Object.keys(host.project.runtime.agentPresence.getPresenceMap()),
    });
    await expect.poll(readLeaseState).toEqual({
      keepalives: 1,
      presence: ['agent-mcp-folder-pipe'],
    });
    expect(ttl).toHaveLength(1);
    ttl[0]?.();
    await expect.poll(readLeaseState).toEqual({ keepalives: 0, presence: [] });
  } finally {
    timer.mockRestore();
    await local.close();
    releaseServerLock(directory);
    await host.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test('a new-port folder tool call cancels the prior supervisor pin', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'gateway-folder-replacement-'));
  const id = 'd3345678-1234-4234-8234-123456789012';
  const first = await serveBrain(directory, id, { folderPath: true });
  acquireServerLock(directory, {
    brainId: id,
    port: Number(new URL(first.base).port),
    url: first.base,
    worktreeRoot: directory,
  });
  let replacement: Awaited<ReturnType<typeof serveBrain>> | undefined;
  const entry: LocalBrainEntry = {
    kind: 'imported',
    scope: 'this-device',
    alias: 'notes',
    projectId: id,
    directory,
    databasePath: join(directory, `${id}.sqlite`),
    contentRoot: directory,
    projectRoot: directory,
    lockDir: directory,
  };
  const pins = new Set<ReturnType<typeof setTimeout>>();
  const cleared = new Set<ReturnType<typeof setTimeout>>();
  const schedule = globalThis.setTimeout;
  const cancel = globalThis.clearTimeout;
  const scheduled = vi
    .spyOn(globalThis, 'setTimeout')
    .mockImplementation((callback, ms, ...args) => {
      const handle = schedule(callback, ms, ...args);
      if (ms === BRAIN_KEEPALIVE_TTL_MS) pins.add(handle);
      return handle;
    });
  const cancelled = vi.spyOn(globalThis, 'clearTimeout').mockImplementation((handle) => {
    cleared.add(handle);
    cancel(handle);
  });
  const supervisor = createBrainSupervisor({
    cliEntry: process.execPath,
    channel: 'stable',
    runtimeVersion: 'test',
    protocolVersion: 1,
    home: directory,
    authorityRegistryPath: join(directory, 'server-authority.sqlite'),
    stopHolder: createHolderStop(() => undefined),
  });
  let oldPinTimer: ReturnType<typeof setTimeout> | undefined;
  const local = createLocalBrains({
    discover: () => [entry],
    startFolder: (brain) => supervisor.startFolder(brain),
    onCall: (brainId) => {
      supervisor.touch(brainId);
      oldPinTimer ??= [...pins].at(-1);
    },
    log: () => undefined,
  });
  const [target] = await local.list();
  const call = () =>
    local.call(target, {
      tool: 'exec',
      readOnly: true,
      arguments: { command: 'pwd' },
      identity: { connectionId: 'folder-replacement-pipe' },
      signal: new AbortController().signal,
    });
  try {
    expect(await supervisor.startFolder(entry)).toBe(first.base);
    expect(await call()).not.toHaveProperty('isError', true);
    await expect.poll(first.keepalives).toBe(2);
    if (!oldPinTimer) throw new Error('Missing old supervisor pin timer');
    if (!pins.has(oldPinTimer)) throw new Error('Missing old supervisor expiry');
    await first.close();
    releaseServerLock(directory);
    replacement = await serveBrain(directory, id, { folderPath: true });
    acquireServerLock(directory, {
      brainId: id,
      port: Number(new URL(replacement.base).port),
      url: replacement.base,
      worktreeRoot: directory,
    });
    await expect.poll(replacement.keepalives, { timeout: 10_000 }).toBe(1);
    expect(await call()).not.toHaveProperty('isError', true);
    expect(cleared.has(oldPinTimer)).toBe(true);
    expect([...pins].filter((pin) => !cleared.has(pin))).toHaveLength(1);
    expect(replacement.keepalives()).toBe(1);
  } finally {
    await local.close();
    supervisor.close();
    releaseServerLock(directory);
    await first.close();
    await replacement?.close();
    scheduled.mockRestore();
    cancelled.mockRestore();
    await rm(directory, { recursive: true, force: true });
  }
}, 30_000);

test('one aborted first call cannot release a sibling call on the same lease', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'gateway-overlap-'));
  const id = 'e2345678-1234-4234-8234-123456789012';
  const host = await serveBrain(directory, id);
  let hold = false;
  const { promise: entered, resolve: enter } = Promise.withResolvers<void>();
  const { promise: held, resolve: resume } = Promise.withResolvers<void>();
  const local = createLocalBrains({
    discover: () => [
      {
        kind: 'imported',
        contentRoot: directory,
        projectRoot: directory,
        scope: 'this-device',
        alias: 'notes',
        projectId: id,
        directory,
        databasePath: join(directory, `${id}.sqlite`),
        lockDir: directory,
      },
    ],
    startFolder: async () => host.base,
    fetch: async (request, init) => {
      if (
        hold &&
        request instanceof Request &&
        request.headers.get('openknowledge-session-id') === 'overlap'
      ) {
        hold = false;
        enter();
        await held;
      }
      return fetch(request, init);
    },
    log: () => undefined,
  });
  const [target] = await local.list();
  const call = (connectionId: string, signal = new AbortController().signal) =>
    local.call(target, {
      tool: 'exec',
      readOnly: true,
      arguments: { command: 'pwd' },
      identity: { connectionId },
      signal,
    });
  try {
    expect(await call('warm')).not.toHaveProperty('isError', true);
    await expect.poll(host.keepalives).toBe(1);
    local.release('warm');
    await expect.poll(host.keepalives).toBe(0);
    hold = true;
    const first = call('overlap');
    await entered;
    await expect.poll(host.keepalives).toBe(1);
    const abort = new AbortController();
    abort.abort();
    expect(await call('overlap', abort.signal)).toHaveProperty('isError', true);
    await wait(100);
    expect(host.keepalives()).toBe(1);
    resume();
    expect(await first).not.toHaveProperty('isError', true);
    expect(host.keepalives()).toBe(1);
  } finally {
    resume();
    await local.close();
    await host.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test('a failed replacement child preserves a foreground cause after an adopted host stops', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'gateway-adopted-replacement-'));
  const id = 'f3345678-1234-4234-8234-123456789012';
  const host = await serveBrain(directory, id);
  acquireServerLock(directory, {
    port: Number(new URL(host.base).port),
    url: host.base,
    worktreeRoot: directory,
  });
  const entry: LocalBrainEntry = {
    kind: 'imported',
    contentRoot: directory,
    projectRoot: directory,
    scope: 'this-device',
    alias: 'notes',
    projectId: id,
    directory,
    databasePath: join(directory, `${id}.sqlite`),
    lockDir: directory,
  };
  const logs: string[] = [];
  let attempts = 0;
  let local: ReturnType<typeof createLocalBrains>;
  const supervisor = createBrainSupervisor({
    cliEntry: process.execPath,
    channel: 'stable',
    runtimeVersion: 'test',
    protocolVersion: 1,
    home: directory,
    authorityRegistryPath: join(directory, 'server-authority.sqlite'),
    stopHolder: createHolderStop(() => undefined),
    spawn: (file, _args, options) => {
      attempts++;
      return spawn(file, ['-e', 'process.exit(1)'], options);
    },
    onKeepaliveReleased: (brainId) => local.releaseBrain(brainId),
  });
  local = createLocalBrains({
    discover: () => [entry],
    startFolder: (brain) => supervisor.startFolder(brain),
    onCall: (brainId) => supervisor.touch(brainId),
    log: (message) => logs.push(message),
  });
  const [target] = await local.list();
  try {
    expect(
      await local.call(target, {
        tool: 'exec',
        readOnly: true,
        arguments: { command: 'pwd' },
        identity: { connectionId: 'adopted-pipe' },
        signal: new AbortController().signal,
      }),
    ).not.toHaveProperty('isError', true);
    await expect.poll(host.keepalives).toBe(1);
    expect(attempts).toBe(0);
    await host.close();
    releaseServerLock(directory);
    await expect
      .poll(
        () => logs.filter((message) => message.includes('"event":"scheduling reconnect"')).length,
        { timeout: 10_000 },
      )
      .toBeGreaterThanOrEqual(2);
    expect(attempts).toBe(0);
    const result = await local.call(target, {
      tool: 'exec',
      readOnly: true,
      arguments: { command: 'pwd' },
      identity: { connectionId: 'adopted-pipe' },
      signal: new AbortController().signal,
    });
    const content = result.content[0];
    if (content?.type !== 'text') throw new Error('Missing tool error');
    expect(JSON.parse(content.text).error).toMatchObject({
      code: 'brain-unavailable',
      message: expect.stringMatching(/could not be started: it exited with code 1/),
      retryable: true,
    });
    expect(attempts).toBe(2);
  } finally {
    await local.close();
    supervisor.close();
    releaseServerLock(directory);
    await host.close();
    await rm(directory, { recursive: true, force: true });
  }
}, 30_000);
