import { mkdirSync, realpathSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DESKTOP_PRODUCTS } from '@inkeep/openknowledge-core';
import { backgroundHostPaths, writeFederatedMcpPointer } from '@inkeep/openknowledge-core/server';
import { ossInstall } from './oss-install.test-helper.ts';

export function writeSyncedFolderRegistry(
  stateRoot: string,
  bindings: readonly { readonly folder: string; readonly projectUrl: string }[],
): void {
  mkdirSync(join(stateRoot, 'background'), { recursive: true });
  writeFileSync(
    join(stateRoot, 'background', 'folder-bindings.json'),
    JSON.stringify({
      version: 1,
      bindings: bindings.map((binding) => ({ ...binding, principalId: null })),
    }),
  );
}

export function switchedServerFolders() {
  const server = 'https://selected.test';
  const home = realpathSync(ossInstall(server));
  const { stateRoot, dataDir } = backgroundHostPaths(DESKTOP_PRODUCTS.oss, home);
  const dormant = join(home, 'Dormant');
  const active = join(home, 'Active');
  mkdirSync(dormant);
  mkdirSync(active);
  writeSyncedFolderRegistry(stateRoot, [
    { folder: dormant, projectUrl: 'https://other.test/brains/p1' },
    { folder: active, projectUrl: 'https://selected.test/brains/p1' },
  ]);
  writeFederatedMcpPointer(home, {
    resource: 'https://selected.test/mcp',
    issuer: server,
    keyringService: 'test',
  });
  const fetch: typeof globalThis.fetch = async () =>
    Response.json({
      jsonrpc: '2.0',
      id: 1,
      result: {
        content: [{ type: 'text', text: 'listed' }],
        structuredContent: {
          brains: [
            { id: 'p1', name: 'one', qualifiedName: 'team/one' },
            { id: 'p2', name: 'two', qualifiedName: 'team/two' },
          ],
        },
      },
    });
  return {
    home,
    env: { OPENKNOWLEDGE_CHANNEL: 'oss', OK_CLOUD_ORIGIN: server },
    stateRoot,
    active,
    dormant,
    fetch,
    registry: join(dataDir, 'folder-bindings.json'),
  };
}
