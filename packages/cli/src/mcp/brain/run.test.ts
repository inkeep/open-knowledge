import { spawn } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { DESKTOP_PRODUCTS, OK_HOSTED_AGENT_ENV } from '@inkeep/openknowledge-core';
import {
  backgroundHostPaths,
  confirmGatewayOwner,
  HOST_STOP_WAIT_MS,
  REGISTERED_RETIRE_WAIT_MS,
  waitForProcessExit,
} from '@inkeep/openknowledge-core/server';
import {
  assessLockHolder,
  isProcessAlive,
  readServerLock,
  verdictHoldsLock,
} from '@inkeep/openknowledge-server';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { afterEach, expect, test, vi } from 'vitest';
import { retireBrainServer } from '../../background-host/children/supervisor.ts';
import {
  CLI_ENTRY,
  STOP_HOST_AND_SERVERS_HOOK_MS,
} from '../../background-host/testing/host-process.test-helper.ts';
import { createLocalFolderBrain } from '../../background-host/testing/local-folder-brain.test-helper.ts';

const gatewayLock = { assess: assessLockHolder, holds: verdictHoldsLock };

const packageRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');
const tsx = pathToFileURL(createRequire(import.meta.url).resolve('tsx')).href;
const cleanups: (() => Promise<void>)[] = [];

async function stopHost(
  home: string,
  product: (typeof DESKTOP_PRODUCTS)[keyof typeof DESKTOP_PRODUCTS] = DESKTOP_PRODUCTS.cloud,
): Promise<void> {
  const paths = backgroundHostPaths(product, home);
  const owner = await confirmGatewayOwner(paths, {
    client: 'cli',
    version: 'test',
    lock: gatewayLock,
  });
  if (!owner) return;
  await owner.control.request('stop').catch(() => undefined);
  owner.control.close();
  const deadline = Date.now() + HOST_STOP_WAIT_MS;
  while (Date.now() < deadline && isProcessAlive(owner.discovery.pid))
    await new Promise((resolve) => setTimeout(resolve, 100));
  expect(isProcessAlive(owner.discovery.pid), 'the background host the pipe started exits').toBe(
    false,
  );
}

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
}, STOP_HOST_AND_SERVERS_HOOK_MS);

const plantSkill = [
  'mkdir -p .claude/skills/tasting',
  "cat > .claude/skills/tasting/SKILL.md <<'EOF'",
  '---',
  'name: tasting',
  'description: How this team writes tasting notes.',
  '---',
  'Lead with the vintage.',
  'EOF',
].join('\n');

const sourceMcpBridge = [
  '--import',
  tsx,
  '--conditions=development',
  join(packageRoot, 'src/cli.ts'),
  'mcp',
  '--brain',
  'projects/notes',
];

const builtEarlyPipe = [CLI_ENTRY, 'mcp', '--brain', 'projects/notes'];

async function bridgeExec(env: Record<string, string> = {}, args = sourceMcpBridge) {
  const home = await mkdtemp(join(tmpdir(), 'ok-mcp-stdio-'));
  cleanups.push(() => rm(home, { recursive: true, force: true }));
  const { lockDir } = await createLocalFolderBrain('notes', {
    stateRoot: join(home, DESKTOP_PRODUCTS.cloud.userHomeDirName),
  });
  if (lockDir === undefined) throw new Error('The folder brain has no server lock directory');
  cleanups.push(async () => {
    vi.stubEnv('HOME', home);
    vi.stubEnv('USERPROFILE', home);
    try {
      await stopHost(home);
      const server = readServerLock(lockDir);
      if (server === null) return;
      const deadlineAt = Date.now() + REGISTERED_RETIRE_WAIT_MS;
      const retirement = await retireBrainServer(lockDir, { deadlineAt });
      expect(
        await waitForProcessExit(server.pid, deadlineAt),
        `the folder server the pipe started exits (${JSON.stringify(retirement)})`,
      ).toBe(true);
    } finally {
      vi.unstubAllEnvs();
    }
  });
  const transport = new StdioClientTransport({
    command: process.execPath,
    args,
    cwd: home,
    env: {
      ...Object.fromEntries(
        Object.entries(process.env).filter(
          (entry): entry is [string, string] =>
            entry[1] !== undefined && entry[0] !== OK_HOSTED_AGENT_ENV,
        ),
      ),
      HOME: home,
      USERPROFILE: home,
      OPENKNOWLEDGE_CHANNEL: 'cloud',
      ...env,
    },
    stderr: 'pipe',
  });
  const client = new Client({ name: 'stdio-bridge-test', version: '1.0.0' });
  await client.connect(transport);
  cleanups.push(() => client.close());
  const exec = async (command: string) =>
    (await client.callTool({ name: 'exec', arguments: { command } })) as {
      isError?: boolean;
      structuredContent?: { stdout?: string; brainSkills?: { skills: { name: string }[] } };
    };
  const planted = await exec(plantSkill);
  expect(planted.isError, JSON.stringify(planted)).not.toBe(true);
  const listed = await exec('ls -a');
  expect(listed.isError, JSON.stringify(listed)).not.toBe(true);
  expect(listed.structuredContent?.stdout).toContain('.claude');
  return listed.structuredContent;
}

test('the stdio bridge returns a SQLite brain skills on its results', async () => {
  expect((await bridgeExec())?.brainSkills?.skills).toEqual([
    expect.objectContaining({ name: 'tasting' }),
  ]);
}, 90_000);

test('the stdio bridge an in-app agent launches returns none', async () => {
  expect(await bridgeExec({ [OK_HOSTED_AGENT_ENV]: '1' })).not.toHaveProperty('brainSkills');
}, 90_000);

test('the built CLI early Cloud pipe returns a SQLite brain skills on its results', async () => {
  expect((await bridgeExec({}, builtEarlyPipe))?.brainSkills?.skills).toEqual([
    expect.objectContaining({ name: 'tasting' }),
  ]);
}, 90_000);

test('the built CLI early Cloud pipe an in-app agent launches returns none', async () => {
  expect(await bridgeExec({ [OK_HOSTED_AGENT_ENV]: '1' }, builtEarlyPipe)).not.toHaveProperty(
    'brainSkills',
  );
}, 90_000);

function jsonLine(line: string): unknown {
  try {
    return JSON.parse(line);
  } catch {
    return undefined;
  }
}

test.each([
  [
    'the source entry',
    ['--import', tsx, '--conditions=development', join(packageRoot, 'src/cli.ts'), 'mcp'],
  ],
  ['the built entry', [CLI_ENTRY, 'mcp']],
])(
  'through %s, the brain pipe keeps stdout to JSON-RPC lines and sends its logs and failing calls to stderr',
  async (_entry, args) => {
    const home = await mkdtemp(join(tmpdir(), 'ok-mcp-stdout-'));
    cleanups.push(() => rm(home, { recursive: true, force: true }));
    cleanups.push(() => stopHost(home, DESKTOP_PRODUCTS.stable));
    await createLocalFolderBrain('notes', {
      stateRoot: join(home, DESKTOP_PRODUCTS.stable.userHomeDirName),
      channel: 'stable',
    });
    const env = Object.fromEntries(
      Object.entries(process.env).filter(
        (entry): entry is [string, string] =>
          entry[1] !== undefined &&
          entry[0] !== OK_HOSTED_AGENT_ENV &&
          entry[0] !== 'OPENKNOWLEDGE_CHANNEL',
      ),
    );
    const child = spawn(process.execPath, args, {
      cwd: home,
      env: { ...env, HOME: home, USERPROFILE: home },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    const exited = new Promise<number | null>((done) => child.once('close', done));
    cleanups.push(async () => {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
      await exited;
    });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf-8').on('data', (chunk: string) => {
      stdout += chunk;
    });
    child.stderr.setEncoding('utf-8').on('data', (chunk: string) => {
      stderr += chunk;
    });
    const lines = () => stdout.split('\n').filter((line) => line.trim() !== '');
    const answered = (id: number) =>
      lines().some((line) => (jsonLine(line) as { id?: unknown } | undefined)?.id === id);
    const send = (message: unknown) => child.stdin.write(`${JSON.stringify(message)}\n`);

    send({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: {
        protocolVersion: '2025-06-18',
        capabilities: {},
        clientInfo: { name: 'stdout-purity', version: '1' },
      },
    });
    await vi.waitFor(() => expect(answered(1), stderr).toBe(true), { timeout: 60_000 });
    send({ jsonrpc: '2.0', method: 'notifications/initialized' });
    send({
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: { name: 'exec', arguments: { brain: 'nobody/missing', command: 'ls' } },
    });
    await vi.waitFor(() => expect(answered(2), stderr).toBe(true), { timeout: 60_000 });
    await vi.waitFor(() => expect(stderr).toContain('[mcp] Cloud pipe ready'), {
      timeout: 60_000,
    });
    child.stdin.end();
    await exited;

    expect(
      lines().filter(
        (line) => (jsonLine(line) as { jsonrpc?: unknown } | undefined)?.jsonrpc !== '2.0',
      ),
    ).toEqual([]);
    expect(
      lines()
        .map((line) => jsonLine(line) as { id?: unknown; result?: { isError?: boolean } })
        .find((message) => message.id === 2)?.result?.isError,
    ).toBe(true);
  },
  90_000,
);
