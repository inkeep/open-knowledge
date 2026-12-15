import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { BrainOperationError } from './brain-operation-error.ts';
import { contentPathAdmission, snapshotServerContentScope } from './server-content-policy.ts';
import { scopedDeleteSource, scopedRestoreTarget } from './services/trash-guards.ts';

vi.mock('node:fs', async (importOriginal) => {
  const fs = await importOriginal<typeof import('node:fs')>();
  const reportedAsMissing = <Call extends (...args: never[]) => unknown>(call: Call): Call =>
    ((...args: Parameters<Call>) => {
      try {
        return Reflect.apply(call, fs, args);
      } catch (error) {
        if (!(error instanceof Error) || !('code' in error) || error.code !== 'ENOTDIR')
          throw error;
        const options: unknown = args[1];
        if (
          typeof options === 'object' &&
          options !== null &&
          'throwIfNoEntry' in options &&
          options.throwIfNoEntry === false
        )
          return undefined;
        throw Object.assign(new Error(error.message.replace('ENOTDIR', 'ENOENT')), {
          code: 'ENOENT',
        });
      }
    }) as Call;
  return {
    ...fs,
    lstatSync: reportedAsMissing(fs.lstatSync),
    statSync: reportedAsMissing(fs.statSync),
    realpathSync: Object.assign(reportedAsMissing(fs.realpathSync), {
      native: reportedAsMissing(fs.realpathSync.native),
    }),
  };
});

let content: string;
beforeEach(() => {
  content = join(realpathSync(mkdtempSync(join(tmpdir(), 'ok-path-under-file-'))), 'content');
  mkdirSync(join(content, 'folder'), { recursive: true });
  writeFileSync(join(content, 'sub'), 'A plain file.\n');
});
afterEach(() => {
  rmSync(join(content, '..'), { recursive: true, force: true });
});

const outcome = (admit: () => void) => {
  try {
    admit();
    return 'admitted';
  } catch (error) {
    if (error instanceof BrainOperationError)
      return { status: error.problem.status, title: error.message };
    return error instanceof Error ? error.name : String(error);
  }
};

test('on a disk that reports a path under a file as missing, as Windows does, an entry or subtree under the file is refused as a name collision naming the file, and the page or folder under it stays a source', () => {
  const admit = contentPathAdmission(snapshotServerContentScope(content), content);
  const fileInTheWay = { status: 409, title: 'A file named sub already exists.' };
  expect({
    entry: outcome(() => admit('sub/page.md', 'entry')),
    deeper: outcome(() => admit('sub/deeper/page.md', 'entry')),
    subtree: outcome(() => admit('sub/inner', 'subtree')),
    source: outcome(() => admit('sub/inside.md', 'source')),
    folderSource: outcome(() => admit('sub/inner', 'subtree-source')),
  }).toEqual({
    entry: fileInTheWay,
    deeper: fileInTheWay,
    subtree: fileInTheWay,
    source: 'admitted',
    folderSource: 'admitted',
  });
});

test('on a disk that reports a path under a file as missing, a missing path under folders that exist or do not exist yet is still admitted', () => {
  const admit = contentPathAdmission(snapshotServerContentScope(content), content);
  expect({
    entry: outcome(() => admit('folder/new.md', 'entry')),
    deeper: outcome(() => admit('new-folder/deeper/new.md', 'entry')),
    subtree: outcome(() => admit('new-folder', 'subtree')),
    source: outcome(() => admit('folder/gone.md', 'source')),
    folderSource: outcome(() => admit('new-folder', 'subtree-source')),
  }).toEqual({
    entry: 'admitted',
    deeper: 'admitted',
    subtree: 'admitted',
    source: 'admitted',
    folderSource: 'admitted',
  });
});

test('on a disk that reports a path under a file as missing, the trash admits a folder or an attachment under the file as a delete source and refuses to restore there, naming the file', () => {
  const scope = snapshotServerContentScope(content);
  const deleteSource = scopedDeleteSource(scope, content);
  const restoreTarget = scopedRestoreTarget(scope, content);
  expect({
    folder: outcome(() => deleteSource('sub/deeper')),
    attachment: outcome(() => deleteSource('sub/picture.png')),
    restore: outcome(() => restoreTarget('sub/deeper/page.md')),
  }).toEqual({
    folder: 'admitted',
    attachment: 'admitted',
    restore: { status: 409, title: 'A file named sub already exists.' },
  });
});
