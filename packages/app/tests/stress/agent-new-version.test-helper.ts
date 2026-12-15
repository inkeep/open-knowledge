import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  chmodSync,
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
import { testRegistryFile, workerServerHome } from './_helpers/worker-server-command';

const INSTALL_SETTLE_MS = 30_000;

type RegistryFileAgent = {
  readonly id: string;
  readonly version: string;
  readonly distribution: {
    readonly binary: Record<string, { readonly archive: string; readonly sha256: string }>;
  };
};

export interface PublishedAgentVersion {
  events(): string[];
  archiveDownloads(): number;
  installed(): boolean;
  close(): Promise<void>;
}

export async function publishAgentVersion(
  contentDir: string,
  agentId: string,
  { from, to }: { readonly from: string; readonly to: string },
): Promise<PublishedAgentVersion> {
  const home = workerServerHome(contentDir);
  const agentDir = join(openKnowledgeUserHomeDir(home), 'acp-agents', agentId);
  const fixtureDir = mkdtempSync(join(home, 'agent-version-'));
  const log = join(fixtureDir, `events-${to}.jsonl`);
  const stageDir = join(fixtureDir, 'archive');
  mkdirSync(stageDir);
  const installedWrapper = readFileSync(join(agentDir, from, 'agent'), 'utf8');
  const [shebang, ...rest] = installedWrapper.split('\n');
  writeFileSync(
    join(stageDir, 'agent'),
    [shebang, `export EARLY_START_LOG="${log}"`, ...rest].join('\n'),
  );
  chmodSync(join(stageDir, 'agent'), 0o755);
  const archive = execFileSync('tar', ['-czf', '-', '-C', stageDir, 'agent']);

  let downloads = 0;
  const archivePath = `/${agentId}-${to}.tar.gz`;
  const server = createServer((request, response) => {
    if (request.url !== archivePath) {
      response.writeHead(404).end();
      return;
    }
    downloads += 1;
    response.writeHead(200, { 'content-type': 'application/gzip' }).end(archive);
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.off('error', reject);
      resolve();
    });
  });
  const closeServer = async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    rmSync(fixtureDir, { recursive: true, force: true });
  };
  try {
    publishArchive(testRegistryFile(contentDir), agentId, to, {
      url: `http://127.0.0.1:${(server.address() as AddressInfo).port}${archivePath}`,
      sha256: createHash('sha256').update(archive).digest('hex'),
    });
  } catch (err) {
    await closeServer();
    throw err;
  }

  const installed = () =>
    existsSync(join(agentDir, to, 'agent')) && existsSync(join(agentDir, `.verified-${to}`));
  const installSettled = async () => {
    const deadline = Date.now() + INSTALL_SETTLE_MS;
    while (downloads > 0 && !installed() && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  };

  return {
    events: () =>
      existsSync(log)
        ? readFileSync(log, 'utf8')
            .split('\n')
            .filter((line) => line !== '')
            .map((line) => (JSON.parse(line) as { event: string }).event)
        : [],
    archiveDownloads: () => downloads,
    installed,
    close: async () => {
      await installSettled();
      await closeServer();
    },
  };
}

function publishArchive(
  registryFile: string,
  agentId: string,
  version: string,
  archive: { readonly url: string; readonly sha256: string },
): void {
  const { agents } = JSON.parse(readFileSync(registryFile, 'utf8')) as {
    agents: RegistryFileAgent[];
  };
  const published = agents.map((agent) =>
    agent.id !== agentId
      ? agent
      : {
          ...agent,
          version,
          distribution: {
            binary: Object.fromEntries(
              Object.entries(agent.distribution.binary).map(([platform, target]) => [
                platform,
                { ...target, archive: archive.url, sha256: archive.sha256 },
              ]),
            ),
          },
        },
  );
  writeFileSync(registryFile, JSON.stringify({ agents: published }));
}
