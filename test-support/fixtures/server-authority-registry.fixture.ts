import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, test } from 'vitest';
import { testAuthorityRegistryPath } from '../server-authority-registry.test-helper.ts';
import { withTempDir } from '../temp-dir.test-helper.ts';

test('folder host acquires in the authority registry it is given', async () => {
  const { startLocalFolderHost } = await import(
    '../../packages/node-sqlite-host/src/local-folder.ts'
  );
  await withTempDir('ok-registry-folder-host-', async (root) => {
    const content = join(root, 'notes');
    mkdirSync(join(content, '.openknowledge'), { recursive: true });
    writeFileSync(join(content, '.openknowledge', 'config.yml'), 'content:\n  dir: .\n');
    const host = await startLocalFolderHost({
      contentDir: content,
      diagnosticsRecord: false,
      stateRoot: join(root, 'state'),
      authorityRegistryPath: testAuthorityRegistryPath,
      skillsHome: join(root, 'home'),
    });
    try {
      expect(existsSync(testAuthorityRegistryPath)).toBe(true);
    } finally {
      await host.close();
    }
  });
});

test('integration server uses the shared authority registry', async () => {
  const { createTestServer } = await import('../../packages/app/tests/integration/test-harness.ts');
  const server = await createTestServer();
  try {
    expect(existsSync(testAuthorityRegistryPath)).toBe(true);
  } finally {
    await server.cleanup();
  }
});

test('restartable server uses the shared authority registry', async () => {
  const { createRestartableServer } = await import(
    '../../packages/app/tests/integration/restartable-server.test-helper.ts'
  );
  const server = await createRestartableServer();
  try {
    expect(existsSync(testAuthorityRegistryPath)).toBe(true);
  } finally {
    await server.shutdown();
  }
});
