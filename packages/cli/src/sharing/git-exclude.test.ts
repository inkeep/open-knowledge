import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { OPENKNOWLEDGE_DIR, RETIRED_HYPHENATED_CONFIG_DIR } from '@inkeep/openknowledge-core';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { configureTestGitRepository } from '../../../../test-support/configure-git-fixture.test-helper.ts';
import {
  getInstalledSkillProjectionPaths,
  getOkArtifactPaths,
  removeOkPathsFromGitExclude,
} from './git-exclude.ts';

function writeMarker(dir: string, skills: Record<string, string[]>): void {
  mkdirSync(join(dir, OPENKNOWLEDGE_DIR, 'local'), { recursive: true });
  writeFileSync(
    join(dir, OPENKNOWLEDGE_DIR, 'local', 'installed-skills.json'),
    JSON.stringify({
      schema: 1,
      skills: Object.fromEntries(
        Object.entries(skills).map(([name, hosts]) => [
          name,
          { hosts, scope: 'project', scripts: false, installedAt: '2026-06-05T00:00:00.000Z' },
        ]),
      ),
    }),
    'utf-8',
  );
}

function uniqueDir(prefix: string): string {
  return resolve(tmpdir(), `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2)}`);
}

function initGitRepo(dir: string): void {
  mkdirSync(dir, { recursive: true });
  execFileSync('git', ['init', '--initial-branch=main'], {
    cwd: dir,
    stdio: ['ignore', 'ignore', 'ignore'],
  });
  configureTestGitRepository(dir);
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: dir });
  execFileSync('git', ['config', 'user.name', 'Test User'], { cwd: dir });
}

function writeExclude(brainRoot: string, content: string): string {
  const path = join(brainRoot, '.git', 'info', 'exclude');
  writeFileSync(path, content, 'utf-8');
  return path;
}

function readExclude(brainRoot: string): string {
  return readFileSync(join(brainRoot, '.git', 'info', 'exclude'), 'utf-8');
}

describe('getOkArtifactPaths', () => {
  let dir: string;
  beforeEach(() => {
    dir = uniqueDir('artifact-paths-test');
    mkdirSync(dir, { recursive: true });
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it('returns the canonical artifact set, with the Pi bridge path older builds wrote (bundle projection carved out), when no config.yml exists', () => {
    expect([...getOkArtifactPaths(dir)].sort()).toEqual(
      [
        `${OPENKNOWLEDGE_DIR}/`,
        '.mcp.json',
        '.cursor/mcp.json',
        '.codex/config.toml',
        'opencode.json',
        '.pi/extensions/openknowledge.ts',
        '.pi/extensions/open-knowledge.ts',
        '.claude/launch.json',
      ].sort(),
    );
  });

  it('returns the same order on every call', () => {
    const a = getOkArtifactPaths(dir);
    const b = getOkArtifactPaths(dir);
    expect([...a]).toEqual([...b]);
  });

  it('never excludes an AUTHORED skill projection, marker or not', () => {
    writeMarker(dir, {
      'trip-log': ['claude', 'cursor', 'copilot'],
      openknowledge: ['claude'],
      'open-knowledge': ['claude'],
    });
    const paths = getOkArtifactPaths(dir);
    expect(paths).not.toContain('.claude/skills/trip-log/');
    expect(paths).not.toContain('.cursor/skills/trip-log/');
    expect(paths).not.toContain('.github/skills/trip-log/');
    expect(paths).toHaveLength(8);

    const projections = getInstalledSkillProjectionPaths(dir);
    expect(projections).toContain('.claude/skills/trip-log/');
    expect(projections).toContain('.cursor/skills/trip-log/');
    expect(projections).toContain('.github/skills/trip-log/');
    expect(projections).not.toContain('.claude/skills/openknowledge/');
    expect(projections).not.toContain('.claude/skills/open-knowledge/');
  });

  it('reads the marker fail-soft — a corrupt marker yields no projections', () => {
    mkdirSync(join(dir, OPENKNOWLEDGE_DIR, 'local'), { recursive: true });
    writeFileSync(
      join(dir, OPENKNOWLEDGE_DIR, 'local', 'installed-skills.json'),
      '{ corrupt',
      'utf-8',
    );
    expect(getOkArtifactPaths(dir)).toHaveLength(8);
    expect(getInstalledSkillProjectionPaths(dir)).toEqual([]);
  });
});

describe('nested brain exclusions', () => {
  let dir: string;
  beforeEach(() => {
    dir = uniqueDir('nested-project-exclude');
    initGitRepo(dir);
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  function seedArtifacts(brain: string): void {
    for (const directory of ['.openknowledge', '.cursor', 'docs/.openknowledge']) {
      mkdirSync(join(brain, directory), { recursive: true });
    }
    writeFileSync(join(brain, '.openknowledge/config.yml'), '{}\n');
    writeFileSync(join(brain, '.cursor/mcp.json'), '{}\n');
    writeFileSync(join(brain, '.mcp.json'), '{}\n');
    writeFileSync(join(brain, 'docs/.openknowledge/frontmatter.yml'), '{}\n');
  }

  function isIgnored(repository: string, path: string): boolean {
    try {
      execFileSync('git', ['check-ignore', '-q', '--stdin'], {
        cwd: repository,
        input: `${path}\n`,
        stdio: ['pipe', 'ignore', 'ignore'],
      });
      return true;
    } catch {
      return false;
    }
  }

  const escapedFolders: Record<string, string> = {
    notes: 'notes',
    'notes [draft]': 'notes\\ \\[draft\\]',
    'notes [draft]*?': 'notes\\ \\[draft\\]\\*\\?',
  };

  function localOnlyLinesAnOlderBuildWrote(folder: string): string {
    const scope = `/${escapedFolders[folder]}`;
    return [
      `${scope}/**/.open-knowledge/`,
      `${scope}/**/.mcp.json`,
      `${scope}/.cursor/mcp.json`,
      `${scope}/.codex/config.toml`,
      `${scope}/**/opencode.json`,
      `${scope}/.pi/extensions/open-knowledge.ts`,
      `${scope}/.claude/launch.json`,
      '',
    ].join('\n');
  }

  it.each(process.platform === 'win32' ? ['notes', 'notes [draft]'] : ['notes', 'notes [draft]*?'])(
    'removes only the lines an older build wrote for %s and restores the original exclusions',
    (folder) => {
      const brain = join(dir, folder);
      seedArtifacts(brain);
      seedArtifacts(join(dir, 'sibling'));
      const original = '# user rules\n*.tmp\n';
      writeExclude(dir, `${original}${localOnlyLinesAnOlderBuildWrote(folder)}`);
      expect(isIgnored(dir, `${folder}/.cursor/mcp.json`)).toBe(true);

      expect(removeOkPathsFromGitExclude(brain, getOkArtifactPaths(brain)).kind).toBe('updated');

      expect(readExclude(dir)).toBe(original);
      expect(isIgnored(dir, `${folder}/.cursor/mcp.json`)).toBe(false);
    },
  );

  it('removes only this brain’s installed skill lines', () => {
    const brain = join(dir, 'notes');
    seedArtifacts(brain);
    writeMarker(brain, { 'trip-log': ['claude'] });
    const inherited = '.openknowledge/\n/sibling/.claude/skills/trip-log/\n*.tmp\n';
    writeExclude(
      dir,
      `${inherited}/notes/.claude/skills/trip-log/\n/notes/.claude/skills/ghost/\n`,
    );

    removeOkPathsFromGitExclude(brain, getOkArtifactPaths(brain));
    expect(readExclude(dir)).toBe(
      `${inherited}/notes/.claude/skills/ghost/\n!/notes/**/.openknowledge/\n`,
    );
  });

  it.each(process.platform === 'win32' ? ['notes', 'notes [draft]'] : ['notes', 'notes [draft]*?'])(
    'shares inherited exclusions only within %s, and a second removal changes nothing',
    (folder) => {
      const brain = join(dir, folder);
      const sibling = join(dir, 'sibling');
      seedArtifacts(brain);
      seedArtifacts(sibling);
      seedArtifacts(dir);
      const original = '.openknowledge/\n.mcp.json\n.cursor/mcp.json\n*.tmp\n';
      writeExclude(dir, original);
      const artifacts = getOkArtifactPaths(brain);
      expect(isIgnored(dir, `${folder}/.openknowledge/config.yml`)).toBe(true);
      expect(isIgnored(dir, `${folder}/.cursor/mcp.json`)).toBe(false);

      expect(removeOkPathsFromGitExclude(brain, artifacts).kind).toBe('updated');
      for (const artifact of [
        '.openknowledge/config.yml',
        '.mcp.json',
        'docs/.openknowledge/frontmatter.yml',
      ]) {
        expect(isIgnored(dir, `${folder}/${artifact}`), artifact).toBe(false);
        expect(isIgnored(dir, `sibling/${artifact}`), artifact).toBe(true);
        expect(isIgnored(dir, artifact), artifact).toBe(true);
      }
      expect(isIgnored(dir, '.cursor/mcp.json')).toBe(true);
      expect(isIgnored(dir, 'sibling/.cursor/mcp.json')).toBe(false);
      expect(readExclude(dir)).toContain(original);

      const shared = readExclude(dir);
      expect(removeOkPathsFromGitExclude(brain, artifacts)).toEqual({
        kind: 'updated',
        addedExceptions: [],
        removed: [],
      });
      expect(readExclude(dir)).toBe(shared);
    },
  );

  it('keeps anchored root exclusions outside a nested brain', () => {
    const brain = join(dir, 'notes');
    seedArtifacts(brain);
    seedArtifacts(dir);
    const original = '/.openknowledge/\n/.mcp.json\n.cursor/mcp.json\n';
    writeExclude(dir, original);

    removeOkPathsFromGitExclude(brain, getOkArtifactPaths(brain));
    expect(readExclude(dir)).toBe(original);
    expect(isIgnored(dir, '.openknowledge/config.yml')).toBe(true);
    expect(isIgnored(dir, 'notes/.openknowledge/config.yml')).toBe(false);
  });

  it('removes a nested brain’s lines from a linked worktree’s common exclude file', () => {
    writeFileSync(join(dir, 'README.md'), '# Project\n');
    execFileSync('git', ['add', 'README.md'], { cwd: dir });
    execFileSync('git', ['commit', '-m', 'init'], { cwd: dir, stdio: 'ignore' });
    const worktree = uniqueDir('nested-exclude-worktree');
    execFileSync('git', ['worktree', 'add', '-b', 'feature', worktree], {
      cwd: dir,
      stdio: 'ignore',
    });
    try {
      configureTestGitRepository(worktree);
      const brain = join(worktree, 'notes');
      seedArtifacts(brain);
      const original = readExclude(dir);
      writeExclude(dir, `${original}${localOnlyLinesAnOlderBuildWrote('notes')}`);
      expect(isIgnored(worktree, 'notes/.cursor/mcp.json')).toBe(true);

      removeOkPathsFromGitExclude(brain, getOkArtifactPaths(brain));

      expect(readExclude(dir)).toBe(original);
      expect(isIgnored(worktree, 'notes/.cursor/mcp.json')).toBe(false);
    } finally {
      rmSync(worktree, { recursive: true, force: true });
    }
  });
});

describe('removeOkPathsFromGitExclude', () => {
  let dir: string;
  beforeEach(() => {
    dir = uniqueDir('remove-exclude-test');
    initGitRepo(dir);
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it('removes matching lines and preserves every other line byte-identical', () => {
    const original = `# user header
*.tmp
.openknowledge/
.mcp.json
build/
.DS_Store
`;
    writeExclude(dir, original);
    removeOkPathsFromGitExclude(dir, ['.openknowledge/', '.mcp.json']);
    const expected = `# user header
*.tmp
build/
.DS_Store
`;
    expect(readExclude(dir)).toBe(expected);
  });

  it('matches every variant on remove — `.openknowledge`, `.openknowledge/`, `/.openknowledge`, `/.openknowledge/`', () => {
    for (const variant of [
      '.openknowledge',
      '.openknowledge/',
      '/.openknowledge',
      '/.openknowledge/',
    ]) {
      writeExclude(dir, `*.tmp\n${variant}\nbuild/\n`);
      removeOkPathsFromGitExclude(dir, ['.openknowledge/']);
      expect(readExclude(dir)).toBe('*.tmp\nbuild/\n');
    }
  });

  it('is a no-op when no OpenKnowledge paths are present', () => {
    const original = '*.tmp\nbuild/\n';
    writeExclude(dir, original);
    removeOkPathsFromGitExclude(dir, ['.openknowledge/']);
    expect(readExclude(dir)).toBe(original);
  });

  it('returns no-exclude / no-git for non-git directories', () => {
    const nonGit = uniqueDir('non-git');
    mkdirSync(nonGit, { recursive: true });
    try {
      expect(removeOkPathsFromGitExclude(nonGit, ['.openknowledge/'])).toEqual({
        kind: 'no-exclude',
        reason: 'no-git',
      });
    } finally {
      rmSync(nonGit, { recursive: true, force: true });
    }
  });

  it('returns no-exclude / no-info-dir when the gitdir has no info/ subdir', () => {
    rmSync(join(dir, '.git', 'info'), { recursive: true, force: true });
    expect(removeOkPathsFromGitExclude(dir, ['.openknowledge/'])).toEqual({
      kind: 'no-exclude',
      reason: 'no-info-dir',
    });
  });

  it('edits the linked worktree common dir, not <projectRoot>/.git/info/exclude', () => {
    const linkedWorktree = uniqueDir('linked-worktree');
    writeFileSync(join(dir, 'README.md'), '# main\n', 'utf-8');
    execFileSync('git', ['add', 'README.md'], { cwd: dir });
    execFileSync('git', ['commit', '-m', 'init'], {
      cwd: dir,
      stdio: ['ignore', 'ignore', 'ignore'],
    });
    execFileSync('git', ['worktree', 'add', '-b', 'feature', linkedWorktree], {
      cwd: dir,
      stdio: ['ignore', 'ignore', 'ignore'],
    });
    configureTestGitRepository(linkedWorktree);
    try {
      expect(readFileSync(join(linkedWorktree, '.git'), 'utf-8').startsWith('gitdir:')).toBe(true);
      writeExclude(dir, '*.tmp\n.openknowledge/\n.mcp.json\n');

      const result = removeOkPathsFromGitExclude(linkedWorktree, ['.openknowledge/', '.mcp.json']);

      expect(result.kind).toBe('updated');
      expect(readExclude(dir)).toBe('*.tmp\n');
      expect(existsSync(join(linkedWorktree, '.git', 'info', 'exclude'))).toBe(false);
    } finally {
      rmSync(linkedWorktree, { recursive: true, force: true });
    }
  });

  it('is tolerant of an absent exclude file', () => {
    rmSync(join(dir, '.git', 'info', 'exclude'), { force: true });
    const result = removeOkPathsFromGitExclude(dir, ['.openknowledge/']);
    expect(result.kind).toBe('updated');
  });

  it.skipIf(process.platform === 'win32')(
    'reports an unreadable linked-worktree common-dir pointer as inaccessible',
    () => {
      rmSync(join(dir, '.git'), { recursive: true });
      const gitDir = join(dir, '.git-state');
      mkdirSync(gitDir);
      writeFileSync(join(dir, '.git'), `gitdir: ${gitDir}\n`);
      symlinkSync('commondir', join(gitDir, 'commondir'));

      expect(removeOkPathsFromGitExclude(dir, ['.openknowledge/'])).toEqual({
        kind: 'no-exclude',
        reason: 'inaccessible',
      });
    },
  );

  it('removes the line an earlier version wrote for the hyphenated config dir along with the current one', () => {
    writeExclude(dir, '# header\n.open-knowledge/\n.openknowledge/\nbuild/\n');
    const result = removeOkPathsFromGitExclude(dir, [`${OPENKNOWLEDGE_DIR}/`]);
    expect(result.kind).toBe('updated');
    if (result.kind !== 'updated') throw new Error('unreachable');
    expect(result.removed.sort()).toEqual([
      `${RETIRED_HYPHENATED_CONFIG_DIR}/`,
      `${OPENKNOWLEDGE_DIR}/`,
    ]);
    expect(readExclude(dir)).toBe('# header\nbuild/\n');
  });

  it("adds no exception that would make a nested brain's hyphenated config dir stageable", () => {
    const brain = join(dir, 'notes');
    mkdirSync(join(brain, RETIRED_HYPHENATED_CONFIG_DIR), { recursive: true });
    writeExclude(dir, '.open-knowledge/\n');
    const result = removeOkPathsFromGitExclude(brain, [`${OPENKNOWLEDGE_DIR}/`]);
    if (result.kind !== 'updated') throw new Error('unreachable');
    expect(result.addedExceptions).toEqual([]);
    expect(readExclude(dir)).toBe('.open-knowledge/\n');
  });

  it('reports the actually-removed artifact paths in `removed` (not the full candidate list)', () => {
    writeExclude(dir, '# header\n.openknowledge/\n.mcp.json\nbuild/\n');
    const result = removeOkPathsFromGitExclude(dir, [
      '.openknowledge/',
      '.mcp.json',
      '.cursor/mcp.json',
    ]);
    expect(result.kind).toBe('updated');
    if (result.kind !== 'updated') throw new Error('unreachable');
    expect(result.removed.sort()).toEqual(['.mcp.json', '.openknowledge/']);
  });

  it('reports an empty `removed` when no candidate line was present', () => {
    writeExclude(dir, '*.tmp\nbuild/\n');
    const result = removeOkPathsFromGitExclude(dir, ['.openknowledge/']);
    expect(result.kind).toBe('updated');
    if (result.kind !== 'updated') throw new Error('unreachable');
    expect(result.removed).toEqual([]);
  });
});

describe('legacy skill-projection drain (lines older builds wrote)', () => {
  it('leaves hand-written spellings of a skill line alone', () => {
    writeMarker(dir, { 'trip-log': ['claude'] });
    writeExclude(
      dir,
      [
        '.openknowledge/',
        '.claude/skills/trip-log/',
        '.claude/skills/trip-log',
        '/.claude/skills/trip-log/',
        '',
      ].join('\n'),
    );

    const result = removeOkPathsFromGitExclude(dir, getOkArtifactPaths(dir));

    expect(result.kind).toBe('updated');
    const content = readExclude(dir);
    expect(content).not.toMatch(/^\.claude\/skills\/trip-log\/$/m);
    expect(content).toMatch(/^\.claude\/skills\/trip-log$/m);
    expect(content).toMatch(/^\/\.claude\/skills\/trip-log\/$/m);
  });

  it("reports the drained lines in `removed`, not just the caller's candidates", () => {
    writeMarker(dir, { 'trip-log': ['claude'] });
    writeExclude(dir, ['.openknowledge/', '.claude/skills/trip-log/', ''].join('\n'));
    const result = removeOkPathsFromGitExclude(dir, getOkArtifactPaths(dir));
    expect(result.kind).toBe('updated');
    if (result.kind !== 'updated') throw new Error('expected updated');
    expect(result.removed).toContain('.claude/skills/trip-log/');
    expect(result.removed).toContain('.openknowledge/');
  });

  let dir: string;
  beforeEach(() => {
    dir = uniqueDir('legacy-drain-test');
    initGitRepo(dir);
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it('strips skill-projection lines along with the artifact lines', () => {
    writeMarker(dir, { 'trip-log': ['claude'] });
    writeExclude(dir, ['.openknowledge/', '.claude/skills/trip-log/', '*.tmp', ''].join('\n'));
    removeOkPathsFromGitExclude(dir, getOkArtifactPaths(dir));
    const content = readExclude(dir);
    expect(content).not.toContain('.claude/skills/trip-log/');
    expect(content).not.toContain('.openknowledge/');
    expect(content).toContain('*.tmp');
  });

  it('is a no-op when the marker is gone (nothing left to name the old lines)', () => {
    writeExclude(dir, '.openknowledge/\n.claude/skills/trip-log/\n');
    removeOkPathsFromGitExclude(dir, getOkArtifactPaths(dir));
    const content = readExclude(dir);
    expect(content).not.toContain('.openknowledge/');
    expect(content).toContain('.claude/skills/trip-log/');
  });
});
