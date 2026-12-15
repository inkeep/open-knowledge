import { describe, expect, test } from 'vitest';
import { runBrainCommand } from './brain-shell.ts';
import { memoryStore } from './crdt-fs.test-helper.ts';

const FILES = {
  '.agents/skills/x/SKILL.md': '# X\n',
  '.agents/skills/y/SKILL.md': '# Y\n',
  'docs/a.md': 'alpha\n',
  'docs/deep/b.md': 'beta\n',
};

const FOLDERS = [
  '',
  '.claude',
  '.agents',
  '.agents/skills',
  '.agents/skills/x',
  '.agents/skills/y',
  'docs',
  'docs/deep',
];

async function exec(command: string, links: Record<string, string> = {}) {
  const store = memoryStore(FILES, FOLDERS, { links });
  return { store, ...(await runBrainCommand({ store, command })) };
}

type Run = Awaited<ReturnType<typeof exec>>;

function linkChanges(run: Run) {
  const catalog = run.changes?.catalog;
  return {
    removed: catalog?.removedSymlinks ?? [],
    renamed: catalog?.renamedSymlinks ?? [],
    created: catalog?.createdSymlinks ?? [],
  };
}

const NONE = { removed: [], renamed: [], created: [] };

describe('ln -s creates links', () => {
  test('a relative and a /project absolute target each stage one link with its relative target', async () => {
    const run = await exec(
      'ln -s ../.agents/skills .claude/skills && ln -s /brain/.agents/skills .claude/skills2 && cat .claude/skills2/x/SKILL.md && readlink .claude/skills2',
    );

    expect(run).toMatchObject({ exitCode: 0, stdout: '# X\n../.agents/skills\n' });
    expect(linkChanges(run)).toEqual({
      ...NONE,
      created: [
        { path: '.claude/skills', target: '../.agents/skills', targetKind: 'folder', hops: 1 },
        { path: '.claude/skills2', target: '../.agents/skills', targetKind: 'folder', hops: 1 },
      ],
    });
    expect(run.refusal).toBeUndefined();
  });

  test('a dangling target is allowed and stages an unknown-kind link', async () => {
    const run = await exec('ln -s missing gone && test -L gone && echo link');

    expect(run).toMatchObject({ exitCode: 0, stdout: 'link\n' });
    expect(run.changes?.catalog.createdSymlinks).toEqual([
      { path: 'gone', target: 'missing', targetKind: 'unknown', hops: 1 },
    ]);
  });

  test.each([
    ['an existing folder', 'ln -s docs .claude'],
    ['an existing link', 'ln -s docs notes'],
    ['a dangling link', 'ln -s docs broken'],
  ])('ln -s onto %s fails with File exists and stages nothing', async (_label, command) => {
    const run = await exec(command, { notes: 'docs', broken: 'missing' });

    expect(run.exitCode).not.toBe(0);
    expect(run.stderr).toContain('File exists');
    expect(linkChanges(run)).toEqual(NONE);
  });

  test.each([
    ['a target outside the brain', 'ln -s ../../outside x', 'outside-brain', 'x'],
    ['an absolute target not under /brain', 'ln -s /etc/passwd x', 'outside-brain', 'x'],
    ['a Windows drive target', 'ln -s C:/Users/x/key x', 'outside-brain', 'x'],
    ['a Windows drive-relative target', 'ln -s C:key x', 'outside-brain', 'x'],
    [
      'a link inside .openknowledge',
      'ln -s docs .openknowledge/x',
      'reserved-path',
      '.openknowledge/x',
    ],
    ['a target inside .openknowledge', 'ln -s .openknowledge/state x', 'reserved-path', 'x'],
    ['a link named like a credentials file', 'ln -s notes/a .env', 'secret-path', '.env'],
    ['a page named link to a folder', 'ln -s docs page.md', 'symlink-kind-mismatch', 'page.md'],
    [
      'a folder named link to a page',
      'ln -s docs/a.md pagelink',
      'symlink-kind-mismatch',
      'pagelink',
    ],
    [
      'a folder link into its own ancestor',
      'ln -s .. docs/deep/up',
      'symlink-loop',
      'docs/deep/up',
    ],
    ['a link to itself', 'ln -s self self', 'symlink-loop', 'self'],
  ])('ln -s with %s is refused', async (_label, command, code, path) => {
    const run = await exec(command);

    expect(run.exitCode).not.toBe(0);
    expect(run.refusal).toMatchObject({ code, op: 'symlink', path });
    expect(run.changes).toBeUndefined();
  });

  test('a refused loop reads as ELOOP to the agent', async () => {
    const run = await exec('ln -s self self');

    expect(run.stderr).toContain('ELOOP');
  });

  test('a page link to a page is a page link', async () => {
    const run = await exec('ln -s docs/a.md CLAUDE.md && cat CLAUDE.md');

    expect(run).toMatchObject({ exitCode: 0, stdout: 'alpha\n' });
    expect(run.changes?.catalog.createdSymlinks).toEqual([
      { path: 'CLAUDE.md', target: 'docs/a.md', targetKind: 'page', hops: 1 },
    ]);
  });
});

describe('rm and mv of a link act on the link', () => {
  const linked = { '.claude/skills': '../.agents/skills' };

  test.each(['rm .claude/skills', 'rm -r .claude/skills', 'rm -rf .claude/skills'])(
    '%s removes only the link',
    async (command) => {
      const run = await exec(`${command} && ls .agents/skills && ls .claude`, linked);

      expect(run).toMatchObject({ exitCode: 0, stdout: 'x\ny\n' });
      expect(linkChanges(run)).toEqual({ ...NONE, removed: ['.claude/skills'] });
      expect(run.changes?.catalog).toMatchObject({ deletedDocs: [], deletedFolders: [] });
    },
  );

  test('rm of a dangling link removes it', async () => {
    const run = await exec('rm broken', { broken: 'missing' });

    expect(run.exitCode).toBe(0);
    expect(run.changes?.catalog.removedSymlinks).toEqual(['broken']);
  });

  test('rm -rf through a folder link removes the real skill', async () => {
    const run = await exec('rm -rf .claude/skills/x && ls .agents/skills', linked);

    expect(run).toMatchObject({ exitCode: 0, stdout: 'y\n' });
    expect(linkChanges(run)).toEqual(NONE);
    expect(run.changes?.catalog).toMatchObject({
      deletedDocs: [{ name: '.agents/skills/x/SKILL', path: '.agents/skills/x/SKILL.md' }],
      deletedFolders: ['.agents/skills/x'],
    });
  });

  test('mv of a link renames the link', async () => {
    const run = await exec('mv .claude/skills .claude/other && readlink .claude/other', linked);

    expect(run).toMatchObject({ exitCode: 0, stdout: '../.agents/skills\n' });
    expect(linkChanges(run)).toEqual({
      ...NONE,
      renamed: [{ from: '.claude/skills', to: '.claude/other' }],
    });
    expect(run.changes?.catalog.renamedFolders).toEqual([]);
  });

  test('ln -sfn re-points a link as a remove and a create', async () => {
    const run = await exec('ln -sfn ../docs .claude/skills && ls .claude/skills', linked);

    expect(run).toMatchObject({ exitCode: 0, stdout: 'a.md\ndeep\n' });
    expect(linkChanges(run)).toEqual({
      ...NONE,
      removed: ['.claude/skills'],
      created: [{ path: '.claude/skills', target: '../docs', targetKind: 'folder', hops: 1 }],
    });
  });

  test('a link carried by a folder move or removed with its folder stages no link change', async () => {
    const moved = await exec('mv .claude .claude2 && readlink .claude2/skills', linked);
    const removed = await exec('rm -r .claude', linked);

    expect(moved).toMatchObject({ exitCode: 0, stdout: '../.agents/skills\n' });
    expect(linkChanges(moved)).toEqual(NONE);
    expect(moved.changes?.catalog.renamedFolders).toEqual([{ from: '.claude', to: '.claude2' }]);
    expect(removed.exitCode).toBe(0);
    expect(linkChanges(removed)).toEqual(NONE);
    expect(removed.changes?.catalog.deletedFolders).toEqual(['.claude']);
  });

  test('a folder whose name differs from a link only in case is refused as a clash', async () => {
    const run = await exec('mkdir .claude/SKILLS', linked);

    expect(run.exitCode).not.toBe(0);
    expect(run.refusal).toMatchObject({ code: 'case-clash', path: '.claude/SKILLS' });
  });

  test('cp -r copies a link under the source folder as a link with the same target', async () => {
    const run = await exec('cp -r .claude backup && readlink backup/skills', linked);

    expect(run).toMatchObject({ exitCode: 0, stdout: '../.agents/skills\n' });
    expect(linkChanges(run).created).toEqual([
      { path: 'backup/skills', target: '../.agents/skills', targetKind: 'folder', hops: 1 },
    ]);
  });
});
