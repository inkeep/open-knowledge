import { homedir } from 'node:os';
import { readFederatedMcpPointer } from '@inkeep/openknowledge-core/brain-discovery';
import { localStateRoot } from '@inkeep/openknowledge-core/server';
import type { FederatedServeOptions } from '@inkeep/openknowledge-server/brain-mcp';
import { catalogAccount } from '../../brain/token-subject.ts';
import { peekCliCloudPointer } from '../../commands/pointer.ts';
import {
  cachedDiscoveryCatalog,
  cloudCliOnPath,
  syncedFoldersInstructions,
} from '../../integrations/discovery-catalog.ts';
import {
  detectEarlierVersionSignal,
  earlierVersionMigrationNotice,
  hasCloudSignInPointer,
  hasLocalBrainRecords,
} from './earlier-version-guidance.ts';

export function cloudPipeServeOptions(
  launch: FederatedServeOptions,
  context?: {
    readonly home?: string;
    readonly stateRoot?: string;
    readonly startupCwd?: string;
    readonly env?: Readonly<Record<string, string | undefined>>;
  },
): FederatedServeOptions {
  const home = context?.home ?? homedir();
  const env = context?.env ?? process.env;
  let instructions = syncedFoldersInstructions(home, cloudCliOnPath(env.PATH));
  if (
    !instructions &&
    !hasLocalBrainRecords(context?.stateRoot ?? localStateRoot(env)) &&
    !hasCloudSignInPointer(home)
  ) {
    const signal = detectEarlierVersionSignal({
      home,
      env,
      startupCwd: context?.startupCwd ?? process.cwd(),
    });
    if (signal !== undefined) instructions = earlierVersionMigrationNotice(signal);
  }
  return {
    ...launch,
    listChanged: true,
    route: 'local-mcp',
    projectIndex: async () => {
      const pointer = readFederatedMcpPointer(home) ?? peekCliCloudPointer(home);
      const cached = cachedDiscoveryCatalog(home);
      return pointer !== undefined &&
        cached.kind === 'complete' &&
        cached.account.startsWith(catalogAccount(pointer, undefined))
        ? cached.projects
        : undefined;
    },
    ...(instructions ? { instructions } : {}),
  };
}
