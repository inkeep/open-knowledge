import { PassThrough } from 'node:stream';
import { describe, expect, onTestFinished, test, vi } from 'vitest';
import {
  type AgentBrain,
  type AgentHostIncoming,
  type AgentHostOutgoing,
  BRAIN_SKILL_SNAPSHOT_TIMEOUT_MS,
  mintTerminalSessionId,
} from '../../shared/agent-host.ts';
import {
  type AgentHostChild,
  CATALOG_READ_TIMEOUT_MS,
  createAgentHost,
  forwardAgentHostOutput,
} from './agent-host.ts';
import { TERMINAL_FOLDER_TIMEOUT_MS } from './terminal-folder-requests.ts';

function fakeChild() {
  const listeners: {
    message: ((m: AgentHostOutgoing) => void)[];
    exit: ((code: number) => void)[];
  } = {
    message: [],
    exit: [],
  };
  const sent: AgentHostIncoming[] = [];
  const child: AgentHostChild = {
    on(event: 'message' | 'exit', listener: never) {
      (listeners[event] as unknown[]).push(listener);
    },
    postMessage: (message) => sent.push(message),
    kill: () => true,
  };
  return {
    child,
    sent,
    ready: () => {
      for (const l of listeners.message)
        l({ type: 'ready', url: 'http://127.0.0.1:4000', token: 't' });
    },
    threadStarted: (key: string) => {
      for (const l of listeners.message) l({ type: 'thread-started', key });
    },
    chats: (chats: Extract<AgentHostOutgoing, { type: 'chats' }>['chats']) => {
      for (const l of listeners.message) l({ type: 'chats', chats });
    },
    answer: (
      message: Extract<AgentHostOutgoing, { type: 'terminal-folder' | 'terminal-folder-failed' }>,
    ) => {
      for (const l of listeners.message) l(message);
    },
    exit: (code = 0) => {
      for (const l of listeners.exit) l(code);
    },
  };
}

const brain = {
  key: 'projects/notes',
  workDir: '/w',
  stateDir: '/s',
  scratchWorkbench: false,
  cli: {
    command: 'open-knowledge-cloud',
    commandName: 'open-knowledge-cloud',
    pin: { OK_BRAIN: 'projects/notes' },
  },
  mcp: { command: 'ok', args: ['mcp'] },
};

function recordingLog() {
  const lines: { level: string; data: Record<string, unknown>; msg: string }[] = [];
  const at =
    (level: string) =>
    (data: Record<string, unknown>, msg: string): void => {
      lines.push({ level, data, msg });
    };
  return {
    lines,
    log: { debug: at('debug'), info: at('info'), warn: at('warn'), error: at('error') },
  };
}

describe('createAgentHost', () => {
  test('reports each thread the host starts, by brain', async () => {
    const fake = fakeChild();
    const started: string[] = [];
    const host = createAgentHost({
      fork: () => fake.child,
      onThreadStarted: (key) => started.push(key),
      log: recordingLog().log,
    });
    const endpoint = host.endpointFor({ ...brain, key: 'cloud:wine-id' });
    fake.ready();
    await endpoint;
    fake.threadStarted('cloud:wine-id');
    expect(started).toEqual(['cloud:wine-id']);
  });

  test('starts the host once, registers the brain and returns its thread address', async () => {
    const fake = fakeChild();
    let forks = 0;
    const host = createAgentHost({
      fork: () => {
        forks += 1;
        return fake.child;
      },
      log: recordingLog().log,
    });
    const first = host.endpointFor(brain);
    fake.ready();
    expect(await first).toEqual({
      threadUrl: 'ws://127.0.0.1:4000/collab/thread?project=projects%2Fnotes&token=t',
      apiBase: 'http://127.0.0.1:4000',
      token: 't',
    });
    await host.endpointFor({ ...brain, key: 'projects/other' });
    expect(forks).toBe(1);
    expect(fake.sent.map((m) => m.project.key)).toEqual(['projects/notes', 'projects/other']);
  });

  test('starts a new host after the old one exits', async () => {
    const first = fakeChild();
    const second = fakeChild();
    const queue = [first, second];
    let forks = 0;
    const host = createAgentHost({
      fork: () => {
        forks += 1;
        return (queue.shift() ?? second).child;
      },
      log: recordingLog().log,
    });
    const firstEndpoint = host.endpointFor(brain);
    first.ready();
    await firstEndpoint;
    first.exit();
    const secondEndpoint = host.endpointFor(brain);
    second.ready();
    await secondEndpoint;
    expect(forks).toBe(2);
  });

  test('a host that exits withdraws the chats it reported, so a replacement with no chats leaves none live', async () => {
    const first = fakeChild();
    const reports: (readonly unknown[])[] = [];
    const host = createAgentHost({
      fork: () => first.child,
      onChats: (chats) => reports.push(chats),
      log: recordingLog().log,
    });
    const endpoint = host.endpointFor(brain);
    first.ready();
    await endpoint;
    first.chats([
      {
        threadId: 'thread-1',
        title: 'Draft the launch note',
        agentId: 'claude',
        agentName: 'Claude',
        brain: { kind: 'folder', projectId: 'notes' },
        state: 'needs-you',
        lastActivityAt: 1,
      },
    ]);
    first.exit(1);
    expect(reports.at(-1)).toEqual([]);
  });

  test("a host warmed while the window's brain is still being looked up has started, and the request after the lookup uses it", async () => {
    const fake = fakeChild();
    let forks = 0;
    const host = createAgentHost({
      fork: () => {
        forks += 1;
        return fake.child;
      },
      log: recordingLog().log,
    });
    const lookup = Promise.withResolvers<AgentBrain>();
    host.warm();
    expect(forks).toBe(1);
    lookup.resolve(brain);
    const endpoint = host.endpointFor(await lookup.promise);
    fake.ready();
    expect(await endpoint).toMatchObject({ apiBase: 'http://127.0.0.1:4000' });
    expect(forks).toBe(1);
    expect(fake.sent).toEqual([{ type: 'register', project: brain }]);
  });

  test('warming and endpoint requests that overlap start one host and every request gets its endpoint', async () => {
    const fake = fakeChild();
    let forks = 0;
    const host = createAgentHost({
      fork: () => {
        forks += 1;
        return fake.child;
      },
      log: recordingLog().log,
    });
    const first = host.endpointFor(brain);
    host.warm();
    const second = host.endpointFor({ ...brain, key: 'projects/other' });
    host.warm();
    expect(forks).toBe(1);
    fake.ready();
    expect((await first)?.threadUrl).toContain('project=projects%2Fnotes');
    expect((await second)?.threadUrl).toContain('project=projects%2Fother');
    expect(forks).toBe(1);
  });

  test('a host that fails to start while warming is reported in the log like a failed request, and a later request starts it', async () => {
    const fake = fakeChild();
    const failure = new Error('spawn EACCES');
    let forks = 0;
    const { log, lines } = recordingLog();
    const host = createAgentHost({
      fork: () => {
        forks += 1;
        if (forks <= 2) throw failure;
        return fake.child;
      },
      log,
    });
    expect(() => host.warm()).not.toThrow();
    expect(lines).toEqual([
      expect.objectContaining({ level: 'warn', data: expect.objectContaining({ err: failure }) }),
    ]);
    await expect(host.endpointFor(brain)).rejects.toBe(failure);
    const endpoint = host.endpointFor(brain);
    fake.ready();
    expect(await endpoint).toMatchObject({ apiBase: 'http://127.0.0.1:4000' });
    expect(forks).toBe(3);
  });

  test('a host that exits before it is ready fails the requests waiting on it, and the next request starts a new host', async () => {
    const first = fakeChild();
    const second = fakeChild();
    const queue = [first, second];
    let forks = 0;
    const host = createAgentHost({
      fork: () => {
        forks += 1;
        return (queue.shift() ?? second).child;
      },
      log: recordingLog().log,
    });
    const waiting = host.endpointFor(brain);
    const alsoWaiting = host.endpointFor({ ...brain, key: 'projects/other' });
    first.exit(1);
    await expect(waiting).rejects.toThrow('exited with code 1');
    await expect(alsoWaiting).rejects.toThrow('exited with code 1');
    expect(first.sent).toEqual([]);
    const next = host.endpointFor(brain);
    second.ready();
    expect(await next).toMatchObject({ apiBase: 'http://127.0.0.1:4000' });
    expect(forks).toBe(2);
  });

  test('a warmed host that exits before it is ready, with nothing waiting on it, is reported in the log with its exit code, and a later request starts a new host', async () => {
    const first = fakeChild();
    const second = fakeChild();
    const queue = [first, second];
    let forks = 0;
    const { log, lines } = recordingLog();
    const host = createAgentHost({
      fork: () => {
        forks += 1;
        return (queue.shift() ?? second).child;
      },
      log,
    });
    host.warm();
    first.exit(3);
    expect(lines).toEqual([
      expect.objectContaining({ level: 'warn', data: expect.objectContaining({ code: 3 }) }),
    ]);
    const next = host.endpointFor(brain);
    second.ready();
    expect(await next).toMatchObject({ apiBase: 'http://127.0.0.1:4000' });
    expect(forks).toBe(2);
  });
});

describe('the agent catalog read in the main process', () => {
  test('answers the catalog with no brain registered, and the answer carries no host address or token', async () => {
    const fake = fakeChild();
    const asked: { url: string; authorization: string | null }[] = [];
    const catalog = {
      agents: [
        {
          source: 'registry',
          id: 'claude-acp',
          name: 'Claude Agent',
          version: '1.0.0',
          description: null,
          license: null,
          iconUrl: null,
          website: null,
          supported: true,
          featured: true,
          harness: null,
        },
      ],
      stale: false,
      registryUnreachable: false,
      maxThreads: 8,
    };
    const host = createAgentHost({
      fork: () => fake.child,
      fetchFrom: async (input, init) => {
        asked.push({
          url: String(input),
          authorization: new Headers(init?.headers).get('authorization'),
        });
        return Response.json(catalog);
      },
      log: recordingLog().log,
    });

    const answer = host.catalog();
    fake.ready();

    expect(await answer).toEqual(catalog);
    expect(asked.map(({ url }) => url)).toEqual([
      expect.stringMatching(/^http:\/\/127\.0\.0\.1:\d+\/v1\/local\/agents\/catalog$/),
    ]);
    expect(asked[0]?.authorization).toBe('Bearer t');
    expect(fake.sent).toEqual([]);
    expect(JSON.stringify(await answer)).not.toMatch(/127\.0\.0\.1|token/);
  });

  test('a refused catalog read fails instead of answering an empty list', async () => {
    const fake = fakeChild();
    const host = createAgentHost({
      fork: () => fake.child,
      fetchFrom: async () =>
        Response.json(
          { code: 'SERVICE_UNAVAILABLE', message: 'Agent registry unreachable.' },
          { status: 503 },
        ),
      log: recordingLog().log,
    });

    const answer = host.catalog();
    fake.ready();

    await expect(answer).rejects.toThrow('Agent registry unreachable.');
  });

  test('a host that never becomes ready, or never answers, fails the catalog read at the bound', async () => {
    vi.useFakeTimers();
    try {
      const silent = createAgentHost({ fork: () => fakeChild().child, log: recordingLog().log });
      const neverReady = expect(silent.catalog()).rejects.toThrow('did not answer in time');
      await vi.advanceTimersByTimeAsync(CATALOG_READ_TIMEOUT_MS);
      await neverReady;

      const fake = fakeChild();
      let aborted = false;
      const stalled = createAgentHost({
        fork: () => fake.child,
        fetchFrom: (_target, init) =>
          new Promise<Response>(() => {
            init?.signal?.addEventListener('abort', () => {
              aborted = true;
            });
          }),
        log: recordingLog().log,
      });
      const neverAnswers = expect(stalled.catalog()).rejects.toThrow('did not answer in time');
      fake.ready();
      await vi.advanceTimersByTimeAsync(CATALOG_READ_TIMEOUT_MS);
      await neverAnswers;
      expect(aborted).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  test('a host that exits before it is ready fails the catalog read with its exit code instead of the timeout, and the next read starts a new host', async () => {
    vi.useFakeTimers();
    onTestFinished(() => {
      vi.useRealTimers();
    });
    const first = fakeChild();
    const second = fakeChild();
    const queue = [first, second];
    let forks = 0;
    const catalog = { agents: [], stale: false, registryUnreachable: false, maxThreads: 8 };
    const host = createAgentHost({
      fork: () => {
        forks += 1;
        return (queue.shift() ?? second).child;
      },
      fetchFrom: async () => Response.json(catalog),
      log: recordingLog().log,
    });

    const failed = expect(host.catalog()).rejects.toThrow('exited with code 1');
    first.exit(1);
    await vi.advanceTimersByTimeAsync(CATALOG_READ_TIMEOUT_MS);
    await failed;

    const next = host.catalog();
    second.ready();
    expect(await next).toEqual(catalog);
    expect(forks).toBe(2);
  });
});

describe('forwardAgentHostOutput', () => {
  test("writes the host's log lines into the desktop log at their own level", async () => {
    const stdout = new PassThrough();
    const stderr = new PassThrough();
    const { lines, log } = recordingLog();
    const done = forwardAgentHostOutput({ stdout, stderr }, log);
    stdout.write(
      `${JSON.stringify({ level: 30, time: 1, pid: 7, hostname: 'h', name: 'agent-host', threadId: 't1', msToReady: 812, msg: '[acp-threads] agent ready' })}\n`,
    );
    stdout.write(
      `${JSON.stringify({ level: 40, time: 2, pid: 7, msg: 'project skill snapshot failed', reason: 'read-failed' })}\n`,
    );
    stdout.write(`${JSON.stringify({ level: 50, time: 3, pid: 7, msg: 'boom' })}\n`);
    stdout.write('not json\n');
    stderr.write('Error: spawn ENOENT\n');
    stdout.end();
    stderr.end();
    await done;
    expect(lines).toEqual([
      {
        level: 'info',
        data: { threadId: 't1', msToReady: 812, hostLogger: 'agent-host', hostPid: 7 },
        msg: '[acp-threads] agent ready',
      },
      {
        level: 'warn',
        data: { reason: 'read-failed', hostPid: 7 },
        msg: 'project skill snapshot failed',
      },
      { level: 'error', data: { hostPid: 7 }, msg: 'boom' },
      { level: 'info', data: { stream: 'stdout' }, msg: 'not json' },
      { level: 'warn', data: { stream: 'stderr' }, msg: 'Error: spawn ENOENT' },
    ]);
  });

  test('forwarded records drop fields the desktop logger owns, keep error objects intact and scrub secrets', async () => {
    const stdout = new PassThrough();
    const { lines, log } = recordingLog();
    const done = forwardAgentHostOutput({ stdout }, log);
    const err = { type: 'TypeError', message: 'bad', stack: 'TypeError: bad' };
    stdout.write(
      `${JSON.stringify({ level: 50, pid: 7, subsystem: 'x', runtime: 'y', trace_id: 'z', err, msg: 'failed' })}\n`,
    );
    stdout.write('Authorization: Bearer sk-ant-api03-abcdefghijklmnopqrstuvwxyz0123456789\n');
    stdout.write(`${'a'.repeat(20_000)}\n`);
    stdout.end();
    await done;
    expect(lines[0]).toEqual({ level: 'error', data: { hostErr: err, hostPid: 7 }, msg: 'failed' });
    expect(lines[1]?.msg).not.toContain('sk-ant-api03-abcdefghijklmnopqrstuvwxyz0123456789');
    expect(lines[2]?.msg.length).toBeLessThanOrEqual(8192);
  });

  test('a structured record larger than the cap keeps its level, message and attribution', async () => {
    const stdout = new PassThrough();
    const { lines, log } = recordingLog();
    const done = forwardAgentHostOutput({ stdout }, log);
    const key = `sk-proj-${'k'.repeat(24)}`;
    const err = {
      type: 'Error',
      message: 'spawn failed',
      stack: `Error: spawn failed\n${key}\n${'    at frame\n'.repeat(2_000)}`,
    };
    stdout.write(
      `${JSON.stringify({ level: 50, pid: 7, name: 'acp-threads', err, msg: 'agent spawn failed' })}\n`,
    );
    stdout.end();
    await done;
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({
      level: 'error',
      msg: 'agent spawn failed',
      data: { hostLogger: 'acp-threads', hostPid: 7 },
    });
    const forwarded = String(lines[0]?.data.hostFields);
    expect(forwarded.length).toBeLessThanOrEqual(8192);
    expect(forwarded).toContain('spawn failed');
    expect(forwarded).not.toContain(key);
  });

  test('a structured record with an oversized message is forwarded with the message capped', async () => {
    const stdout = new PassThrough();
    const { lines, log } = recordingLog();
    const done = forwardAgentHostOutput({ stdout }, log);
    stdout.write(`${JSON.stringify({ level: 40, pid: 7, msg: 'm'.repeat(20_000) })}\n`);
    stdout.end();
    await done;
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({ level: 'warn', data: { hostPid: 7 } });
    expect(lines[0]?.msg.length).toBeLessThanOrEqual(8192);
  });

  test('a failing output stream is logged and still settles', async () => {
    const stdout = new PassThrough();
    const { lines, log } = recordingLog();
    const done = forwardAgentHostOutput({ stdout }, log);
    stdout.destroy(new Error('EPIPE'));
    await done;
    expect(lines).toContainEqual(
      expect.objectContaining({ level: 'warn', msg: '[agent-host] output stream failed' }),
    );
  });

  test('a log call that throws does not stop forwarding', async () => {
    const stdout = new PassThrough();
    const { lines, log } = recordingLog();
    let calls = 0;
    const done = forwardAgentHostOutput(
      {
        stdout,
      },
      {
        ...log,
        info: (data, msg) => {
          calls += 1;
          if (calls === 1) throw new Error('sink closed');
          log.info(data, msg);
        },
      },
    );
    stdout.write('first\nsecond\n');
    stdout.end();
    await done;
    expect(lines).toEqual([
      expect.objectContaining({
        level: 'warn',
        msg: '[agent-host] output line could not be forwarded',
      }),
      { level: 'info', data: { stream: 'stdout' }, msg: 'second' },
    ]);
  });

  test('a host started without piped output forwards nothing', async () => {
    const { lines, log } = recordingLog();
    await forwardAgentHostOutput({ stdout: null, stderr: undefined }, log);
    expect(lines).toEqual([]);
  });
});

function terminalFolderRequests(sent: readonly AgentHostIncoming[]) {
  return sent.filter(
    (message): message is Extract<AgentHostIncoming, { type: 'prepare-terminal-session' }> =>
      message.type === 'prepare-terminal-session',
  );
}

describe('a terminal session folder the main process names, prepared by the agent host', () => {
  test('a request with no host running starts the host, hands it the brain, CLI and session, and answers with the folder it prepared', async () => {
    const fake = fakeChild();
    let forks = 0;
    const host = createAgentHost({
      fork: () => {
        forks += 1;
        return fake.child;
      },
      log: recordingLog().log,
    });
    const wineBrain = { ...brain, key: 'cloud:wine-id', stateDir: '/s/wine' };
    const sessionId = mintTerminalSessionId();

    const folder = host.terminalSession(wineBrain, 'codex', sessionId);
    expect(forks).toBe(1);
    fake.ready();
    await vi.waitFor(() => expect(terminalFolderRequests(fake.sent)).toHaveLength(1));
    const [request] = terminalFolderRequests(fake.sent);
    expect(request).toMatchObject({ project: wineBrain, cli: 'codex', sessionId });
    fake.answer({
      type: 'terminal-folder',
      requestId: request?.requestId ?? -1,
      folder: `/s/wine/terminal-sessions/${sessionId}/scratch`,
    });

    expect(await folder).toBe(`/s/wine/terminal-sessions/${sessionId}/scratch`);
    expect(forks).toBe(1);
  });

  test('two sessions answered in the opposite order each get their own folder', async () => {
    const fake = fakeChild();
    const host = createAgentHost({ fork: () => fake.child, log: recordingLog().log });
    const wineId = mintTerminalSessionId();
    const beerId = mintTerminalSessionId();
    const wine = host.terminalSession({ ...brain, key: 'cloud:wine-id' }, 'claude', wineId);
    const beer = host.terminalSession({ ...brain, key: 'cloud:wine-id' }, 'claude', beerId);
    fake.ready();
    await vi.waitFor(() => expect(terminalFolderRequests(fake.sent)).toHaveLength(2));
    const requests = terminalFolderRequests(fake.sent);
    const idFor = (sessionId: string) =>
      requests.find((request) => request.sessionId === sessionId)?.requestId ?? -1;

    fake.answer({ type: 'terminal-folder', requestId: idFor(beerId), folder: '/beer' });
    fake.answer({ type: 'terminal-folder', requestId: idFor(wineId), folder: '/wine' });

    expect(await Promise.all([wine, beer])).toEqual(['/wine', '/beer']);
  });

  test('a folder the host could not prepare fails the request with the reason the host gave', async () => {
    const fake = fakeChild();
    const host = createAgentHost({ fork: () => fake.child, log: recordingLog().log });
    const folder = host.terminalSession(brain, 'claude', mintTerminalSessionId());
    fake.ready();
    await vi.waitFor(() => expect(terminalFolderRequests(fake.sent)).toHaveLength(1));

    fake.answer({
      type: 'terminal-folder-failed',
      requestId: terminalFolderRequests(fake.sent)[0]?.requestId ?? -1,
      reason: "EACCES: permission denied, mkdir '/s/terminal-sessions'",
    });

    await expect(folder).rejects.toThrow('EACCES');
  });

  test('a host that exits before or after it is ready, without answering, fails the request, and the next request starts a new host', async () => {
    const first = fakeChild();
    const second = fakeChild();
    const third = fakeChild();
    const queue = [first, second, third];
    let forks = 0;
    const host = createAgentHost({
      fork: () => {
        forks += 1;
        return (queue.shift() ?? third).child;
      },
      log: recordingLog().log,
    });

    const beforeReady = host.terminalSession(brain, 'claude', mintTerminalSessionId());
    first.exit(1);
    await expect(beforeReady).rejects.toThrow('exited with code 1');
    expect(terminalFolderRequests(first.sent)).toEqual([]);

    const afterReady = host.terminalSession(brain, 'claude', mintTerminalSessionId());
    second.ready();
    await vi.waitFor(() => expect(terminalFolderRequests(second.sent)).toHaveLength(1));
    second.exit(9);
    await expect(afterReady).rejects.toThrow('exited with code 9');

    const next = host.terminalSession(brain, 'claude', mintTerminalSessionId());
    third.ready();
    await vi.waitFor(() => expect(terminalFolderRequests(third.sent)).toHaveLength(1));
    third.answer({
      type: 'terminal-folder',
      requestId: terminalFolderRequests(third.sent)[0]?.requestId ?? -1,
      folder: '/s/terminal-sessions/next/scratch',
    });
    expect(await next).toBe('/s/terminal-sessions/next/scratch');
    expect(forks).toBe(3);
  });

  test('a host that never becomes ready, or never answers, fails the request at the bound, and one that answers after its own skill read gave up is still heard', async () => {
    vi.useFakeTimers();
    onTestFinished(() => {
      vi.useRealTimers();
    });
    expect(TERMINAL_FOLDER_TIMEOUT_MS).toBeGreaterThan(BRAIN_SKILL_SNAPSHOT_TIMEOUT_MS);

    const silent = createAgentHost({ fork: () => fakeChild().child, log: recordingLog().log });
    const neverReady = expect(
      silent.terminalSession(brain, 'claude', mintTerminalSessionId()),
    ).rejects.toThrow('did not prepare the terminal folder in time');
    await vi.advanceTimersByTimeAsync(TERMINAL_FOLDER_TIMEOUT_MS);
    await neverReady;

    const mute = fakeChild();
    const stalled = createAgentHost({ fork: () => mute.child, log: recordingLog().log });
    const neverAnswers = expect(
      stalled.terminalSession(brain, 'claude', mintTerminalSessionId()),
    ).rejects.toThrow('did not prepare the terminal folder in time');
    mute.ready();
    await vi.advanceTimersByTimeAsync(TERMINAL_FOLDER_TIMEOUT_MS);
    await neverAnswers;

    const slow = fakeChild();
    const fallingBack = createAgentHost({ fork: () => slow.child, log: recordingLog().log });
    const folder = fallingBack.terminalSession(brain, 'claude', mintTerminalSessionId());
    slow.ready();
    await vi.advanceTimersByTimeAsync(BRAIN_SKILL_SNAPSHOT_TIMEOUT_MS);
    slow.answer({
      type: 'terminal-folder',
      requestId: terminalFolderRequests(slow.sent)[0]?.requestId ?? -1,
      folder: '/s/terminal-sessions/slow/scratch',
    });
    expect(await folder).toBe('/s/terminal-sessions/slow/scratch');
  });
});
