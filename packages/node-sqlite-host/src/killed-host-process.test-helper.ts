import { join } from 'node:path';
import { DEFAULT_DIAGNOSTICS_RECORD } from '@inkeep/openknowledge-core/settings';
import { startLocalFolderHost } from './local-folder.ts';

process.once('disconnect', () => process.exit(0));
setTimeout(() => process.exit(2), 120_000).unref();

const [root] = process.argv.slice(2);
if (root === undefined) throw new Error('The killed host process requires a sandbox root.');

const pause = process.env.OK_TEST_ERASE_PAUSE;
const parkUntilKilled = (step: string) => async () => {
  process.send?.({ paused: step });
  await new Promise<never>(() => undefined);
};
const eraseHooks =
  pause === 'step-before-json'
    ? { afterLocalSql: parkUntilKilled(pause) }
    : pause === 'erase-before-handoff'
      ? { afterErase: parkUntilKilled(pause) }
      : pause === 'restore-after-catalog'
        ? { pauseAfterCatalogRestore: parkUntilKilled(pause) }
        : undefined;

const host = await startLocalFolderHost({
  diagnosticsRecord: DEFAULT_DIAGNOSTICS_RECORD,
  contentDir: join(root, 'notes'),
  stateRoot: join(root, 'state'),
  authorityRegistryPath: join(root, 'authority', 'registry.sqlite'),
  skillsHome: join(root, 'home'),
  agentThreads: { globalDir: join(root, 'home', '.openknowledge') },
  ...(eraseHooks === undefined ? {} : { eraseHooks }),
});
await host.opening;
process.send?.({ url: host.url });
