import { describe, vi } from 'vitest';
import { registerFolderAtAttachmentTests } from './folder-at-attachment.test-helper.ts';

vi.mock('node:fs', async (importOriginal) => {
  const { pathUnderFileMissingFs } = await import('./path-under-file-missing.test-helper.ts');
  return pathUnderFileMissingFs(await importOriginal<typeof import('node:fs')>());
});

vi.mock('node:fs/promises', async (importOriginal) => {
  const { pathUnderFileMissingFsPromises } = await import(
    './path-under-file-missing.test-helper.ts'
  );
  const { lstatSync } = await vi.importActual<typeof import('node:fs')>('node:fs');
  return pathUnderFileMissingFsPromises(
    await importOriginal<typeof import('node:fs/promises')>(),
    lstatSync,
  );
});

describe('on a disk that reports a path under a file as missing, as Windows does', () => {
  registerFolderAtAttachmentTests();
});
