import { chmod, mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { LOCAL_HOST_SANDBOX_MARKER } from '@inkeep/openknowledge-core/server';
import { DEFAULT_DIAGNOSTICS_RECORD } from '@inkeep/openknowledge-core/settings';
import { AcpRegistry, type AcpThreadManager, getLogger } from '@inkeep/openknowledge-server';
import { afterEach, expect, test, vi } from 'vitest';
import {
  createFolderAgentThreads,
  type LocalFolderBrain,
  startLocalFolderBrain,
} from './local-folder.ts';

const log = getLogger('agent-threads-test');

const roots: string[] = [];
const brains: LocalFolderBrain[] = [];
const managers: AcpThreadManager[] = [];

afterEach(async () => {
  for (const manager of managers.splice(0)) await manager.destroy();
  for (const brain of brains.splice(0)) await brain.close().catch(() => undefined);
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
  vi.unstubAllEnvs();
});

type McpServersSeam = {
  resolveLoginShellPath: () => Promise<string | null>;
  buildMcpServers: (
    record: {
      agentRef: { source: 'registry'; id: string };
      cwd: string;
      info: { threadId: string };
      launchTicket: { firstMessage: null };
    },
    ticket: { firstMessage: null },
    init: { agentCapabilities: { mcpCapabilities: { http: boolean } } },
  ) => Promise<{ servers: Array<{ name: string }> }>;
};

test.skipIf(process.platform === 'win32')(
  'a new Claude Code or Codex chat receives only the OpenKnowledge MCP server',
  async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), 'ok-agent-threads-')));
    roots.push(root);
    await writeFile(join(root, LOCAL_HOST_SANDBOX_MARKER), '');
    const folder = join(root, 'notes');
    await mkdir(join(folder, '.openknowledge'), { recursive: true });
    await writeFile(join(folder, '.openknowledge', 'config.yml'), '');

    const home = join(root, 'home');
    vi.stubEnv('HOME', home);

    const bin = join(root, 'bin');
    await mkdir(bin);
    await writeFile(join(bin, 'npx'), '#!/bin/sh\nexit 0\n');
    await chmod(join(bin, 'npx'), 0o755);
    await writeFile(join(bin, 'node'), '');
    vi.stubEnv('PATH', `${bin}${delimiter}${process.env.PATH ?? ''}`);

    const brain = await startLocalFolderBrain({
      diagnosticsRecord: DEFAULT_DIAGNOSTICS_RECORD,
      configHomeDir: home,
      contentDir: folder,
      stateRoot: join(root, 'state'),
      authorityRegistryPath: join(root, 'authority', 'registry.sqlite'),
    });
    brains.push(brain);
    const threads = createFolderAgentThreads(
      brain,
      () => ({ url: 'http://127.0.0.1:1', port: 1 }),
      {
        globalDir: join(root, 'global'),
        registry: new AcpRegistry({
          localDir: brain.lockDir,
          log,
          fetchImpl: (async () => {
            throw new Error('offline test');
          }) as typeof fetch,
        }),
      },
    );
    managers.push(threads);
    const seam = threads as unknown as McpServersSeam;
    seam.resolveLoginShellPath = async () => null;

    for (const id of ['claude-acp', 'codex-acp']) {
      const ticket = { firstMessage: null };
      const { servers } = await seam.buildMcpServers(
        {
          agentRef: { source: 'registry', id },
          cwd: folder,
          info: { threadId: crypto.randomUUID() },
          launchTicket: ticket,
        },
        ticket,
        { agentCapabilities: { mcpCapabilities: { http: true } } },
      );
      expect(servers.map((server) => server.name)).toEqual(['openknowledge']);
    }
  },
  60_000,
);
