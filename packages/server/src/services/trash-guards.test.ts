import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { BrainOperationError } from '../brain-operation-error.ts';
import { snapshotServerContentScope } from '../server-content-policy.ts';
import { scopedDeleteSource, scopedRestoreTarget } from './trash-guards.ts';

describe('the trash guards on a path under a file where one of its folders should be', () => {
  let root: string;
  let content: string;
  beforeEach(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), 'ok-trash-guards-')));
    content = join(root, 'content');
    mkdirSync(content);
    mkdirSync(join(root, 'outside'));
    writeFileSync(join(root, 'outside', 'file'), 'Outside.\n');
    writeFileSync(join(content, 'sub'), 'A plain file.\n');
  });
  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });
  const outcome = (check: () => void) => {
    try {
      check();
      return 'admitted';
    } catch (error) {
      if (error instanceof BrainOperationError)
        return { status: error.problem.status, title: error.message };
      return error instanceof Error ? error.name : String(error);
    }
  };
  const guards = () => {
    const scope = snapshotServerContentScope(content);
    return {
      deleteSource: scopedDeleteSource(scope, content),
      restoreTarget: scopedRestoreTarget(scope, content),
    };
  };

  test('admit a folder or an attachment under the file as a delete source, and refuse to restore there, naming the file', () => {
    const { deleteSource, restoreTarget } = guards();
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

  test('refuse both under a file reached through a folder link outside the folder as an escape', () => {
    symlinkSync(join(root, 'outside'), join(content, 'linked'));
    const { deleteSource, restoreTarget } = guards();
    expect({
      delete: outcome(() => deleteSource('linked/file/deeper')),
      restore: outcome(() => restoreTarget('linked/file/deeper/page.md')),
    }).toEqual({
      delete: {
        status: 400,
        title: 'This path reaches outside the content directory, so nothing was deleted.',
      },
      restore: {
        status: 400,
        title: 'The place this item would be restored to is outside the content directory.',
      },
    });
  });
});
