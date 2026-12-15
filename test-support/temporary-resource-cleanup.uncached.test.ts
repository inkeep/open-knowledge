import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, test, vi } from 'vitest';
import { createRestartableServer } from '../packages/app/tests/integration/restartable-server.test-helper.ts';
import { createTestServer } from '../packages/app/tests/integration/test-harness.ts';
import { withTempDir } from './temp-dir.test-helper.ts';

async function withIsolatedTemp(fn: (root: string) => Promise<void>): Promise<void> {
  await withTempDir('ok-acquisition-cleanup-', async (root) => {
    for (const key of ['TMPDIR', 'TMP', 'TEMP']) vi.stubEnv(key, root);
    try {
      await fn(root);
    } finally {
      vi.unstubAllEnvs();
    }
  });
}

function callerHome(root: string, provided: boolean): string | undefined {
  const home = join(root, 'caller-home');
  mkdirSync(home);
  writeFileSync(join(home, 'keep.txt'), 'caller-owned');
  return provided ? home : undefined;
}

test.each([false, true])(
  'integration server releases a rejected acquisition without deleting caller paths (provided home: %s)',
  async (provided) => {
    await withIsolatedTemp(async (root) => {
      const configHomedirOverride = callerHome(root, provided);
      const owner = await createTestServer();
      try {
        const before = readdirSync(root).sort();
        expect(before.some((name) => name.startsWith('ok-test-host-'))).toBe(true);
        const failure: unknown = await createTestServer({
          contentDir: owner.contentDir,
          keepContentDir: true,
          configHomedirOverride,
        }).then(
          async (unexpected) => {
            await unexpected.cleanup();
            return undefined;
          },
          (error: unknown) => error,
        );
        expect(failure).toMatchObject({ name: 'ServerLockCollisionError' });
        expect.soft(readdirSync(root).sort()).toEqual(before);
        expect(existsSync(join(owner.contentDir, 'test-doc.md'))).toBe(true);
        expect(readFileSync(join(root, 'caller-home', 'keep.txt'), 'utf8')).toBe('caller-owned');
      } finally {
        await owner.cleanup();
      }
    });
  },
);

test.each([false, true])(
  'restartable server releases a rejected acquisition without deleting caller paths (provided home: %s)',
  async (provided) => {
    await withIsolatedTemp(async (root) => {
      const content = join(root, 'content');
      mkdirSync(content);
      writeFileSync(join(content, '.openknowledge'), 'caller-owned file');
      const configHomedirOverride = callerHome(root, provided);
      const before = readdirSync(root).sort();
      const failure: unknown = await createRestartableServer({
        contentDir: content,
        configHomedirOverride,
      }).then(
        async (unexpected) => {
          await unexpected.shutdown();
          return undefined;
        },
        (error: unknown) => error,
      );
      expect(failure).toMatchObject({ code: 'EEXIST' });
      expect.soft(readdirSync(root).sort()).toEqual(before);
      expect(readFileSync(join(content, '.openknowledge'), 'utf8')).toBe('caller-owned file');
      expect(readFileSync(join(root, 'caller-home', 'keep.txt'), 'utf8')).toBe('caller-owned');
    });
  },
);
