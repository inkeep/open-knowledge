import { describe, expect, onTestFinished, test, vi } from 'vitest';
import { livePageNames, makeFolderHostSandbox } from './folder-host-rig.test-helper.ts';
import { registerLongNamePageTests } from './long-name-page.test-helper.ts';

vi.mock('@inkeep/openknowledge-core/asset-naming', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@inkeep/openknowledge-core/asset-naming')>()),
  hostNameRulesOf: () => 'windows' as const,
}));

vi.mock('node:fs', async (importOriginal) => {
  const { nameTooLongMissingFs } = await import('./name-too-long-missing.test-helper.ts');
  return nameTooLongMissingFs(await importOriginal<typeof import('node:fs')>());
});

vi.mock('node:fs/promises', async (importOriginal) => {
  const { nameTooLongMissingFsPromises } = await import('./name-too-long-missing.test-helper.ts');
  return nameTooLongMissingFsPromises(await importOriginal<typeof import('node:fs/promises')>());
});

describe('on a disk that reports a name too long for it as missing, under Windows name rules, as Windows does', () => {
  test('the host runs Windows name rules: a file with a Windows device name is held, not taken in as a page', async () => {
    const sandbox = await makeFolderHostSandbox(
      { 'con.md': '# Con\n', 'b.md': '# B\n' },
      'ok-windows-rules-',
    );
    onTestFinished(() => sandbox.close());
    const host = await sandbox.start();
    await host.opening;
    await host.localBrain.files.reconcile();

    expect(await livePageNames(host)).toEqual(['b.md']);
  });

  registerLongNamePageTests();
});
