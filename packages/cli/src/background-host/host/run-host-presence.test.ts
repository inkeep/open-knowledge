import {
  agentExpiresAt,
  connectControlSocket,
  readGatewayToken,
  readStartBrainServerReply,
  START_BRAIN_SERVER_REQUEST,
} from '@inkeep/openknowledge-core/server';
import { acquireServerLock, releaseServerLock } from '@inkeep/openknowledge-server';
import { loadFederatedTools } from '@inkeep/openknowledge-server/brain-mcp';
import { expect, test, vi } from 'vitest';
import { BUILT_HELPER } from '../../brain-checks/brain-checks.test-helper.ts';
import { BRAIN_KEEPALIVE_TTL_MS } from '../../constants.ts';
import { serveBrain } from '../../mcp/brain/presence-host.test-helper.ts';
import { AGENT_HEARTBEAT_PATH } from '../status/activity.ts';
import { controlledClock } from '../testing/controlled-clock.test-helper.ts';
import { createHostHome, freePort } from '../testing/host-process.test-helper.ts';
import { createLocalFolderBrain } from '../testing/local-folder-brain.test-helper.ts';
import { type BackgroundHost, runBackgroundHost } from './run-host.ts';

const clock = vi.hoisted(() => ({ offset: 0 }));
vi.mock('../status/activity.ts', async (importOriginal) => {
  const original = await importOriginal<typeof import('../status/activity.ts')>();
  return {
    ...original,
    createActivity: (options: Parameters<typeof original.createActivity>[0]) =>
      original.createActivity({ ...options, now: () => Date.now() + clock.offset }),
  };
});

test('the real host releases only an expired caller and unpins every caller on the supervisor TTL', async () => {
  const home = createHostHome();
  const stateRoot = home.paths.stateRoot;
  const notes = await createLocalFolderBrain('notes', { stateRoot });
  const wiki = await createLocalFolderBrain('wiki', { stateRoot });
  const first = await serveBrain(notes.directory, notes.projectId);
  const second = await serveBrain(wiki.directory, wiki.projectId);
  const ttl: (() => void)[] = [];
  const schedule = globalThis.setTimeout;
  const timer = vi.spyOn(globalThis, 'setTimeout').mockImplementation((callback, ms, ...args) => {
    if (ms === BRAIN_KEEPALIVE_TTL_MS) ttl.push(() => callback(...args));
    return schedule(callback, ms, ...args);
  });
  let host: BackgroundHost | undefined;
  let control: Awaited<ReturnType<typeof connectControlSocket>> | undefined;
  clock.offset = 0;
  try {
    vi.stubEnv('HOME', home.home);
    vi.stubEnv('OPENKNOWLEDGE_CHANNEL', 'cloud');
    for (const [brain, server] of [
      [notes, first],
      [wiki, second],
    ] as const)
      acquireServerLock(brain.lockDir, {
        brainId: brain.projectId,
        port: Number(new URL(server.base).port),
        url: server.base,
        worktreeRoot: brain.contentRoot,
      });
    const started = await runBackgroundHost({
      kind: 'cli',
      trigger: 'cli',
      home: home.home,
      brainCheckHelper: BUILT_HELPER,
      channel: 'cloud',
      port: await freePort(),
      bundlePath: null,
      env: home.env,
      clock: controlledClock().clock,
    });
    if (typeof started === 'string') throw new Error(`Host did not start: ${started}`);
    host = started;
    const token = readGatewayToken(host.paths.tokenPath);
    if (!token) throw new Error('Missing gateway token');
    control = await connectControlSocket(host.paths.controlSocketPath, {
      client: 'app',
      version: 'test',
    });
    for (const [index, brain] of [notes, wiki].entries()) {
      const reply = readStartBrainServerReply(
        await control.request(START_BRAIN_SERVER_REQUEST, {
          mode: 'start-or-reuse',
          waiterId: `adopt-${index}`,
          target: { kind: 'folder', folder: brain.contentRoot },
          serverOptions: { terminalAuthAvailable: false },
        }),
      );
      expect(reply.kind, JSON.stringify(reply)).toBe('ready');
    }
    const { forwardToolCall } = await loadFederatedTools();
    const call = (connectionId: string, brain = 'notes', signal = new AbortController().signal) =>
      forwardToolCall(
        fetch,
        `${started.url}/mcp`,
        { 'openknowledge-connection-type': 'local_mcp', authorization: `Bearer ${token}` },
        {
          tool: 'exec',
          readOnly: true,
          arguments: { brain: `projects/${brain}`, command: 'pwd' },
          identity: { connectionId },
          client: { name: 'claude-code' },
          signal,
        },
        () => {
          throw new Error('Gateway unavailable');
        },
      );
    const heartbeat = (connectionId: string) =>
      fetch(`${started.url}${AGENT_HEARTBEAT_PATH}`, {
        method: 'POST',
        headers: {
          'openknowledge-connection-type': 'cli',
          authorization: `Bearer ${token}`,
          'content-type': 'application/json',
          'openknowledge-session-id': connectionId,
        },
        body: '{}',
      });
    const initial = await call('caller-a');
    expect(initial, JSON.stringify(initial)).not.toHaveProperty('isError', true);
    expect(await call('caller-b')).not.toHaveProperty('isError', true);
    expect(await call('caller-a', 'wiki')).not.toHaveProperty('isError', true);
    const held = first.holdNextToolCall();
    const abort = new AbortController();
    const aborted = call('aborted-pipe', 'notes', abort.signal).catch(() => undefined);
    try {
      await held;
      const view = (await control.request('menu-view', {})) as { agents: { id: string }[] };
      expect(view.agents).toEqual([]);
    } finally {
      abort.abort();
      await aborted;
    }
    await expect
      .poll(() => Object.keys(first.project.runtime.agentPresence.getPresenceMap()).sort())
      .toEqual(['agent-mcp-caller-a', 'agent-mcp-caller-b']);
    await expect.poll(first.keepalives).toBe(3);
    await expect.poll(second.keepalives).toBe(2);
    expect(ttl).toHaveLength(8);
    expect((await heartbeat('')).status).toBe(400);
    expect((await heartbeat('caller-a')).status).toBe(204);
    expect((await heartbeat('caller-b')).status).toBe(204);
    expect(ttl).toHaveLength(8);
    clock.offset = agentExpiresAt({ lastSeen: 0, heartbeatAt: 0 }) + 1;
    expect((await heartbeat('caller-b')).status).toBe(204);
    await control.request('menu-view', {});
    await expect
      .poll(() => Object.keys(first.project.runtime.agentPresence.getPresenceMap()))
      .toEqual(['agent-mcp-caller-b']);
    await expect
      .poll(() => Object.keys(second.project.runtime.agentPresence.getPresenceMap()))
      .toEqual([]);
    expect(first.keepalives()).toBe(2);
    expect(second.keepalives()).toBe(1);
    const unpinNotes = ttl[6];
    if (!unpinNotes) throw new Error('Missing supervisor timer');
    unpinNotes();
    await expect.poll(first.keepalives).toBe(1);
    expect(Object.keys(first.project.runtime.agentPresence.getPresenceMap())).toEqual([
      'agent-mcp-caller-b',
    ]);
    const expireNotes = ttl[7];
    if (!expireNotes) throw new Error('Missing local brain lease timer');
    expireNotes();
    await expect.poll(first.keepalives).toBe(0);
    await expect
      .poll(() => Object.keys(first.project.runtime.agentPresence.getPresenceMap()))
      .toEqual([]);
    expect(second.keepalives()).toBe(1);
    expect(await call('caller-b')).not.toHaveProperty('isError', true);
    await expect.poll(first.keepalives).toBe(2);
  } finally {
    clock.offset = 0;
    timer.mockRestore();
    control?.close();
    if (host) await host.stop('signal');
    releaseServerLock(notes.lockDir);
    releaseServerLock(wiki.lockDir);
    await first.close();
    await second.close();
    home.remove();
    vi.unstubAllEnvs();
  }
});
