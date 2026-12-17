import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { BrainOperationError } from './brain-operation-error.ts';
import * as projectRoots from './fs/find-brain-root.ts';
import {
  PathContainmentError,
  PrivateStateSymlinkError,
  SymlinkEscapeError,
  SymlinkLoopError,
} from './fs-safety.ts';
import {
  assertServerContentPath,
  assertServerContentSubtree,
  ContentScopeAdmissionError,
  canonicalContentPath,
  contentPathAdmission,
  snapshotServerContentScope,
} from './server-content-policy.ts';

let root: string;
beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'ok-authority-policy-')));
});
afterEach(() => {
  vi.restoreAllMocks();
  rmSync(root, { recursive: true, force: true });
});

test('an unreadable marker does not abandon sibling brain exclusions', () => {
  for (const name of ['first', 'second']) {
    mkdirSync(join(root, name, '.openknowledge'), { recursive: true });
    writeFileSync(join(root, name, '.openknowledge', 'config.yml'), '');
  }
  const probe = projectRoots.isProjectRoot;
  let unreadable: string | undefined;
  vi.spyOn(projectRoots, 'isProjectRoot').mockImplementation((path) => {
    if (unreadable === undefined) {
      unreadable = path;
      throw Object.assign(new Error('Permission denied'), { code: 'EACCES' });
    }
    return probe(path);
  });
  const scope = snapshotServerContentScope(root);
  expect(scope.kind).toBe('tree');
  if (scope.kind !== 'tree') throw new Error('Expected tree scope');
  expect(scope.excluded).toHaveLength(1);
  expect(scope.excluded[0]).not.toBe(unreadable);
});

test('removing a nested marker never expands a captured epoch', () => {
  const child = join(root, 'nested');
  mkdirSync(join(child, '.openknowledge'), { recursive: true });
  writeFileSync(join(child, '.openknowledge', 'config.yml'), '');
  const scope = snapshotServerContentScope(root);
  unlinkSync(join(child, '.openknowledge', 'config.yml'));
  expect(() => assertServerContentPath(scope, join(child, 'new.md'))).toThrow(/nested brain/i);
  expect(() => assertServerContentSubtree(scope, root)).toThrow(/nested brain/i);
  expect(() => assertServerContentPath(scope, join(root, 'own.md'))).not.toThrow();
});

test.each(['build', 'vendor', 'node_modules', '.cache'])(
  'marked brains inside %s are excluded even when ingestion skips that directory',
  (directory) => {
    const child = join(root, directory, 'nested');
    mkdirSync(join(child, '.openknowledge'), { recursive: true });
    writeFileSync(join(child, '.openknowledge', 'config.yml'), '');
    expect(snapshotServerContentScope(root)).toMatchObject({
      kind: 'tree',
      excluded: [realpathSync.native(child)],
    });
  },
);

test('a preview admits only its exact physical file, not sibling docs or folders', () => {
  writeFileSync(join(root, 'one.md'), '# One\n');
  symlinkSync(join(root, 'one.md'), join(root, 'alias.md'), 'file');
  const scope = snapshotServerContentScope(root, 'one.md');
  expect(() => assertServerContentPath(scope, join(root, 'alias.md'))).not.toThrow();
  expect(() => assertServerContentPath(scope, join(root, 'two.md'))).toThrow(/does not own/i);
  expect(() => assertServerContentSubtree(scope, root)).toThrow(/does not own/i);
});

test('missing paths retain their suffix when canonicalized through an existing alias', () => {
  mkdirSync(join(root, 'real'));
  symlinkSync(join(root, 'real'), join(root, 'alias'), 'junction');
  expect(canonicalContentPath(join(root, 'alias', 'missing', 'doc.md'))).toBe(
    join(realpathSync.native(join(root, 'real')), 'missing', 'doc.md'),
  );
});

test('scope paths use the native directory spelling, including missing descendants', () => {
  const directory = join(root, 'ContentCase');
  mkdirSync(directory);
  const native = realpathSync.native(directory);
  expect(snapshotServerContentScope(directory).path).toBe(native);
  expect(canonicalContentPath(join(directory, 'missing', 'note.md'))).toBe(
    join(native, 'missing', 'note.md'),
  );
});

describe('the source admission of a document rename or delete', () => {
  let content: string;
  let outside: string;
  beforeEach(() => {
    content = join(root, 'content');
    outside = join(root, 'outside');
    mkdirSync(content);
    mkdirSync(outside);
    writeFileSync(join(outside, 'page.md'), '# Outside\n');
  });
  const thrown = (admit: () => void): string => {
    try {
      admit();
      return 'admitted';
    } catch (error) {
      return error instanceof Error ? error.name : String(error);
    }
  };
  const admission = (singleFile?: string) =>
    contentPathAdmission(snapshotServerContentScope(content, singleFile), content);

  test('admits a page whose file is a link outside the folder, without following it, where an entry is refused', () => {
    symlinkSync(join(outside, 'page.md'), join(content, 'page.md'));
    const admit = admission();
    expect({
      source: thrown(() => admit('page.md', 'source')),
      entry: thrown(() => admit('page.md', 'entry')),
    }).toEqual({ source: 'admitted', entry: SymlinkEscapeError.name });
  });

  test('admits a page whose file is a link that loops, where an entry is refused', () => {
    symlinkSync('page.md', join(content, 'page.md'));
    const admit = admission();
    expect({
      source: thrown(() => admit('page.md', 'source')),
      entry: thrown(() => admit('page.md', 'entry')),
    }).toEqual({ source: 'admitted', entry: SymlinkLoopError.name });
  });

  test('admits a page under a file that sits where its folder should be', () => {
    writeFileSync(join(content, 'sub'), 'a plain file\n');
    expect(thrown(() => admission()('sub/deeper/page.md', 'source'))).toBe('admitted');
  });

  test('refuses a path that leaves the folder, even where a link sits at it', () => {
    symlinkSync(join(outside, 'page.md'), join(root, 'page.md'));
    expect(thrown(() => admission()('../page.md', 'source'))).toBe(PathContainmentError.name);
  });

  test('refuses a link whose folder is a link outside the folder', () => {
    symlinkSync(outside, join(content, 'sub'));
    symlinkSync(join(outside, 'page.md'), join(outside, 'linked.md'));
    expect(thrown(() => admission()('sub/linked.md', 'source'))).toBe(SymlinkEscapeError.name);
  });

  test('refuses a link whose folder is a link that loops', () => {
    symlinkSync('sub', join(content, 'sub'));
    expect(thrown(() => admission()('sub/linked.md', 'source'))).toBe(SymlinkLoopError.name);
  });

  test('refuses a link whose folder is a link into private state', () => {
    mkdirSync(join(content, '.git'));
    symlinkSync(join(outside, 'page.md'), join(content, '.git', 'linked.md'));
    symlinkSync(join(content, '.git'), join(content, 'sub'));
    expect(thrown(() => admission()('sub/linked.md', 'source'))).toBe(
      PrivateStateSymlinkError.name,
    );
  });

  test('refuses a link whose folder became a nested project after the scope was captured', () => {
    mkdirSync(join(content, 'sub'));
    symlinkSync(join(outside, 'page.md'), join(content, 'sub', 'linked.md'));
    const admit = admission();
    mkdirSync(join(content, 'sub', '.openknowledge'));
    writeFileSync(join(content, 'sub', '.openknowledge', 'config.yml'), '');
    expect(thrown(() => admit('sub/linked.md', 'source'))).toBe('NestedProjectScopeError');
  });

  test('refuses, on a single-file server, a link that is not its file', () => {
    writeFileSync(join(content, 'one.md'), '# One\n');
    symlinkSync(join(outside, 'page.md'), join(content, 'two.md'));
    expect(thrown(() => admission('one.md')('two.md', 'source'))).toBe(
      ContentScopeAdmissionError.name,
    );
  });

  test('refuses a folder to move or delete that is a link outside the folder, sits under one, or holds a nested project, as it refuses the subtree', () => {
    symlinkSync(outside, join(content, 'linked'));
    mkdirSync(join(content, 'nested', '.openknowledge'), { recursive: true });
    writeFileSync(join(content, 'nested', '.openknowledge', 'config.yml'), '');
    const admit = admission();
    const asSubtreeAndSource = (path: string) => ({
      subtree: thrown(() => admit(path, 'subtree')),
      source: thrown(() => admit(path, 'subtree-source')),
    });
    expect({
      linked: asSubtreeAndSource('linked'),
      underLink: asSubtreeAndSource('linked/inner'),
      nested: asSubtreeAndSource('nested'),
    }).toEqual({
      linked: { subtree: SymlinkEscapeError.name, source: SymlinkEscapeError.name },
      underLink: { subtree: SymlinkEscapeError.name, source: SymlinkEscapeError.name },
      nested: { subtree: 'NestedProjectScopeError', source: 'NestedProjectScopeError' },
    });
  });
});

describe('the admission of a path under a file where one of its folders should be', () => {
  let content: string;
  let outside: string;
  beforeEach(() => {
    content = join(root, 'content');
    outside = join(root, 'outside');
    mkdirSync(content);
    mkdirSync(outside);
    writeFileSync(join(content, 'sub'), 'A plain file.\n');
  });
  const refusal = (admit: () => void) => {
    try {
      admit();
      return 'admitted';
    } catch (error) {
      if (error instanceof BrainOperationError)
        return { status: error.problem.status, type: error.problem.type, title: error.message };
      return error instanceof Error ? error.name : String(error);
    }
  };
  const admission = (singleFile?: string) =>
    contentPathAdmission(snapshotServerContentScope(content, singleFile), content);
  const fileInTheWay = {
    status: 409,
    type: 'urn:openknowledge:error:name-collision',
    title: 'A file named sub already exists.',
  };

  test('refuses an entry or a subtree under the file as a name collision naming the file', () => {
    const admit = admission();
    expect({
      entry: refusal(() => admit('sub/page.md', 'entry')),
      deeper: refusal(() => admit('sub/deeper/page.md', 'entry')),
      subtree: refusal(() => admit('sub/inner', 'subtree')),
    }).toEqual({ entry: fileInTheWay, deeper: fileInTheWay, subtree: fileInTheWay });
  });

  test('admits a folder under the file as the source of a move or delete', () => {
    const admit = admission();
    expect({
      folder: refusal(() => admit('sub/inner', 'subtree-source')),
      deeper: refusal(() => admit('sub/deeper/inner', 'subtree-source')),
    }).toEqual({ folder: 'admitted', deeper: 'admitted' });
  });

  test('refuses a path under a file reached through a folder link outside the folder as an escape, without naming it', () => {
    writeFileSync(join(outside, 'file'), 'Outside.\n');
    symlinkSync(outside, join(content, 'linked'));
    const admit = admission();
    expect({
      entry: refusal(() => admit('linked/file/page.md', 'entry')),
      folderSource: refusal(() => admit('linked/file/inner', 'subtree-source')),
    }).toEqual({ entry: SymlinkEscapeError.name, folderSource: SymlinkEscapeError.name });
  });

  test('refuses, on a single-file server, a path under a file it does not own as out of scope', () => {
    writeFileSync(join(content, 'one.md'), '# One\n');
    const admit = admission('one.md');
    expect({
      entry: refusal(() => admit('sub/page.md', 'entry')),
      folderSource: refusal(() => admit('sub/inner', 'subtree-source')),
    }).toEqual({
      entry: ContentScopeAdmissionError.name,
      folderSource: ContentScopeAdmissionError.name,
    });
  });
});
