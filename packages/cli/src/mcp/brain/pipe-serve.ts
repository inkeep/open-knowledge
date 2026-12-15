import { homedir } from 'node:os';
import { readFederatedMcpPointer } from '@inkeep/openknowledge-core/brain-discovery';
import type { FederatedServeOptions } from '@inkeep/openknowledge-server/brain-mcp';
import { catalogAccount } from '../../brain/token-subject.ts';
import { peekCliCloudPointer } from '../../commands/pointer.ts';
import {
  cachedDiscoveryCatalog,
  cloudCliOnPath,
  syncedFoldersInstructions,
} from '../../integrations/discovery-catalog.ts';

export function cloudPipeServeOptions(launch: FederatedServeOptions): FederatedServeOptions {
  const instructions = syncedFoldersInstructions(homedir(), cloudCliOnPath(process.env.PATH));
  return {
    ...launch,
    listChanged: true,
    route: 'local-mcp',
    projectIndex: async () => {
      const pointer = readFederatedMcpPointer(homedir()) ?? peekCliCloudPointer(homedir());
      const cached = cachedDiscoveryCatalog(homedir());
      return pointer !== undefined &&
        cached.kind === 'complete' &&
        cached.account.startsWith(catalogAccount(pointer, undefined))
        ? cached.projects
        : undefined;
    },
    ...(instructions ? { instructions } : {}),
  };
}
