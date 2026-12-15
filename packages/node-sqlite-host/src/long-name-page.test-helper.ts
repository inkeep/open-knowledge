import { readdirSync } from 'node:fs';
import { join } from 'node:path';
import { getLogger } from '@inkeep/openknowledge-server';
import { expect, onTestFinished, test, vi } from 'vitest';
import { isPublicationArtifactOf } from '../../daemon/src/publication-artifact.test-helper.ts';
import {
  deletePage,
  livePageNames,
  makeFolderHostSandbox,
  onDisk,
  renamePage,
} from './folder-host-rig.test-helper.ts';

export function registerLongNamePageTests(): void {
  test('a page deleted in the app whose file name left no room for the old moved-aside name is moved aside and removed, and files settle', async () => {
    const stem = 'n'.repeat(247);
    const sandbox = await makeFolderHostSandbox(
      { [`${stem}.md`]: '# Long\n\nBase.\n', 'b.md': '# B\n\nBase B.\n' },
      'ok-failing-publication-',
    );
    onTestFinished(() => sandbox.close());
    const host = await sandbox.start();
    await host.opening;
    const files = host.localBrain.files;
    await files.reconcile();
    expect(await livePageNames(host)).toEqual(['b.md', `${stem}.md`]);
    const warn = vi.spyOn(getLogger('local-projector'), 'warn');
    onTestFinished(() => warn.mockRestore());

    expect(await deletePage(host, `${stem}.md`)).toBe(200);
    const removed = await files.reconcile();

    expect(removed.projection.failedPublications).toBeUndefined();
    expect(readdirSync(sandbox.folder).filter((name) => name.startsWith(stem))).toEqual([]);
    expect(
      readdirSync(sandbox.folder).filter((name) => isPublicationArtifactOf(name, `${stem}.md`)),
    ).toEqual([]);
    expect(warn).not.toHaveBeenCalledWith(
      expect.anything(),
      expect.stringContaining('no room for the moved-aside name'),
    );
    expect(await livePageNames(host)).toEqual(['b.md']);
    expect(await files.withFilesSettled(async () => 'ran')).toBe('ran');
  });

  test('a page renamed in the app whose old file name left no room for the old moved-aside name has its old file moved aside and removed, and files settle', async () => {
    const stem = 'n'.repeat(247);
    const sandbox = await makeFolderHostSandbox(
      { [`${stem}.md`]: '# Long\n\nBase.\n', 'b.md': '# B\n\nBase B.\n' },
      'ok-failing-publication-',
    );
    onTestFinished(() => sandbox.close());
    const host = await sandbox.start();
    await host.opening;
    const files = host.localBrain.files;
    await files.reconcile();
    const warn = vi.spyOn(getLogger('local-projector'), 'warn');
    onTestFinished(() => warn.mockRestore());

    await renamePage(host, `${stem}.md`, 'renamed.md');
    const renamed = await files.reconcile();

    expect(renamed.projection.failedPublications).toBeUndefined();
    expect(readdirSync(sandbox.folder).filter((name) => name.startsWith(stem))).toEqual([]);
    expect(
      readdirSync(sandbox.folder).filter(
        (name) =>
          isPublicationArtifactOf(name, `${stem}.md`) ||
          isPublicationArtifactOf(name, 'renamed.md'),
      ),
    ).toEqual([]);
    expect(warn).not.toHaveBeenCalledWith(
      expect.anything(),
      expect.stringContaining('no room for the moved-aside name'),
    );
    expect(await onDisk(join(sandbox.folder, 'renamed.md'))).toBe('# Long\n\nBase.\n');
    expect(await livePageNames(host)).toEqual(['b.md', 'renamed.md']);
    expect(await files.withFilesSettled(async () => 'ran')).toBe('ran');
  });
}
