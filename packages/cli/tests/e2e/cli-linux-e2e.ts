import { type ChildProcess, execFileSync, spawn, spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { connect } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { brainLockDir, brainStateRoot } from '@inkeep/openknowledge-core/brain-discovery';
import { getMachineId } from '@inkeep/openknowledge-server';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import {
  legacyServerLock,
  lockWrittenBeforeProcessStarted,
  ownedProcessHasExited,
  startOwnedProcess,
  stopOwnedProcess,
} from '../../../../test-support/owned-process.test-helper.ts';
import { readyCloudBrain } from '../../src/brain/brain-server.test-helper.ts';
import { initFolderInChild } from '../../src/commands/init-folder.test-helper.ts';
import { installPackedCli } from './packed-install.test-helper';

const HERE = dirname(fileURLToPath(import.meta.url));
const CLI_PKG_DIR = resolve(HERE, '..', '..');
const WORKSPACE_DIST_CLI = join(CLI_PKG_DIR, 'dist', 'cli.mjs');
const NODE = process.execPath.includes('bun') ? 'node' : process.execPath;
const SUT_MODE = process.env.OK_E2E_SUT === 'workspace' ? 'workspace' : 'packed';
const E2E_HOME = mkdtempSync(join(tmpdir(), 'ok-e2e-home-'));
const LOCKED_PACKED_INSTALL =
  SUT_MODE === 'packed' && (process.env.OK_CLI_E2E_INSTALL_MODE ?? 'locked') === 'locked';
const HERMETIC_ENV = { HOME: E2E_HOME, USERPROFILE: E2E_HOME } as const;
const START_PORT = Number(process.env.OK_E2E_PORT ?? 13581);

type Acquisition = Awaited<ReturnType<typeof installPackedCli>>['acquisition'];

interface Harness {
  cliPath: string;
  binShim: string | null;
  installPrefix: string | null;
  packDest: string | null;
  acquisition: Acquisition;
  contentDir: string;
  lockPath: string;
  server: ChildProcess | null;
}

const H: Harness = {
  cliPath: '',
  binShim: null,
  installPrefix: null,
  packDest: null,
  acquisition: null,
  contentDir: '',
  lockPath: '',
  server: null,
};

function progressOf(acquisition: Acquisition, status: string) {
  return acquisition?.progress.get(status) ?? new Set<string>();
}

interface CliRunResult {
  status: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
}

function runOk(
  args: string[],
  opts: { cwd?: string; timeoutMs?: number; env?: NodeJS.ProcessEnv } = {},
): CliRunResult {
  const r = spawnSync(NODE, [H.cliPath, ...args], {
    cwd: opts.cwd ?? H.contentDir,
    timeout: opts.timeoutMs ?? 30_000,
    encoding: 'utf8',
    env: { ...process.env, ...HERMETIC_ENV, ...opts.env },
  });
  return {
    status: r.status,
    signal: r.signal,
    stdout: r.stdout ?? '',
    stderr: r.stderr ?? '',
  };
}

async function waitFor(
  predicate: () => boolean | Promise<boolean>,
  { timeoutMs = 30_000, intervalMs = 250 } = {},
): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return true;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  return false;
}

function tcpConnect(host: string, port: number, timeoutMs: number): Promise<boolean> {
  return new Promise((res) => {
    const sock = connect({ host, port });
    const done = (ok: boolean) => {
      sock.destroy();
      res(ok);
    };
    sock.setTimeout(timeoutMs);
    sock.once('connect', () => done(true));
    sock.once('timeout', () => done(false));
    sock.once('error', () => done(false));
  });
}

async function tcpReachable(port: number, timeoutMs = 2000): Promise<boolean> {
  const [v4, v6] = await Promise.all([
    tcpConnect('127.0.0.1', port, timeoutMs),
    tcpConnect('::1', port, timeoutMs),
  ]);
  return v4 || v6;
}

function readLockPort(): number | null {
  if (!existsSync(H.lockPath)) return null;
  try {
    const meta = JSON.parse(readFileSync(H.lockPath, 'utf8')) as { port?: number };
    return typeof meta.port === 'number' ? meta.port : null;
  } catch {
    return null;
  }
}

async function connectMcp(name: string): Promise<Client> {
  const transport = new StdioClientTransport({
    command: NODE,
    args: [H.cliPath, 'mcp'],
    cwd: H.contentDir,
    env: { ...process.env, ...HERMETIC_ENV } as Record<string, string>,
  });
  const client = new Client({ name, version: '0.0.0' });
  await client.connect(transport);
  return client;
}

interface ExecResult {
  readonly stdout?: string;
  readonly wrote?: ReadonlyArray<{ readonly path: string; readonly op: string }>;
  readonly advisories?: ReadonlyArray<{
    readonly path: string;
    readonly warnings: ReadonlyArray<{ readonly code: string; readonly detail: string }>;
  }>;
}

async function execCommand(
  client: Client,
  command: string,
  extra: { readonly stdin?: string } = {},
): Promise<ExecResult> {
  const result = (await client.callTool({
    name: 'exec',
    arguments: { command, ...extra },
  })) as { isError?: boolean; structuredContent?: ExecResult };
  expect(result.isError ?? false, JSON.stringify(result)).toBe(false);
  expect(result.structuredContent, JSON.stringify(result)).toBeDefined();
  return result.structuredContent as ExecResult;
}

function wrotePaths(result: ExecResult): string[] {
  return (result.wrote ?? []).map((entry) => entry.path);
}

function mermaidWarnings(result: ExecResult, path: string) {
  const advisory = (result.advisories ?? []).find((entry) => entry.path === path);
  expect(advisory, `no advisory for ${path}: ${JSON.stringify(result)}`).toBeDefined();
  return (advisory?.warnings ?? []).filter((warning) => warning.code === 'mermaid_parse_error');
}

beforeAll(async () => {
  if (!existsSync(WORKSPACE_DIST_CLI)) {
    throw new Error(
      `Missing ${WORKSPACE_DIST_CLI}. Run \`pnpm exec turbo run build --filter=@inkeep/openknowledge\` before this smoke.`,
    );
  }

  if (SUT_MODE === 'packed') {
    const packDest = mkdtempSync(join(tmpdir(), 'ok-e2e-pack-'));
    H.packDest = packDest;
    H.installPrefix = mkdtempSync(join(tmpdir(), 'ok-e2e-install-'));
    const installed = await installPackedCli({
      packageDir: CLI_PKG_DIR,
      packDest,
      installPrefix: H.installPrefix,
    });
    H.cliPath = installed.cliPath;
    H.binShim = installed.binShim;
    H.acquisition = installed.acquisition;
  } else {
    H.cliPath = WORKSPACE_DIST_CLI;
  }

  H.contentDir = mkdtempSync(join(tmpdir(), 'ok-e2e-content-'));
  execFileSync('git', ['init', '-q'], { cwd: H.contentDir });
  execFileSync('git', ['config', 'user.email', 'e2e@ok.test'], { cwd: H.contentDir });
  execFileSync('git', ['config', 'user.name', 'OK E2E'], { cwd: H.contentDir });
  H.lockPath = join(brainLockDir(H.contentDir, 'folder', E2E_HOME), 'server.lock');
}, 240_000);

afterAll(async () => {
  if (H.server && H.server.exitCode === null) {
    H.server.kill('SIGKILL');
  }
  for (const dir of [H.contentDir, H.installPrefix, H.packDest, E2E_HOME]) {
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe(`CLI Linux e2e (${SUT_MODE} SUT)`, () => {
  test.runIf(SUT_MODE === 'packed')(
    'one terminal interrupt reports the installed upload disposition',
    () => {
      if (!H.binShim) throw new Error('The packaged CLI has no executable');
      const result = JSON.parse(
        execFileSync(
          '/usr/bin/python3',
          [
            join(HERE, '../fixtures/packed-upload-interrupt.py'),
            H.binShim,
            dirname(process.execPath),
            '30',
            JSON.stringify(readyCloudBrain('', 'sample')),
          ],
          { encoding: 'utf8' },
        ),
      );
      expect(result).toMatchObject({
        part: true,
        observed: true,
        dispatched: true,
        exited: true,
        exit: 130,
      });
      expect(result.events).toEqual([
        ['status', 'synthetic-upload'],
        ['delete', 'synthetic-upload'],
      ]);
      expect(result.terminal).toContain('it was discarded and nothing was added to the brain');
    },
    35_000,
  );

  test('1. install fidelity: the bin runs under Node and ships its UI + assets', () => {
    const v = runOk(['--version'], { cwd: CLI_PKG_DIR });
    expect(v.status).toBe(0);
    expect(v.stdout.trim()).toMatch(/\d+\.\d+\.\d+/);

    if (SUT_MODE === 'packed') {
      const installed = dirname(dirname(H.cliPath));
      expect(existsSync(join(installed, 'dist', 'public'))).toBe(true);
      expect(existsSync(join(installed, 'dist', 'assets', 'skills'))).toBe(true);
      expect(H.binShim && existsSync(H.binShim)).toBe(true);
    }
  });

  test.skipIf(!LOCKED_PACKED_INSTALL)(
    '1b. a second install of the same packed CLI takes the warm-store path and its bin runs',
    async () => {
      const installPrefix = mkdtempSync(join(tmpdir(), 'ok-e2e-warm-install-'));
      try {
        const installation = installPackedCli({
          packageDir: CLI_PKG_DIR,
          packDest: H.packDest as string,
          installPrefix,
        });
        await expect(installation).resolves.toMatchObject({ binShim: expect.any(String) });
        const { binShim, acquisition } = await installation;

        const version = spawnSync(binShim, ['--version'], {
          cwd: installPrefix,
          timeout: 30_000,
          encoding: 'utf8',
          env: { ...process.env, ...HERMETIC_ENV },
        });
        expect(version.status, version.stderr).toBe(0);
        expect(version.stdout.split('\n')[0]).toMatch(/^\d+\.\d+\.\d+\S*$/);

        const acquired = new Set([
          ...progressOf(H.acquisition, 'fetched'),
          ...progressOf(H.acquisition, 'found_in_store'),
        ]);
        expect(progressOf(acquisition, 'found_in_store')).toContain('file:cli.tgz');
        expect(progressOf(acquisition, 'found_in_store')).toEqual(acquired);
        expect(acquisition?.fetchStarts).toEqual(new Set());
        expect(progressOf(acquisition, 'fetched')).toEqual(new Set());
      } finally {
        rmSync(installPrefix, { recursive: true, force: true });
      }
    },
    240_000,
  );

  test('2. the content dir is set up as a brain', () => {
    const r = initFolderInChild(H.contentDir, {
      env: { ...process.env, ...HERMETIC_ENV },
      timeout: 60_000,
    });
    expect(r.status, r.stderr).toBe(0);
    expect(existsSync(join(brainStateRoot(H.contentDir, E2E_HOME), '.openknowledge'))).toBe(true);
    expect(existsSync(join(H.contentDir, '.openknowledge'))).toBe(false);
  });

  test('3. openknowledge start boots, writes server.lock with a port, and serves HTTP', async () => {
    H.server = spawn(NODE, [H.cliPath, 'start', '--port', String(START_PORT)], {
      cwd: H.contentDir,
      env: { ...process.env, ...HERMETIC_ENV },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let serverLog = '';
    H.server.stdout?.on('data', (d) => {
      serverLog += d;
    });
    H.server.stderr?.on('data', (d) => {
      serverLog += d;
    });

    const lockReady = await waitFor(() => (readLockPort() ?? 0) > 0, { timeoutMs: 45_000 });
    const lockState = !existsSync(H.lockPath)
      ? 'lock file never appeared'
      : `lock file exists but unreadable: ${readFileSync(H.lockPath, 'utf8').slice(0, 200)}`;
    expect(lockReady, `${lockState}\nServer log:\n${serverLog}`).toBe(true);

    const port = readLockPort();
    expect(port).toBe(START_PORT);
    expect(H.server.exitCode, 'server exited during startup').toBeNull();

    const reachable = await waitFor(() => tcpReachable(port as number), { timeoutMs: 15_000 });
    expect(reachable, 'server port never accepted a TCP connection').toBe(true);
  }, 70_000);

  test('4. openknowledge mcp answers a stdio round-trip: tools/list + exec write + read-back', async () => {
    const client = await connectMcp('ok-e2e');
    try {
      const tools = await client.listTools();
      const names = new Set(tools.tools.map((t) => t.name));
      for (const required of ['brains', 'exec', 'search']) {
        expect(names.has(required), `MCP tool "${required}" missing`).toBe(true);
      }

      const marker = `e2e-marker-${START_PORT}`;
      const written = await execCommand(client, 'mkdir -p e2e && cat > e2e/smoke.md', {
        stdin: `# Smoke\n\n${marker}\n`,
      });
      expect(wrotePaths(written), JSON.stringify(written)).toContain('/brain/e2e/smoke.md');

      const read = await execCommand(client, 'cat e2e/smoke.md');
      expect(read.stdout).toContain(marker);
    } finally {
      await client.close().catch(() => {});
    }
  }, 60_000);

  test('4b. bundled mermaid validator reports an unrenderable fence through the packed bin', async () => {
    const client = await connectMcp('ok-e2e-mermaid');
    try {
      const bad = await execCommand(client, 'mkdir -p e2e && cat > e2e/mermaid-smoke.md', {
        stdin: '# Smoke\n\n```mermaid\nsequenceDiagram\n  A->>B: hi; there\n```\n',
      });
      const badWarnings = mermaidWarnings(bad, '/brain/e2e/mermaid-smoke.md');
      expect(badWarnings, JSON.stringify(bad)).toHaveLength(1);
      expect(badWarnings[0]?.detail).toContain('Parse error');

      const edited = await execCommand(
        client,
        "sed -i 's/^# Smoke$/# Smoke (edited)/' e2e/mermaid-smoke.md",
      );
      expect(wrotePaths(edited), JSON.stringify(edited)).toContain('/brain/e2e/mermaid-smoke.md');
      expect(
        mermaidWarnings(edited, '/brain/e2e/mermaid-smoke.md'),
        JSON.stringify(edited),
      ).toHaveLength(1);

      const both = await execCommand(
        client,
        "cat > e2e/mermaid-batch-ok.md <<'EOF_OK'\n```mermaid\ngraph LR\n  A-->B\n```\nEOF_OK\ncat > e2e/mermaid-batch-bad.md <<'EOF_BAD'\n```mermaid\nsequenceDiagram\n  A->>B: x; y\n```\nEOF_BAD",
      );
      expect(wrotePaths(both), JSON.stringify(both)).toEqual(
        expect.arrayContaining([
          '/brain/e2e/mermaid-batch-ok.md',
          '/brain/e2e/mermaid-batch-bad.md',
        ]),
      );
      expect(mermaidWarnings(both, '/brain/e2e/mermaid-batch-ok.md'), JSON.stringify(both)).toEqual(
        [],
      );
      expect(
        mermaidWarnings(both, '/brain/e2e/mermaid-batch-bad.md'),
        JSON.stringify(both),
      ).toHaveLength(1);
    } finally {
      await client.close().catch(() => {});
    }
  }, 60_000);

  test('5. file-watcher ingests an external disk write (inotify on Linux)', async () => {
    const marker = `okwatchprobe${START_PORT}`;
    writeFileSync(
      join(H.contentDir, `${marker}.md`),
      `---\ntitle: Watcher Probe\n---\n\n# Watcher Probe\n\n${marker} body sentinel\n`,
    );

    let lastPoll = '';
    const found = await waitFor(
      async () => {
        const res = await fetch(`http://127.0.0.1:${START_PORT}/v1/brains/local/search`, {
          method: 'QUERY',
          headers: { 'openknowledge-connection-type': 'cli', 'content-type': 'application/json' },
          body: JSON.stringify({ query: marker, intent: 'full_text' }),
        });
        const text = await res.text();
        lastPoll = `${res.status} ${text.slice(0, 200)}`;
        if (!res.ok) return false;
        const body = JSON.parse(text) as { items: Array<{ path: string }> };
        return body.items.some((item) => item.path === `${marker}.md`);
      },
      { timeoutMs: 20_000, intervalMs: 500 },
    );
    expect(
      found,
      `file-watcher never surfaced the disk-dropped doc via search\nLast search response: ${lastPoll}`,
    ).toBe(true);
  }, 40_000);

  test('7. shutdown releases the server lock', async () => {
    expect(H.server).not.toBeNull();
    const server = H.server as ChildProcess;
    const exited = new Promise<void>((res) => server.once('exit', () => res()));
    server.kill('SIGTERM');
    const cleanExit = await Promise.race([
      exited.then(() => true),
      new Promise<boolean>((r) => setTimeout(() => r(false), 10_000)),
    ]);
    expect(cleanExit, 'server did not exit within 10s of SIGTERM').toBe(true);

    const lockGone = await waitFor(() => !existsSync(H.lockPath), { timeoutMs: 5_000 });
    expect(lockGone, 'server.lock was not released on shutdown').toBe(true);
  }, 20_000);

  test('8. a lock whose pid now belongs to another process is replaced at start and never signalled', async () => {
    const brainDir = realpathSync(mkdtempSync(join(tmpdir(), 'ok-e2e-reused-pid-')));
    const lockPath = join(brainLockDir(brainDir, 'folder', E2E_HOME), 'server.lock');
    const standIn = await startOwnedProcess();
    let server: ChildProcess | null = null;
    let serverLog = '';
    try {
      execFileSync('git', ['init', '-q'], { cwd: brainDir });
      const setUp = initFolderInChild(brainDir, {
        env: { ...process.env, ...HERMETIC_ENV },
        timeout: 60_000,
      });
      expect(setUp.status, setUp.stderr).toBe(0);
      mkdirSync(dirname(lockPath), { recursive: true });
      writeFileSync(
        lockPath,
        JSON.stringify(
          legacyServerLock({
            pid: standIn.pid,
            startedAt: lockWrittenBeforeProcessStarted(standIn),
            machineId: getMachineId(E2E_HOME),
            worktreeRoot: brainDir,
          }),
        ),
        { mode: 0o600 },
      );

      const health = runOk(['diagnose', 'health', '--check', 'server-lock', '--json'], {
        cwd: brainDir,
      });
      expect(health.status, health.stderr).toBe(0);
      expect(JSON.parse(health.stdout)).toMatchObject({
        name: 'server-lock',
        status: 'warn',
        summary: `stale lock; recorded pid ${standIn.pid} now belongs to another process`,
      });

      server = spawn(NODE, [H.cliPath, 'start'], {
        cwd: brainDir,
        env: { ...process.env, ...HERMETIC_ENV },
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      server.stdout?.on('data', (d) => {
        serverLog += d;
      });
      server.stderr?.on('data', (d) => {
        serverLog += d;
      });
      const readLock = (): Record<string, unknown> | null => {
        try {
          return JSON.parse(readFileSync(lockPath, 'utf8')) as Record<string, unknown>;
        } catch {
          return null;
        }
      };
      const booted = await waitFor(
        () => serverLog.includes('Press Ctrl+C to stop') && readLock()?.pid === server?.pid,
        { timeoutMs: 45_000 },
      );
      expect(
        booted,
        `openknowledge start never finished booting under its own lock\nServer log:\n${serverLog}`,
      ).toBe(true);
      expect(readLock()?.processStart).toEqual(expect.any(Object));

      expect(
        await waitFor(() => ownedProcessHasExited(standIn), { timeoutMs: 2_000 }),
        'openknowledge start signalled the stand-in',
      ).toBe(false);

      expect(
        { exitCode: server.exitCode, signalCode: server.signalCode },
        `openknowledge start exited before it was asked to stop\nServer log:\n${serverLog}`,
      ).toEqual({ exitCode: null, signalCode: null });
      server.kill('SIGTERM');
      expect(
        await waitFor(() => server?.exitCode !== null || server?.signalCode !== null, {
          timeoutMs: 30_000,
        }),
        `openknowledge start did not exit within 30 s of SIGTERM\nServer log:\n${serverLog}`,
      ).toBe(true);
      expect(
        { exitCode: server.exitCode, signalCode: server.signalCode },
        `openknowledge start did not shut down cleanly\nServer log:\n${serverLog}`,
      ).toEqual({ exitCode: 0, signalCode: null });
      expect(existsSync(lockPath)).toBe(false);
      expect(ownedProcessHasExited(standIn)).toBe(false);
    } finally {
      if (server && server.exitCode === null && server.signalCode === null) server.kill('SIGKILL');
      await stopOwnedProcess(standIn);
      rmSync(brainDir, { recursive: true, force: true });
    }
  }, 120_000);
});
