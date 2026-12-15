import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { inspect } from 'node:util';
import { LOCAL_HOST_SANDBOX_MARKER } from '@inkeep/openknowledge-core/server';
import { DEFAULT_DIAGNOSTICS_RECORD } from '@inkeep/openknowledge-core/settings';
import { createBrainAcpRegistry, getLocalDir, getLogger } from '@inkeep/openknowledge-server';
import WebSocket from 'ws';
import { startLocalFolderHost } from './local-folder.ts';

process.once('disconnect', () => process.exit(0));
setTimeout(() => process.exit(2), 120_000).unref();

const [root, agentJson] = process.argv.slice(2);
if (root === undefined || agentJson === undefined) {
  throw new Error('The install host process requires a root directory and an agent.');
}
const agent: unknown = JSON.parse(agentJson);
if (typeof agent !== 'object' || agent === null || !('id' in agent) || typeof agent.id !== 'string')
  throw new Error('The install host process requires an agent with an id.');
const agentId = agent.id;

writeFileSync(join(root, LOCAL_HOST_SANDBOX_MARKER), '');
const contentDir = join(root, 'notes');
mkdirSync(join(contentDir, '.openknowledge'), { recursive: true });
writeFileSync(join(contentDir, '.openknowledge', 'config.yml'), '');
const home = join(root, 'home');

const host = await startLocalFolderHost({
  diagnosticsRecord: DEFAULT_DIAGNOSTICS_RECORD,
  contentDir,
  stateRoot: join(root, 'state'),
  authorityRegistryPath: join(root, 'authority', 'registry.sqlite'),
  skillsHome: home,
  agentThreads: {
    globalDir: join(home, '.openknowledge'),
    registry: createBrainAcpRegistry({
      lockDir: getLocalDir(contentDir),
      homeDir: home,
      log: getLogger('acp-registry'),
      fetchImpl: (async () => new Response(JSON.stringify({ agents: [agent] }))) as typeof fetch,
    }),
  },
});

process.once('SIGTERM', () => {
  void host.close('external-signal').then(
    () => process.exit(0),
    (err: unknown) => {
      process.stderr.write(`${inspect(err)}\n`, () => process.exit(1));
    },
  );
});

const threads = new WebSocket(`${host.url.replace(/^http/, 'ws')}/collab/thread`);
threads.on('error', (err) => {
  process.stderr.write(`thread socket error: ${inspect(err)}\n`);
});
threads.on('message', (data) => {
  process.stdout.write(`thread frame: ${String(data)}\n`);
});
threads.once('open', () => {
  threads.send(
    JSON.stringify({ op: 'create', reqId: 'install', agent: { source: 'registry', id: agentId } }),
  );
});
