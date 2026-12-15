import { execFileSync } from 'node:child_process';
import { cp, mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { afterEach, beforeAll, describe, expect, test } from 'vitest';
import { configureTestGitRepository } from '../../../../test-support/configure-git-fixture.test-helper.ts';
import {
  bootConvergedHost,
  createSkewSandbox,
  folderSnapshot,
  type SkewSandbox,
  writeDocument,
} from '../integration/_helpers/version-skew-hosts.test-helper.ts';
import {
  acquireReleasedCli,
  PINNED_ARTIFACTS,
  type ReleasedCli,
  runCleanupsWithDiagnostics,
  runReleasedCli,
} from './released-cli.test-helper.ts';

const MCP_AUTOSTART_DISABLED =
  'OpenKnowledge server is not running and OK_MCP_AUTOSTART=0 disables auto-start.';
const START_NOT_SET_UP =
  "This directory isn't set up yet. Run `ok init` first, then `ok start` again.\n";

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  await runCleanupsWithDiagnostics(cleanups.splice(0).reverse());
});

function gitEnv(): NodeJS.ProcessEnv {
  return Object.fromEntries(
    Object.entries(process.env).filter(([name]) => !name.startsWith('GIT_')),
  );
}

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd, env: gitEnv(), encoding: 'utf8', stdio: 'pipe' });
}

function initRepository(path: string): void {
  git(path, 'init', '-q', '--initial-branch=main');
  configureTestGitRepository(path);
  git(path, 'config', 'user.name', 'Version Skew');
  git(path, 'config', 'user.email', 'version-skew@example.com');
}

function cliEnv(box: SkewSandbox, extra: Record<string, string> = {}): Record<string, string> {
  const home = join(box.root, 'cli-home');
  const inherited = Object.entries(process.env).filter(
    (entry): entry is [string, string] =>
      entry[1] !== undefined &&
      !entry[0].startsWith('OK_') &&
      !entry[0].startsWith('OPENKNOWLEDGE_') &&
      !entry[0].startsWith('GIT_') &&
      entry[0] !== 'FORCE_COLOR',
  );
  return {
    ...Object.fromEntries(inherited),
    NO_COLOR: '1',
    HOME: home,
    USERPROFILE: home,
    XDG_CONFIG_HOME: join(home, '.config'),
    XDG_DATA_HOME: join(home, '.local', 'share'),
    XDG_STATE_HOME: join(home, '.local', 'state'),
    ...extra,
  };
}

async function sandbox(options: { readonly openKnowledgeConfig?: boolean } = {}) {
  const box = await createSkewSandbox('ok-released-cli-', {}, options);
  cleanups.push(box.cleanup);
  await mkdir(join(box.root, 'cli-home'), { recursive: true });
  return box;
}

interface FolderState {
  readonly folder: Record<string, string>;
  readonly database: Record<string, string>;
}

async function folderState(box: SkewSandbox): Promise<FolderState> {
  const folder = await folderSnapshot(box.folder, { everything: true });
  for (const path of Object.keys(folder)) if (path.startsWith('.git/')) delete folder[path];
  return { folder, database: await folderSnapshot(join(box.root, 'state'), { everything: true }) };
}

async function gitFolderWithRemote(box: SkewSandbox): Promise<{ remote: string; other: string }> {
  const remote = join(box.root, 'remote.git');
  git(box.root, 'init', '-q', '--bare', '--initial-branch=main', remote);
  initRepository(box.folder);
  await writeFile(join(box.folder, '.gitignore'), '.openknowledge/local/\n');
  git(box.folder, 'add', '-A');
  git(box.folder, 'commit', '-q', '-m', 'initial');
  git(box.folder, 'remote', 'add', 'origin', remote);
  git(box.folder, 'push', '-q', '-u', 'origin', 'main');
  const other = join(box.root, 'other');
  git(box.root, 'clone', '-q', remote, other);
  configureTestGitRepository(other);
  git(other, 'config', 'user.name', 'Version Skew');
  git(other, 'config', 'user.email', 'version-skew@example.com');
  return { remote, other };
}

async function hostWithUnsettledEdit(box: SkewSandbox) {
  const held = new Set(['welcome.md']);
  const converged = await bootConvergedHost(box, { holdPublication: (rel) => held.has(rel) });
  cleanups.push(() => converged.host.close());
  await writeDocument(box.folder, {
    path: 'welcome',
    content: '# Welcome\n\nHost edit.\n',
    position: 'replace',
  });
  expect(await readFile(join(box.folder, 'welcome.md'), 'utf8')).toBe('# Welcome\n');
  return {
    converged,
    release: async () => {
      held.clear();
      expect(await converged.folderHost.settleProjection(15_000)).toBe(true);
    },
  };
}

async function okEraFolder(box: SkewSandbox, cli: ReleasedCli): Promise<void> {
  initRepository(box.folder);
  const init = await runReleasedCli(cli, ['init', '--no-mcp', '--no-skills', '--shared'], {
    cwd: box.folder,
    env: cliEnv(box),
    timeoutMs: 60_000,
  });
  expect(init.code, init.stderr).toBe(0);
  git(box.folder, 'add', '-A');
  git(box.folder, 'commit', '-q', '-m', 'ok era');
  await mkdir(join(box.folder, '.openknowledge'), { recursive: true });
  await cp(join(box.folder, '.ok', 'config.yml'), join(box.folder, '.openknowledge', 'config.yml'));
}

async function convergedOnce(box: SkewSandbox): Promise<void> {
  const converged = await bootConvergedHost(box);
  try {
    const written = await writeDocument(box.folder, {
      path: 'converged-note',
      content: '# Converged\n',
    });
    expect(written.ok, written.text).toBe(true);
  } finally {
    await converged.host.close();
  }
}

async function callOldMcpTool(
  cli: ReleasedCli,
  box: SkewSandbox,
  env: Record<string, string>,
): Promise<{ readonly isError: boolean; readonly text: string; readonly response: unknown }> {
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [cli.entry, 'mcp'],
    cwd: box.folder,
    env,
    stderr: 'ignore',
  });
  const client = new Client({ name: 'released-cli-skew', version: '1.0.0' });
  try {
    await client.connect(transport);
    const result = (await client.callTool({
      name: 'write',
      arguments: { cwd: box.folder, document: { path: 'from-old-mcp', content: '# Old\n' } },
    })) as { isError?: boolean; content?: Array<{ text?: string }> };
    return {
      isError: result.isError === true,
      text: (result.content ?? []).map((part) => part.text ?? '').join('\n'),
      response: result,
    };
  } finally {
    await client.close().catch(() => undefined);
    await runReleasedCli(cli, ['stop'], { cwd: box.folder, env: cliEnv(box), timeoutMs: 30_000 });
  }
}

const START_ARGS = [
  'start',
  '--only',
  'server',
  '--no-open-browser',
  '--port',
  '0',
  '--mode',
  'browser',
];

describe.each(PINNED_ARTIFACTS)(
  'the released $version ($channel) CLI against a folder the converged host has opened',
  (artifact) => {
    let cli: ReleasedCli;

    beforeAll(async () => {
      cli = await acquireReleasedCli(artifact);
    }, 600_000);

    test.each(['sync', 'pull'])(
      'ok %s finds no live server, runs its own Git, and the host keeps its unsettled edit',
      async (command) => {
        const box = await sandbox();
        const { remote, other } = await gitFolderWithRemote(box);
        await writeFile(join(other, 'welcome.md'), '# Welcome\n\nRemote edit.\n');
        git(other, 'commit', '-q', '-am', 'remote edit');
        git(other, 'push', '-q');
        const { converged, release } = await hostWithUnsettledEdit(box);
        const requestsBefore = converged.log.calls.length;

        const run = await runReleasedCli(cli, [command], {
          cwd: box.folder,
          env: cliEnv(box),
          timeoutMs: 60_000,
        });

        expect(run.timedOut).toBe(false);
        expect(run.code, run.stderr).toBe(0);
        expect(run.stderr.startsWith(`Running ${command} directly (no live server)\n`)).toBe(true);
        expect(converged.log.calls).toHaveLength(requestsBefore);
        expect(git(box.folder, 'rev-parse', 'HEAD')).toBe(git(remote, 'rev-parse', 'main'));
        expect(git(box.folder, 'log', '-1', '--format=%s')).toBe('remote edit\n');
        await release();
        const welcome = await readFile(join(box.folder, 'welcome.md'), 'utf8');
        expect(welcome).toContain('Host edit.');
        expect(welcome).toContain('Remote edit.');
      },
    );

    test('ok push finds no live server, pushes with its own Git, and the host keeps its unsettled edit', async () => {
      const box = await sandbox();
      const { remote } = await gitFolderWithRemote(box);
      await writeFile(join(box.folder, 'local.md'), '# Local\n');
      git(box.folder, 'add', 'local.md');
      git(box.folder, 'commit', '-q', '-m', 'local commit');
      const { converged, release } = await hostWithUnsettledEdit(box);
      const requestsBefore = converged.log.calls.length;

      const run = await runReleasedCli(cli, ['push'], {
        cwd: box.folder,
        env: cliEnv(box),
        timeoutMs: 60_000,
      });

      expect(run.timedOut).toBe(false);
      expect(run.code, run.stderr).toBe(0);
      expect(run.stderr.startsWith('Running push directly (no live server)\n')).toBe(true);
      expect(converged.log.calls).toHaveLength(requestsBefore);
      expect(git(remote, 'log', '-1', '--format=%s', 'main')).toBe('local commit\n');
      await release();
      expect(await readFile(join(box.folder, 'welcome.md'), 'utf8')).toContain('Host edit.');
    });

    describe('a folder the converged host created, with no .ok/config.yml', () => {
      test.each([
        ['disabled', { OK_MCP_AUTOSTART: '0' }],
        ['enabled', {}],
      ] as const)(
        'ok mcp with autostart %s finds no project, starts nothing and writes nothing',
        async (_mode, extra) => {
          const box = await sandbox();
          await convergedOnce(box);
          const before = await folderState(box);

          const answer = await callOldMcpTool(cli, box, cliEnv(box, extra));

          expect(answer.isError).toBe(true);
          expect(answer.text).toBe(
            `Error: No OpenKnowledge project found at or above ${box.folder}. Pass an explicit \`cwd\` argument that points inside an OK project (a directory with a \`.ok/config.yml\`).`,
          );
          expect(await folderState(box)).toEqual(before);
        },
      );

      test('ok start stops before serving and writes nothing', async () => {
        const box = await sandbox();
        await convergedOnce(box);
        const before = await folderState(box);

        const run = await runReleasedCli(cli, START_ARGS, {
          cwd: box.folder,
          env: cliEnv(box),
          timeoutMs: 30_000,
        });

        expect(run.timedOut).toBe(false);
        expect(run.code).toBe(1);
        expect(run.stderr).toBe(START_NOT_SET_UP);
        expect(await folderState(box)).toEqual(before);
      });
    });

    describe('a folder from the .ok/ era that keeps its .ok/config.yml after the converged host opened it', () => {
      test('ok mcp with autostart disabled prints its not-running message and writes nothing', async () => {
        const box = await sandbox({ openKnowledgeConfig: false });
        await okEraFolder(box, cli);
        await convergedOnce(box);
        const before = await folderState(box);

        const answer = await callOldMcpTool(cli, box, cliEnv(box, { OK_MCP_AUTOSTART: '0' }));

        expect(answer.isError).toBe(true);
        expect(answer.text).toContain(MCP_AUTOSTART_DISABLED);
        expect(await folderState(box)).toEqual(before);
      });
    });
  },
);
