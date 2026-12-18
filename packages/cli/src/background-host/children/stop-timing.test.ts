import { type ChildProcess, spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SERVER_STOP_GRACE_MS } from '@inkeep/openknowledge-core/server';
import type { ImportedLocalBrain } from '@inkeep/openknowledge-local-brain';
import { isProcessAlive, PROTOCOL_VERSION, RUNTIME_VERSION } from '@inkeep/openknowledge-server';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { createHolderStop } from './brain-server-operation.ts';
import { createBrainSupervisor } from './supervisor.ts';

let root: string;
let pids: number[];
let children: ChildProcess[];

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'ok-stop-timing-')));
  pids = [];
  children = [];
});

afterEach(() => {
  for (const child of children)
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
  rmSync(root, { recursive: true, force: true });
});

const STUBBORN_SERVER = `
const { createServer } = require('node:http');
const { createHash } = require('node:crypto');
const { writeFileSync } = require('node:fs');
const { join } = require('node:path');
const [lockDir, marker, mode, brainId] = process.argv.slice(1);
process.on('SIGTERM', () => {
  writeFileSync(marker, String(Date.now()));
  if (mode === 'exit-on-term') process.exit(0);
});
if (mode === 'hang') writeFileSync(join(lockDir, 'retire.secret'), 'secret');
if (mode === 'drain') writeFileSync(join(lockDir, 'retire.secret'), 'secret');
if (mode === 'linger') writeFileSync(join(lockDir, 'retire.secret'), 'secret');
const server = createServer((request, response) => {
  if (mode === 'linger' && request.method === 'POST') {
    response.setHeader('content-type', 'application/json');
    response.end('{"accepted":true}');
    return;
  }
  if (mode === 'drain' && request.method === 'POST') {
    response.setHeader('content-type', 'application/json');
    response.end('{"accepted":true}');
    setTimeout(() => process.exit(0), 8000);
    return;
  }
  if (mode !== 'hang') response.end('{}');
});
server.on('upgrade', (request, socket) => {
  if (mode === 'hang') return;
  const accept = createHash('sha1')
    .update(request.headers['sec-websocket-key'] + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11')
    .digest('base64');
  socket.write('HTTP/1.1 101 Switching Protocols\\r\\nUpgrade: websocket\\r\\nConnection: Upgrade\\r\\nSec-WebSocket-Accept: ' + accept + '\\r\\n\\r\\n');
});
server.listen(0, '127.0.0.1', () => {
  if (mode === 'never-ready') {
    writeFileSync(marker + '.listening', '');
    return;
  }
  writeFileSync(join(lockDir, 'server.lock'), JSON.stringify({
    pid: process.pid,
    hostname: require('node:os').hostname(),
    channel: 'cloud',
    brainId,
    port: server.address().port,
    startedAt: new Date().toISOString(),
    worktreeRoot: lockDir,
  }));
});
`;

function folderBrain(): ImportedLocalBrain & { lockDir: string; projectRoot: string } {
  const brainRoot = join(root, 'notes');
  const lockDir = join(brainRoot, '.openknowledge', 'local');
  mkdirSync(lockDir, { recursive: true });
  return {
    kind: 'imported',
    scope: 'this-device',
    alias: 'notes',
    projectId: '0b86a54d-de9b-4e8e-b63c-7b9ed05a94db',
    directory: brainRoot,
    databasePath: join(lockDir, 'project.db'),
    contentRoot: brainRoot,
    projectRoot: brainRoot,
    lockDir,
  };
}

function isolated() {
  return {
    home: root,
    authorityRegistryPath: join(root, 'server-authority.sqlite'),
    stopHolder: createHolderStop(() => undefined),
  };
}

function stubbornSupervisor(
  brain: { lockDir: string; projectId: string },
  marker: string,
  mode = 'answer',
  log?: (message: string) => void,
) {
  return createBrainSupervisor({
    ...(log ? { log } : {}),
    ...isolated(),
    cliEntry: 'unused',
    channel: 'cloud',
    runtimeVersion: RUNTIME_VERSION,
    protocolVersion: PROTOCOL_VERSION,
    readyTimeoutMs: mode === 'never-ready' ? undefined : 15_000,
    spawn: (file, _args, options) => {
      const child = spawn(
        file,
        ['-e', STUBBORN_SERVER, brain.lockDir, marker, mode, brain.projectId],
        options,
      );
      children.push(child);
      if (child.pid) pids.push(child.pid);
      return child;
    },
  });
}

test('a brain server that refuses retire and ignores SIGTERM is killed 10 s after SIGTERM, and stop waits for it', async () => {
  const brain = folderBrain();
  const marker = join(root, 'sigterm');
  const supervisor = stubbornSupervisor(brain, marker);
  await supervisor.startFolder(brain);
  const [pid] = pids;
  const started = Date.now();
  const outcome = await supervisor.stop(brain.projectId);
  const elapsed = Date.now() - started;
  expect(outcome.kind).toBe('refused');
  expect(existsSync(marker)).toBe(true);
  expect(pid !== undefined && isProcessAlive(pid)).toBe(false);
  expect(elapsed).toBeGreaterThanOrEqual(10_000);
  expect(elapsed).toBeLessThan(13_000);
  expect(supervisor.status()[0]).toMatchObject({ serving: 'stopped', owner: null });
}, 60_000);

async function expectStopHeldUntilGitOperationEnds(
  brain: ReturnType<typeof folderBrain>,
  inProgress: string,
) {
  const marker = join(root, 'sigterm');
  const supervisor = stubbornSupervisor(brain, marker, 'exit-on-term');
  await supervisor.startFolder(brain);
  const [pid] = pids;
  expect(await supervisor.stop(brain.projectId)).toMatchObject({
    kind: 'refused',
    message: expect.stringContaining('git operation'),
  });
  expect(existsSync(marker)).toBe(false);
  expect(pid !== undefined && isProcessAlive(pid)).toBe(true);
  rmSync(inProgress, { recursive: true });
  await supervisor.stop(brain.projectId);
  expect(existsSync(marker)).toBe(true);
  expect(pid !== undefined && isProcessAlive(pid)).toBe(false);
}

test('a brain server is never stopped while its repository is mid rebase, and stops once it ends', async () => {
  const brain = folderBrain();
  const rebase = join(brain.projectRoot, '.git', 'rebase-merge');
  mkdirSync(rebase, { recursive: true });
  writeFileSync(join(brain.projectRoot, '.git', 'HEAD'), 'ref: refs/heads/main\n');
  await expectStopHeldUntilGitOperationEnds(brain, rebase);
}, 60_000);

test('a brain server is never stopped during a branch switch, and stops once it ends', async () => {
  const brain = folderBrain();
  mkdirSync(join(brain.projectRoot, '.git'), { recursive: true });
  writeFileSync(join(brain.projectRoot, '.git', 'HEAD'), 'ref: refs/heads/main\n');
  const indexLock = join(brain.projectRoot, '.git', 'index.lock');
  writeFileSync(indexLock, '');
  await expectStopHeldUntilGitOperationEnds(brain, indexLock);
}, 60_000);

test('a brain in a linked worktree is never stopped while that worktree is mid rebase', async () => {
  const brain = folderBrain();
  const worktreeGitDir = join(root, 'main-repo', '.git', 'worktrees', 'notes');
  mkdirSync(worktreeGitDir, { recursive: true });
  writeFileSync(join(worktreeGitDir, 'HEAD'), 'ref: refs/heads/notes\n');
  writeFileSync(join(worktreeGitDir, 'commondir'), '../..\n');
  writeFileSync(join(brain.projectRoot, '.git'), `gitdir: ${worktreeGitDir}\n`);
  const rebase = join(worktreeGitDir, 'rebase-merge');
  mkdirSync(rebase);
  await expectStopHeldUntilGitOperationEnds(brain, rebase);
}, 60_000);

test('stopping everything logs a brain server it left running and why', async () => {
  const brain = folderBrain();
  mkdirSync(join(brain.projectRoot, '.git', 'rebase-merge'), { recursive: true });
  writeFileSync(join(brain.projectRoot, '.git', 'HEAD'), 'ref: refs/heads/main\n');
  const logged: string[] = [];
  const supervisor = stubbornSupervisor(brain, join(root, 'sigterm'), 'answer', (message) =>
    logged.push(message),
  );
  await supervisor.startFolder(brain);
  await supervisor.stopAll();
  expect(logged).toContainEqual(expect.stringMatching(/^did not stop notes: .*git operation/));
}, 60_000);

test('a forced stop logs each signal it sends, with the pid and why', async () => {
  const brain = folderBrain();
  const logged: string[] = [];
  const supervisor = stubbornSupervisor(brain, join(root, 'sigterm'), 'answer', (message) =>
    logged.push(message),
  );
  await supervisor.startFolder(brain);
  const [pid] = pids;
  await supervisor.stopAll();
  expect(pid !== undefined && isProcessAlive(pid)).toBe(false);
  expect(logged.filter((line) => line.startsWith('sent '))).toEqual([
    `sent SIGTERM to notes's server (pid ${pid}) because the stop request ended refused (not-asked)`,
    `sent SIGKILL to notes's server (pid ${pid}) because the stop request ended refused (not-asked) and it had not exited ${SERVER_STOP_GRACE_MS} ms after SIGTERM`,
  ]);
}, 60_000);

test('a start that times out logs the signal it sends to end the server, with the pid', async () => {
  const brain = folderBrain();
  const logged: string[] = [];
  const supervisor = createBrainSupervisor({
    ...isolated(),
    log: (message) => logged.push(message),
    cliEntry: 'unused',
    channel: 'cloud',
    runtimeVersion: RUNTIME_VERSION,
    protocolVersion: PROTOCOL_VERSION,
    readyTimeoutMs: 200,
    spawn: (file, _args, options) => {
      const child = spawn(file, ['-e', 'setInterval(() => undefined, 60_000)'], options);
      children.push(child);
      if (child.pid) pids.push(child.pid);
      return child;
    },
  });
  await expect(supervisor.startFolder(brain)).rejects.toThrow(/did not become ready/);
  const [pid] = pids;
  expect(pid !== undefined && isProcessAlive(pid)).toBe(false);
  expect(logged.filter((line) => line.startsWith('sent '))).toEqual([
    expect.stringMatching(
      new RegExp(
        `^sent SIGTERM to notes's server \\(pid ${pid}\\) because it did not become ready within \\d+ ms$`,
      ),
    ),
  ]);
}, 30_000);

test('a brain server that accepts the stop request but never answers is still stopped inside the exit budget', async () => {
  const brain = folderBrain();
  const marker = join(root, 'sigterm');
  const supervisor = stubbornSupervisor(brain, marker, 'hang');
  await supervisor.startFolder(brain);
  const [pid] = pids;
  const started = Date.now();
  await supervisor.stop(brain.projectId);
  expect(Date.now() - started).toBeLessThan(18_000);
  expect(existsSync(marker)).toBe(true);
  expect(pid !== undefined && isProcessAlive(pid)).toBe(false);
}, 40_000);

test('a brain server still draining its head batch after accepting the stop is not signalled', async () => {
  const brain = folderBrain();
  const marker = join(root, 'sigterm');
  const supervisor = stubbornSupervisor(brain, marker, 'drain');
  await supervisor.startFolder(brain);
  const [pid] = pids;
  await supervisor.stop(brain.projectId);
  expect(existsSync(marker)).toBe(false);
  expect(pid !== undefined && isProcessAlive(pid)).toBe(false);
}, 40_000);

test('stopping everything also stops a brain server that is still starting', async () => {
  const brain = folderBrain();
  const marker = join(root, 'sigterm');
  const supervisor = stubbornSupervisor(brain, marker, 'never-ready');
  let startError: unknown;
  const starting = supervisor.startFolder(brain).catch((error: unknown) => {
    startError = error;
  });
  let pid: number;
  try {
    pid = await vi.waitUntil(
      () => {
        if (startError !== undefined) throw startError;
        return existsSync(`${marker}.listening`) && pids[0];
      },
      { timeout: 10_000 },
    );
  } finally {
    await supervisor.stopAll();
  }
  expect(isProcessAlive(pid)).toBe(false);
  await starting;
  expect(startError).toMatchObject({ message: expect.stringContaining('it is stopping') });
}, 40_000);

test('adopting an older server that accepts retire but never exits waits only the stop budget, then refuses to adopt it', async () => {
  const brain = folderBrain();
  const marker = join(root, 'sigterm');
  const older = stubbornSupervisor(brain, marker, 'linger');
  const url = await older.startFolder(brain);
  const logged: string[] = [];
  const newer = createBrainSupervisor({
    ...isolated(),
    cliEntry: 'unused',
    channel: 'cloud',
    runtimeVersion: RUNTIME_VERSION,
    protocolVersion: PROTOCOL_VERSION,
    log: (message) => logged.push(message),
    spawn: () => {
      throw new Error('the newer supervisor must not spawn');
    },
  });
  expect(url).toMatch(/^http/);
  const started = Date.now();
  await expect(newer.startFolder(brain)).rejects.toThrow('an older server is still shutting down');
  expect(Date.now() - started).toBeLessThan(20_000);
  expect(newer.status()[0]).toMatchObject({ serving: 'stopped' });
  expect(logged).toEqual(
    expect.arrayContaining([expect.stringContaining('is still shutting down')]),
  );
}, 40_000);
