import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { openKnowledgeUserHomeDir } from '@inkeep/openknowledge-core/server';
import { registryPlatformKey } from '@inkeep/openknowledge-server';
import type { WorkerServer } from './_helpers';
import { removeAllStrictDuringTeardown, runTeardownPhases } from './_helpers/teardown-fs';
import { testRegistryFile, workerServerHome } from './_helpers/worker-server-command';
import {
  closeChats,
  EARLY_START_AGENT_SCRIPT,
  type EarlyStartAgentEvent,
  earlyStartAgentEvents,
} from './early-start-agent.test-helper';

const VERSION = '1.0.0';

export interface EarlyStartBinaryAgent {
  readonly agentId: string;
  readonly name: string;
  events(): EarlyStartAgentEvent[];
  archiveDownloads(): number;
  closeChats(threadIds: Iterable<string>): Promise<void>;
  unregister(): Promise<void>;
}

function platformKey(): string {
  const key = registryPlatformKey();
  if (key === null) throw new Error('the ACP registry has no binary target for this platform');
  return key;
}

type RegistryFileAgent = { readonly id?: unknown };

function registryAgents(file: string): RegistryFileAgent[] {
  return existsSync(file)
    ? (JSON.parse(readFileSync(file, 'utf8')) as { agents: RegistryFileAgent[] }).agents
    : [];
}

export async function registerEarlyStartBinaryAgent(
  workerServer: WorkerServer,
  { installed }: { readonly installed: boolean },
): Promise<EarlyStartBinaryAgent> {
  const agentId = `early-start-binary-${randomUUID()}`;
  const name = 'Early start binary fixture';
  const fixtureDir = mkdtempSync(
    join(workerServerHome(workerServer.contentDir), 'early-start-binary-'),
  );
  const scriptPath = join(fixtureDir, 'agent.mjs');
  const logPath = join(fixtureDir, 'events.jsonl');
  const stageDir = join(fixtureDir, 'archive');
  const installDir = join(
    openKnowledgeUserHomeDir(workerServerHome(workerServer.contentDir)),
    'acp-agents',
    agentId,
  );
  const registryFile = testRegistryFile(workerServer.contentDir);
  const registryFileExisted = existsSync(registryFile);

  let downloads = 0;
  let archive: Buffer = Buffer.alloc(0);
  const server = createServer((request, response) => {
    if (request.url !== `/${agentId}.tar.gz`) {
      response.writeHead(404).end();
      return;
    }
    downloads += 1;
    response.writeHead(200, { 'content-type': 'application/gzip' }).end(archive);
  });

  const unregister = () =>
    runTeardownPhases(
      () => {
        const others = registryAgents(registryFile).filter((agent) => agent.id !== agentId);
        if (others.length === 0 && !registryFileExisted) rmSync(registryFile, { force: true });
        else writeFileSync(registryFile, JSON.stringify({ agents: others }));
      },
      async () => {
        if (!server.listening) return;
        server.closeAllConnections();
        await new Promise<void>((resolve) => server.close(() => resolve()));
      },
      () => removeAllStrictDuringTeardown(installDir, fixtureDir),
    );

  try {
    writeFileSync(scriptPath, EARLY_START_AGENT_SCRIPT);
    mkdirSync(stageDir, { recursive: true });
    const command = join(stageDir, 'agent');
    writeFileSync(command, `#!/bin/sh\nexec "${process.execPath}" "${scriptPath}" "$@"\n`);
    chmodSync(command, 0o755);
    archive = execFileSync('tar', ['-czf', '-', '-C', stageDir, 'agent']);
    if (installed) {
      mkdirSync(join(installDir, VERSION), { recursive: true });
      copyFileSync(command, join(installDir, VERSION, 'agent'));
    }
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', () => {
        server.off('error', reject);
        resolve();
      });
    });
    const { port } = server.address() as AddressInfo;
    writeFileSync(
      registryFile,
      JSON.stringify({
        agents: [
          ...registryAgents(registryFile),
          {
            id: agentId,
            name,
            version: VERSION,
            distribution: {
              binary: {
                [platformKey()]: {
                  archive: `http://127.0.0.1:${port}/${agentId}.tar.gz`,
                  sha256: createHash('sha256').update(archive).digest('hex'),
                  cmd: './agent',
                  env: {
                    EARLY_START_LOG: logPath,
                    EARLY_START_INIT_MS: '0',
                    EARLY_START_SESSION_MS: '0',
                    EARLY_START_RESUMABLE: '0',
                    EARLY_START_RELEASE: '',
                    EARLY_START_FAILED_SESSIONS: '0',
                  },
                },
              },
            },
          },
        ],
      }),
    );
  } catch (setupError) {
    await unregister().catch((cleanupError: unknown) => {
      throw new AggregateError(
        [setupError, cleanupError],
        'the binary fixture agent failed to register and then failed to clean up',
      );
    });
    throw setupError;
  }

  return {
    agentId,
    name,
    events: () => earlyStartAgentEvents(logPath),
    archiveDownloads: () => downloads,
    closeChats: (threadIds) => closeChats(workerServer, agentId, threadIds),
    unregister,
  };
}
