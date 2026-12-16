import { fork } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { brainLockDir } from '@inkeep/openknowledge-core/brain-discovery';
import { CONNECTION_TYPE_HEADER } from '@inkeep/openknowledge-core/client-version';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { expect, onTestFinished, test, vi } from 'vitest';
import { expectBrainDiagnostics } from '../support/brain-diagnostics.test-helper.ts';

test('two independent agents cold-start one folder and share the winning server', async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'ok-mcp-cold-start-')));
  const stopWorkers: (() => Promise<void>)[] = [];
  let workersClosed: Promise<unknown> | undefined;
  const stopAndDrainWorkers = () =>
    (workersClosed ??= Promise.all(stopWorkers.map((stop) => stop())));
  onTestFinished(async () => {
    await stopAndDrainWorkers();
    await rm(root, { recursive: true, force: true });
  });
  const brain = join(root, 'project');
  const home = join(root, 'home');
  await mkdir(join(brain, '.openknowledge'), { recursive: true });
  await mkdir(home);
  await writeFile(join(brain, '.openknowledge/config.yml'), 'validation:\n  links: 42\n');
  await writeFile(join(brain, 'hello.md'), '# Cold start\n');
  const lockPath = join(brainLockDir(brain, 'folder', home), 'server.lock');
  const readLock = async () =>
    JSON.parse(await readFile(lockPath, 'utf-8')) as {
      pid: number;
      port: number;
      worktreeRoot: string;
    };
  const workers = Array.from({ length: 2 }, () => {
    const messages: {
      waiting?: boolean;
      pid?: number;
      url?: string;
      error?: string;
      exited?: boolean;
      code?: number | null;
      signal?: NodeJS.Signals;
      phase?: string;
    }[] = [];
    let stderr = '';
    const child = fork(
      fileURLToPath(new URL('./_helpers/mcp-start-worker.ts', import.meta.url)),
      [brain],
      {
        cwd: root,
        execArgv: ['--conditions=development'],
        env: {
          ...process.env,
          HOME: home,
          USERPROFILE: home,
          OK_CONSOLE_LEVEL: 'silent',
          OPENKNOWLEDGE_CHANNEL: 'stable',
        },
        stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
      },
    );
    let didClose = false;
    const closed = new Promise<void>((resolve) => {
      child.once('close', () => {
        didClose = true;
        resolve();
      });
    });
    stopWorkers.push(() => {
      if (child.connected) child.send('stop');
      return closed;
    });
    child.on('error', (error) => messages.push({ error: error.message }));
    const { promise: serverExit, resolve: serverExited } = Promise.withResolvers<
      number | null | undefined
    >();
    child.on('message', (message) => {
      const received = message as (typeof messages)[number];
      messages.push(received);
      if (received.exited) serverExited(received.code);
    });
    child.stderr?.on('data', (chunk: Buffer) => {
      stderr += chunk.toString();
    });
    const readiness = () => {
      if (!child.connected || messages.some((m) => m.error !== undefined || m.exited || m.url))
        return 'failed';
      return messages.some((m) => m.waiting) ? 'waiting' : 'pending';
    };
    return {
      child,
      messages,
      readiness,
      serverExit,
      stderr: () => stderr,
      isClosed: () => didClose,
    };
  });
  const snapshotWorkers = () =>
    workers.map(({ child, messages, stderr, isClosed }) => ({
      pid: child.pid,
      connected: child.connected,
      code: child.exitCode,
      signal: child.signalCode,
      messages: [...messages],
      readStderr: stderr,
      isClosed,
    }));
  const diagnostics = (snapshot = snapshotWorkers()) =>
    JSON.stringify(
      snapshot.map(({ readStderr, isClosed, ...state }) => ({
        ...state,
        stderr: readStderr(),
        stderrComplete: isClosed(),
      })),
    );
  const readinessFailureDiagnostics = async () => {
    const snapshot = snapshotWorkers();
    const { promise: graceExpired, resolve: expireGrace } = Promise.withResolvers<void>();
    const deadline = setTimeout(expireGrace, 5_000);
    try {
      await Promise.race([stopAndDrainWorkers(), graceExpired]);
    } finally {
      clearTimeout(deadline);
    }
    for (const { child } of workers) {
      if (child.pid !== undefined && child.exitCode === null && child.signalCode === null) {
        child.kill('SIGKILL');
      }
    }
    return diagnostics(snapshot);
  };
  const states = await vi
    .waitUntil(
      () => {
        const current = workers.map((worker) => worker.readiness());
        return current.includes('failed') || !current.includes('pending') ? current : undefined;
      },
      { timeout: 30_000 },
    )
    .catch(async (cause: unknown) => {
      throw new Error(
        `MCP workers did not reach the start barrier within 30s: ${await readinessFailureDiagnostics()}`,
        { cause },
      );
    });
  const barrierDiagnostics = states.includes('failed')
    ? await readinessFailureDiagnostics()
    : diagnostics();
  expect(states, barrierDiagnostics).toEqual(['waiting', 'waiting']);
  const clients: Client[] = [];
  try {
    expect(existsSync(lockPath)).toBe(false);
    for (const worker of workers) worker.child.send('start');
    await expect
      .poll(
        () =>
          workers.every((worker) =>
            worker.messages.some((message) => message.url || message.error),
          ),
        { timeout: 70_000 },
      )
      .toBe(true);
    for (const worker of workers)
      expect(
        worker.messages.find((message) => message.error),
        worker.stderr(),
      ).toBeUndefined();
    const urls = workers.map((worker) => worker.messages.find((message) => message.url)?.url);
    expect(urls[0]).toBeDefined();
    expect(urls[1]).toBe(urls[0]);
    await expect
      .poll(
        () =>
          workers.flatMap((worker) => worker.messages.filter((message) => message.exited)).length,
        { timeout: 15_000 },
      )
      .toBe(1);
    const winner = await readLock();
    expect(
      workers.flatMap((worker) => worker.messages.filter((message) => message.exited)),
    ).toEqual([{ exited: true, code: 75 }]);
    expect(winner, diagnostics()).not.toBeNull();
    expect(winner?.port).toBeGreaterThan(0);
    expect(
      workers.flatMap((worker) =>
        worker.messages.filter((message) => message.waiting).map((message) => message.pid),
      ),
    ).toContain(winner?.pid);
    for (const url of urls) {
      if (!url) throw new Error('Missing server URL');
      const endpoint = url.replace(/\/mcp$/, '/brain-mcp');
      await expect
        .poll(
          async () => {
            const response = await fetch(endpoint, {
              method: 'POST',
              headers: {
                'content-type': 'application/json',
                accept: 'application/json, text/event-stream',
                [CONNECTION_TYPE_HEADER]: 'local_mcp',
              },
              body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
            });
            await response.body?.cancel();
            return response.status;
          },
          { timeout: 15_000 },
        )
        .toBe(200);
      const client = new Client({ name: 'cold-start-test', version: '1.0.0' });
      clients.push(client);
      await client.connect(
        new StreamableHTTPClientTransport(new URL(endpoint), {
          requestInit: { headers: { [CONNECTION_TYPE_HEADER]: 'local_mcp' } },
        }),
      );
      const read = await client.callTool({ name: 'exec', arguments: { command: 'cat hello.md' } });
      expect(read.isError, JSON.stringify(read)).not.toBe(true);
      expect(JSON.stringify(read)).toContain('# Cold start');
      const write = await client.callTool({
        name: 'exec',
        arguments: { command: `echo agent-${clients.length} > agent-${clients.length}.md` },
      });
      expect(write.isError, JSON.stringify(write)).not.toBe(true);
    }
    for (const client of clients) {
      const both = await client.callTool({
        name: 'exec',
        arguments: { command: 'cat agent-1.md agent-2.md' },
      });
      expect(both.isError, JSON.stringify(both)).not.toBe(true);
      expect(JSON.stringify(both)).toContain('agent-1');
      expect(JSON.stringify(both)).toContain('agent-2');
    }
    expect((await readLock()).pid).toBe(winner.pid);
    expect(winner.worktreeRoot).toBe(brain);
    expect(workers.map((worker) => worker.stderr()).join('\n')).toContain(
      `${join(brain, '.openknowledge/config.yml')}: the value of validation.links can't be used`,
    );
    await expectBrainDiagnostics(brain, home);
    const renamed = join(root, 'renamed');
    await rename(brain, renamed);
    expect(await Promise.all(workers.map((worker) => worker.serverExit))).toContain(66);
    for (const name of ['hello', 'agent-1', 'agent-2']) {
      expect(await readFile(join(renamed, `${name}.md`), 'utf8')).toContain(
        name === 'hello' ? '# Cold start' : name,
      );
    }
  } finally {
    await Promise.allSettled(clients.map((client) => client.close()));
  }
}, 120_000);
