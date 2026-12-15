import { spawn } from 'node:child_process';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { getMachineId } from '@inkeep/openknowledge-server';
import { loadFederatedMcpFetch } from '@inkeep/openknowledge-server/brain-mcp';
import { connectFetchMcpClient } from '@inkeep/openknowledge-server/testing';
import { afterEach, expect, test, vi } from 'vitest';
import { createFederatedLocalBrains } from '../federated-brains.ts';

vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  return { ...actual, spawn: vi.fn(actual.spawn) };
});

const cliEntry = fileURLToPath(new URL('../../../../dist/cli.mjs', import.meta.url));
const cleanups: (() => Promise<void>)[] = [];

afterEach(async () => {
  vi.mocked(spawn).mockReset();
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function fixture() {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'ok-unimported-')));
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  const home = join(root, 'home');
  const stateRoot = join(home, '.openknowledge');
  const folder = join(root, 'My handbook!');
  await mkdir(join(folder, '.openknowledge/local'), { recursive: true });
  await mkdir(stateRoot, { recursive: true });
  await writeFile(join(stateRoot, 'machine-id'), getMachineId());
  await writeFile(join(folder, '.openknowledge/config.yml'), '');
  await writeFile(join(folder, 'intro.md'), '# First import\n');
  const actual = await vi.importActual<typeof import('node:child_process')>('node:child_process');
  const starts: string[][] = [];
  let preload: string | undefined;
  vi.mocked(spawn).mockImplementation((command, args, options) => {
    if (!Array.isArray(args) || !args.includes('start'))
      throw new Error(`Unexpected fixture spawn: ${command}`);
    starts.push([...args]);
    const child = actual.spawn(
      process.execPath,
      [
        ...(preload ? ['--import', pathToFileURL(preload).href] : []),
        cliEntry,
        ...args.slice(args.indexOf('start')),
        '--no-open-browser',
      ],
      {
        ...options,
        env: {
          ...options?.env,
          HOME: home,
          USERPROFILE: home,
          OK_RECLAIM_DISABLED: '1',
        },
      },
    );
    cleanups.push(async () => {
      if (child.exitCode !== null || child.signalCode !== null) return;
      const exited = new Promise<void>((resolve) => child.once('exit', () => resolve()));
      child.kill('SIGTERM');
      const timer = setTimeout(() => {
        if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
      }, 10_000);
      try {
        await exited;
      } finally {
        clearTimeout(timer);
      }
    });
    return child;
  });
  const connect = async (startupCwd = folder) => {
    const brains = createFederatedLocalBrains({ startupCwd, stateRoot });
    cleanups.push(() => brains.close());
    const serve = await loadFederatedMcpFetch('0.0.0');
    const client = await connectFetchMcpClient(
      'https://unimported.invalid/mcp',
      async (url, init) => {
        const request = new Request(String(url), init as RequestInit);
        return serve(request, await request.clone().json(), brains);
      },
      { era: 'modern' },
    );
    cleanups.push(() => client.close());
    const exec = (command: string) => client.callTool({ name: 'exec', arguments: { command } });
    return { projects: brains, client, exec };
  };
  return {
    root,
    folder,
    stateRoot,
    starts,
    connect,
    setPreload: (path: string) => {
      preload = path;
    },
  };
}

test('a folder that is not a brain yet is never listed or started, and the agent is told how to add it', async () => {
  const f = await fixture();
  const nested = join(f.folder, 'agent');
  await mkdir(nested);
  const bridge = await f.connect(nested);
  const hint = 'Call `brains` for the names you can use.';
  const notice = (tool: string) =>
    `${f.folder} is not one of your brains yet. To make it one when the user asks, call \`${tool}\` with \`op.kind\` \`create_local\`, \`op.source\` \`existing\` and this folder as \`op.folder\`.`;
  const listed = await bridge.client.callTool({ name: 'brains', arguments: {} });
  expect(listed.structuredContent).toMatchObject({
    brains: [],
    notices: expect.arrayContaining([notice('brains')]),
  });
  expect(bridge.projects.notices()).toContain(notice('brains'));
  expect((await bridge.exec('ls')).isError).toBe(true);
  const named = await bridge.client.callTool({
    name: 'exec',
    arguments: { brain: 'My-handbook', command: 'ls' },
  });
  expect(named.structuredContent).toMatchObject({
    error: {
      code: 'unknown-brain',
      message: expect.stringContaining(`can be named. ${hint}`),
    },
  });
  expect(f.starts).toHaveLength(0);
  await expect(readFile(join(f.folder, '.openknowledge/local/brain.json'))).rejects.toMatchObject({
    code: 'ENOENT',
  });
}, 120_000);

test('an existing unreadable locator is not offered as a new folder to import', async () => {
  const f = await fixture();
  await writeFile(join(f.folder, '.openknowledge/local/project.json'), '{broken');
  const bridge = await f.connect();
  expect(await bridge.projects.current()).toBeUndefined();
  expect(await bridge.projects.list()).toEqual([]);
  expect((await bridge.exec('ls')).isError).toBe(true);
  expect(f.starts).toHaveLength(0);
});
