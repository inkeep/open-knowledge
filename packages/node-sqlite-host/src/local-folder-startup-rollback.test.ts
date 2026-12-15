import { existsSync } from 'node:fs';
import { join } from 'node:path';
import {
  importProgressPath,
  localBrainDirectory,
} from '@inkeep/openknowledge-core/brain-discovery';
import { withServerAuthorityBrainDirs } from '@inkeep/openknowledge-server';
import { expect, test, vi } from 'vitest';
import { holdImportProgressRemoval } from './first-open-window.test-helper.ts';
import { makeFolderHostSandbox } from './folder-host-rig.test-helper.ts';

const watchFailure = vi.hoisted(() => ({
  beforeFailing: async (): Promise<void> => undefined,
}));

vi.mock('./folder-watchers.ts', async (importOriginal) => {
  const original = await importOriginal<typeof import('./folder-watchers.ts')>();
  return {
    ...original,
    watchFolderIgnoreRules: async () => {
      await watchFailure.beforeFailing();
      throw new Error('The ignore rules could not be watched');
    },
  };
});

test('a first open whose startup fails keeps folder ownership through removal of its import progress record', async ({
  onTestFinished,
}) => {
  const sandbox = await makeFolderHostSandbox(
    {
      '.openknowledge/config.yml': 'content:\n  attachmentFolderPath: media\n',
      'welcome.md': '# Welcome\n',
    },
    'ok-startup-rollback-',
  );
  onTestFinished(() => sandbox.close());
  const { folder } = sandbox;
  const stateRoot = join(sandbox.root, 'state');
  const registry = join(sandbox.root, 'authority', 'registry.sqlite');

  let record: string | undefined;
  let held: ReturnType<typeof holdImportProgressRemoval> | undefined;
  const ownersAtRemoval: Array<ReadonlySet<string> | null> = [];
  watchFailure.beforeFailing = async () => {
    const published = await vi.waitFor(
      () => {
        if (record === undefined || !existsSync(record))
          throw new Error('the import progress record was not published before the watch failed');
        return record;
      },
      { timeout: 10_000 },
    );
    withServerAuthorityBrainDirs((dirs) => expect(dirs).toEqual(new Set([folder])), registry);
    held = holdImportProgressRemoval(
      published,
      new Set(['local.import-progress.finish', 'local.authority.release']),
      () => withServerAuthorityBrainDirs((dirs) => ownersAtRemoval.push(dirs), registry),
    );
  };

  await expect(
    sandbox.start({
      diagnosticsRecord: false,
      onInitialImportStart: (brainId) => {
        record = importProgressPath(localBrainDirectory(stateRoot, brainId));
      },
      onCloseStep: (event) => held?.onCloseStep(event),
    }),
  ).rejects.toThrow('The ignore rules could not be watched');

  withServerAuthorityBrainDirs((dirs) => expect(dirs).toEqual(new Set()), registry);
  expect(held?.removal).toEqual({ entered: true, existedOnEntry: true, completed: true });
  expect(record !== undefined && existsSync(record)).toBe(false);
  expect(ownersAtRemoval).toEqual([new Set([folder])]);
});
