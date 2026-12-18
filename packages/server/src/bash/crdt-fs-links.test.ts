import { describe, expect, test, vi } from 'vitest';
import { runBrainCommand } from './brain-shell.ts';
import { memoryStore } from './crdt-fs.test-helper.ts';
import { CrdtFileSystem } from './crdt-fs.ts';

const FILES = {
  '.agents/skills/s/SKILL.md': '# S\nskill body\n',
  'docs/a.md': 'alpha\n',
  'other.md': 'unrelated\n',
};

const FOLDERS = ['', '.claude', '.agents', '.agents/skills', '.agents/skills/s', 'docs'];

const LINKS = {
  '.claude/skills': '../.agents/skills',
  notes: 'docs',
  'CLAUDE.md': 'docs/a.md',
  broken: 'missing',
};

function linkedStore() {
  return memoryStore(FILES, FOLDERS, { links: LINKS });
}

async function exec(command: string, store = linkedStore()) {
  return { store, ...(await runBrainCommand({ store, command })) };
}

describe('exec reads and writes through links', () => {
  test('cat through a folder link prints the real skill', async () => {
    const run = await exec('cat .claude/skills/s/SKILL.md');

    expect(run).toMatchObject({ exitCode: 0, stdout: '# S\nskill body\n' });
    expect(run.reads.map((read) => read.documentPath)).toEqual(['.agents/skills/s/SKILL.md']);
  });

  test('cat through a page link prints the real page', async () => {
    expect(await exec('cat CLAUDE.md')).toMatchObject({ exitCode: 0, stdout: 'alpha\n' });
  });

  test('sed -i on a page link replaces the link and leaves the target unchanged', async () => {
    const run = await exec("sed -i 's/alpha/beta/' CLAUDE.md && cat CLAUDE.md docs/a.md");

    expect(run).toMatchObject({ exitCode: 0, stdout: 'beta\nalpha\n', stderr: '' });
    expect(run.changes?.catalog.removedSymlinks).toEqual(['CLAUDE.md']);
    expect(run.changes?.wrote).toEqual([{ path: 'CLAUDE.md', op: 'create', bytes: 5 }]);
  });

  test('an append and a sed through a folder link change the real document', async () => {
    const run = await exec(
      "echo x >> .claude/skills/s/SKILL.md && sed -i 's/body/text/' .claude/skills/s/SKILL.md && cat .agents/skills/s/SKILL.md",
    );

    expect(run).toMatchObject({ exitCode: 0, stdout: '# S\nskill text\nx\n' });
    expect(run.changes?.wrote).toEqual([
      { path: '.agents/skills/s/SKILL.md', op: 'update', bytes: expect.any(Number) },
    ]);
    expect(run.changes?.documents.map((document) => document.documentPath)).toEqual([
      '.agents/skills/s/SKILL.md',
    ]);
  });

  test('a create under a folder link lands in the real folder and makes no folder named like the link', async () => {
    const run = await exec(
      'mkdir -p .claude/skills/new && echo y > .claude/skills/new/SKILL.md && cat .agents/skills/new/SKILL.md',
    );

    expect(run).toMatchObject({ exitCode: 0, stdout: 'y\n' });
    expect(run.changes?.wrote).toEqual([
      { path: '.agents/skills/new', op: 'mkdir' },
      { path: '.agents/skills/new/SKILL.md', op: 'create', bytes: 2 },
    ]);
    expect(run.changes?.catalog.createdFolders).toEqual(['.agents/skills/new']);
  });
});

describe('exec inspects links truthfully', () => {
  test('lstat reports a link, readlink prints its stored target and realpath the real path', async () => {
    const run = await exec(
      'test -L .claude/skills && echo link; readlink .claude/skills; readlink CLAUDE.md; cd .claude/skills/s && pwd -P',
    );

    expect(run).toMatchObject({
      exitCode: 0,
      stdout: 'link\n../.agents/skills\ndocs/a.md\n/brain/.agents/skills/s\n',
    });
  });

  test('stat of a link follows it', async () => {
    const run = await exec('test -d .claude/skills && echo dir; stat -c %s CLAUDE.md');

    expect(run).toMatchObject({ exitCode: 0, stdout: 'dir\n6\n' });
  });

  test('readlink of a real entry fails as it does for a non-link', async () => {
    const run = await exec('readlink docs/a.md');

    expect(run.exitCode).not.toBe(0);
    expect(run.stdout).toBe('');
  });

  test('ls -R and find list a folder link and never descend into it', async () => {
    const ls = await exec('ls -R .claude');
    const find = await exec('find .claude');

    expect(ls).toMatchObject({ exitCode: 0, stdout: '.claude:\nskills\n' });
    expect(find).toMatchObject({ exitCode: 0, stdout: '.claude\n.claude/skills\n' });
  });

  test('ls -l shows a link as itself with its target and real entries unchanged', async () => {
    const link = await exec('ls -l .claude');
    const real = await exec('ls -l docs; ls -ld docs');

    expect(link.exitCode).toBe(0);
    expect(link.stdout.split('\n')[1]).toMatch(/^l.* skills -> \.\.\/\.agents\/skills$/);
    expect(real.exitCode).toBe(0);
    expect(real.stdout).toMatch(
      /^total 1\n-rw-r--r-- 1 user user +6 .* a\.md\ndrwxr-xr-x .* docs\n$/,
    );
  });

  test('ls -F marks a link with @', async () => {
    const run = await exec('ls -F .claude');

    expect(run).toMatchObject({ exitCode: 0, stdout: 'skills@\n' });
  });

  test('a dangling link is listed and lstat sees it, but reading through it is not-found', async () => {
    const run = await exec('ls; test -L broken && echo link; test -e broken || echo missing');
    const read = await exec('cat broken');

    expect(run.stdout).toBe(
      ['CLAUDE.md', 'broken', 'docs', 'notes', 'other.md', 'link', 'missing', ''].join('\n'),
    );
    expect(read.exitCode).not.toBe(0);
    expect(read.stderr).toContain('No such file or directory');
  });
});

describe('the grep prefilter keys a linked document by the real document', () => {
  test('grep through a link finds the real document and skips ones that cannot match', async () => {
    const store = linkedStore();
    const run = await exec('grep -l alpha notes/a.md CLAUDE.md other.md', store);

    expect(run).toMatchObject({ exitCode: 0, stdout: 'notes/a.md\nCLAUDE.md\n' });
    expect(store.calls.mentionScans).toBe(1);
    expect(run.reads.map((read) => read.documentPath)).toEqual(['docs/a.md', 'docs/a.md']);
  });
});

test('realpath follows a backtracking link with linear path parsing work', async () => {
  const base = 'a/'.repeat(1000);
  const path = `${base}Alias`;
  const target = `${'a/../'.repeat(600)}a`;
  const fs = new CrdtFileSystem(memoryStore({}, ['', `${base}a`], { links: { [path]: target } }));
  expect(await fs.exists(base)).toBe(true);
  const { resolved, parsed } = (() => {
    using split = vi.spyOn(String.prototype, 'split');
    const resolved = fs.realpath(path);
    const parsed = split.mock.contexts.reduce<number>(
      (sum, value) => sum + String(value).length,
      0,
    );
    return { resolved, parsed };
  })();
  expect(await resolved).toBe(`/${base}a`);
  expect(parsed).toBeGreaterThan(0);
  expect(parsed).toBeLessThan(10 * (path.length + target.length));
});

test('link traversal reports missing paths but skips descendants of a file', async () => {
  const fs = new CrdtFileSystem(linkedStore());
  expect(await fs.exists('notes/gone/sub/page.md')).toBe(false);
  expect(fs.missed()).toEqual(['docs/gone', 'docs/gone/sub', 'docs/gone/sub/page.md']);
  expect(await fs.exists('notes/a.md/sub/child')).toBe(false);
  expect(fs.missed()).toEqual(['docs/gone', 'docs/gone/sub', 'docs/gone/sub/page.md']);
});

test('reports a repeated missing parent once while a relative target backs out of it', async () => {
  const base = 'a/'.repeat(1000);
  const path = `${base}Alias`;
  const target = `${'x/y/../../'.repeat(300)}a`;
  const fs = new CrdtFileSystem(memoryStore({}, ['', `${base}a`], { links: { [path]: target } }));
  expect(await fs.exists(base)).toBe(true);
  const { resolved, joined } = (() => {
    using join = vi.spyOn(Array.prototype, 'join');
    const resolved = fs.realpath(path);
    const joined = join.mock.results.reduce((sum, result) => sum + String(result.value).length, 0);
    return { resolved, joined };
  })();
  expect(await resolved).toBe(`/${base}a`);
  expect(fs.missed()).toEqual([`${base}x`]);
  expect(joined).toBeGreaterThan(0);
  expect(joined).toBeLessThan(10 * (path.length + target.length));
});
