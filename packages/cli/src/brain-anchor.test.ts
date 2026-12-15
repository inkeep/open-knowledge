import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';
import { afterAll, afterEach, describe, expect, test } from 'vitest';
import { outsideTempDir } from '../../../test-support/temp-dir.test-helper.ts';
import { getInvocationCwd, recordInvocationCwd, resolveBrainAnchor } from './brain-anchor.ts';

const CLI_PACKAGE_ROOT = dirname(import.meta.dirname);

const cleanups: string[] = [];
afterAll(() => {
  for (const dir of cleanups) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function makeFixture(): string {
  const dir = mkdtempSync(join(tmpdir(), 'ok-anchor-'));
  cleanups.push(dir);
  return dir;
}

let sharedHome: string | null = null;

function isolatedHome(): string {
  sharedHome ??= makeFixture();
  return sharedHome;
}

function makeBrainRoot(dir: string, configYaml = ''): void {
  mkdirSync(join(dir, '.openknowledge'), { recursive: true });
  writeFileSync(join(dir, '.openknowledge', 'config.yml'), configYaml);
}

const UNUSABLE_BRAIN_SETTINGS = 'validation:\n  links: 42\n';

describe('resolveBrainAnchor — command gating', () => {
  const stubHit = () => ({ rootPath: '/proj', distance: 2 });

  test.each(['start', 'mcp', 'preview', 'deinit'])('anchors lifecycle command %s', (name) => {
    expect(resolveBrainAnchor(name, '/proj/sub/dir', stubHit)).toBe('/proj');
  });

  test('anchors the bare-`openknowledge` dispatch (undefined command name)', () => {
    expect(resolveBrainAnchor(undefined, '/proj/sub/dir', stubHit)).toBe('/proj');
  });

  test.each(['init', 'seed', 'clone', 'open', 'ps', 'stop', 'status', 'clean', 'diagnose'])(
    'keeps literal-cwd semantics for %s without probing the filesystem',
    (name) => {
      let called = false;
      const probe = () => {
        called = true;
        return stubHit();
      };
      expect(resolveBrainAnchor(name, '/proj/sub/dir', probe)).toBeNull();
      expect(called).toBe(false);
    },
  );

  test('returns null when cwd is itself the brain root (distance 0)', () => {
    expect(
      resolveBrainAnchor('start', '/proj', () => ({ rootPath: '/proj', distance: 0 })),
    ).toBeNull();
  });

  test('returns null when no enclosing brain exists', () => {
    expect(resolveBrainAnchor('start', '/nowhere', () => null)).toBeNull();
  });
});

describe('invocation cwd', () => {
  afterEach(() => recordInvocationCwd(null));

  test('defaults to process.cwd() before any anchoring', () => {
    expect(getInvocationCwd()).toBe(process.cwd());
  });

  test('returns the recorded pre-anchor directory after recordInvocationCwd', () => {
    recordInvocationCwd('/proj/sub');
    expect(getInvocationCwd()).toBe('/proj/sub');
  });
});

describe('resolveBrainAnchor — real filesystem walk', () => {
  test('resolves the nearest enclosing brain root from a subdirectory', () => {
    const root = makeFixture();
    makeBrainRoot(root);
    const sub = join(root, 'a', 'b');
    mkdirSync(sub, { recursive: true });

    expect(resolveBrainAnchor('start', sub)).toBe(root);
  });

  test('closest-ancestor-wins: a nested brain stops the walk', () => {
    const outer = makeFixture();
    makeBrainRoot(outer);
    const inner = join(outer, 'a');
    makeBrainRoot(inner);
    const sub = join(inner, 'b');
    mkdirSync(sub, { recursive: true });

    expect(resolveBrainAnchor('start', sub)).toBe(inner);
  });

  test('a bare .openknowledge/ directory without config.yml is not a brain root', () => {
    const root = makeFixture();
    makeBrainRoot(root);
    const sub = join(root, 'a');
    mkdirSync(join(sub, '.openknowledge'), { recursive: true });
    const deeper = join(sub, 'b');
    mkdirSync(deeper, { recursive: true });

    expect(resolveBrainAnchor('start', deeper)).toBe(root);
  });

  test('returns null when no ancestor is a brain root', () => {
    const dir = makeFixture();
    const sub = join(dir, 'a', 'b');
    mkdirSync(sub, { recursive: true });

    expect(resolveBrainAnchor('start', sub)).toBeNull();
  });
});

function spawnCli(
  args: string[],
  env: NodeJS.ProcessEnv = {},
): { exitCode: number | null; stdout: string; stderr: string } {
  const result = Bun.spawnSync({
    cmd: [
      'node',
      '--import',
      'tsx',
      '--conditions=development',
      '-e',
      `
      process.argv = [process.execPath, process.cwd() + '/src/cli.ts', ...${JSON.stringify(args)}];
      await import('./src/cli.ts');
      `,
    ],
    cwd: CLI_PACKAGE_ROOT,
    env: {
      ...process.env,
      HOME: isolatedHome(),
      USERPROFILE: isolatedHome(),
      ...env,
      NO_COLOR: '1',
    },
    stdin: 'ignore',
    timeout: 25_000,
  });
  return {
    exitCode: result.exitCode,
    stdout: result.stdout.toString(),
    stderr: result.stderr.toString(),
  };
}

describe('CLI preAction brain anchoring (cold spawn)', () => {
  test('single-file start reaches its own brain-dir admission without consuming ancestor config', () => {
    const root = realpathSync.native(makeFixture());
    const parent = join(root, 'unrelated-brain');
    const cwd = join(parent, 'temp');
    const home = join(root, 'home');
    const notes = join(root, 'notes');
    const ordinary = join(root, 'ordinary');
    for (const directory of [cwd, home, notes, ordinary]) mkdirSync(directory, { recursive: true });
    makeBrainRoot(parent, UNUSABLE_BRAIN_SETTINGS);
    const settingsPath = join(parent, '.openknowledge', 'config.yml');
    const file = join(notes, 'note.md');
    const bytes = '# Keep these bytes\n';
    writeFileSync(file, bytes);
    writeFileSync(join(ordinary, 'KEEP.txt'), 'owned separately');
    const { exitCode, stderr } = spawnCli(
      [
        '--cwd',
        cwd,
        'start',
        '--single-file',
        file,
        '--brain-dir',
        ordinary,
        '--only',
        'server',
        '--port',
        '0',
      ],
      { HOME: home, USERPROFILE: home, OPENKNOWLEDGE_CHANNEL: 'stable' },
    );
    expect(exitCode).toBe(1);
    expect(stderr, stderr).toContain('The single-file session directory must be a throwaway');
    expect(stderr).not.toContain('Using OpenKnowledge brain at');
    expect(stderr).not.toContain("can't be used");
    expect(readFileSync(settingsPath, 'utf8')).toBe(UNUSABLE_BRAIN_SETTINGS);
    expect(readFileSync(file, 'utf8')).toBe(bytes);
    expect(readFileSync(join(ordinary, 'KEEP.txt'), 'utf8')).toBe('owned separately');
    expect(existsSync(join(ordinary, '.openknowledge'))).toBe(false);
  }, 30_000);

  test('start without --single-file below a brain anchors to it and reports its settings problems', () => {
    const root = realpathSync.native(makeFixture());
    const cwd = join(root, 'nested');
    mkdirSync(cwd);
    makeBrainRoot(root, UNUSABLE_BRAIN_SETTINGS);
    const { exitCode, stderr } = spawnCli(
      ['--cwd', cwd, 'start', '--brain-dir', join(cwd, 'session'), '--only', 'server'],
      { OPENKNOWLEDGE_CHANNEL: 'stable' },
    );
    expect(exitCode).toBe(2);
    expect(stderr).toContain('Using OpenKnowledge brain at');
    expect(stderr).toContain("validation.links can't be used");
    expect(stderr).toContain("option '--brain-dir' requires '--single-file'");
  }, 30_000);

  test.each([
    [['--owns-brain-dir'], "option '--owns-brain-dir' requires '--brain-dir'", 2],
    [
      ['--project-dir', 'session'],
      'This version no longer accepts --project-dir, the earlier name of --brain-dir. Pass --brain-dir.',
      1,
    ],
    [
      ['--single-file', 'note.md', '--owns-project-dir'],
      'This version no longer accepts --owns-project-dir, the earlier name of --owns-brain-dir. Pass --owns-brain-dir.',
      1,
    ],
  ])(
    'start %j refuses before starting: %s',
    (args, refusal, code) => {
      const cwd = realpathSync.native(makeFixture());
      const { exitCode, stderr } = spawnCli(['--cwd', cwd, 'start', ...args, '--only', 'server'], {
        OPENKNOWLEDGE_CHANNEL: 'stable',
      });
      expect(exitCode).toBe(code);
      expect(stderr).toContain(refusal);
    },
    30_000,
  );

  test.each([['--brain-dir', '--owns-brain-dir']])(
    'single-file start with %s and %s boots its own session below an ancestor brain without anchoring to it',
    (dirFlag, ownsFlag) => {
      const root = realpathSync.native(makeFixture());
      const parent = join(root, 'ancestor-brain');
      const cwd = join(parent, 'temp');
      const home = join(root, 'home');
      const notes = join(root, 'notes');
      const brainDir = join(cwd, 'ok-ephemeral-session');
      for (const directory of [cwd, home, notes, brainDir])
        mkdirSync(directory, { recursive: true });
      makeBrainRoot(parent);
      const file = join(notes, 'note.md');
      const bytes = '# Owned single-file bytes\n';
      writeFileSync(file, bytes);
      const result = Bun.spawnSync({
        cmd: [
          process.execPath,
          '--import',
          'tsx',
          '--conditions=development',
          '-e',
          `
        import { readFileSync } from 'node:fs';
        const projectDir = ${JSON.stringify(brainDir)};
        Object.assign(process.env, ${JSON.stringify({ TMPDIR: cwd, TMP: cwd, TEMP: cwd })});
        process.argv = [process.execPath, process.cwd() + '/src/cli.ts', '--cwd', ${JSON.stringify(cwd)},
          'start', '--single-file', ${JSON.stringify(file)}, ${JSON.stringify(dirFlag)}, projectDir,
          ${JSON.stringify(ownsFlag)}, '--only', 'server', '--port', '0', '--no-open-browser'];
        let started = false;
        try {
          await import('./src/cli.ts');
          started = true;
          const lock = JSON.parse(readFileSync(projectDir + '/.openknowledge/local/server.lock', 'utf8'));
          const response = await fetch('http://127.0.0.1:' + lock.port + '/api/config');
          const config = await response.json();
          process.stdout.write('single-file-witness:' + JSON.stringify({
            status: response.status, singleFile: config.singleFile, worktreeRoot: lock.worktreeRoot,
          }) + '\\n');
        } catch (error) {
          process.stderr.write(String(error) + '\\n');
          process.exitCode = 1;
        } finally {
          if (started) process.emit('SIGTERM', 'SIGTERM');
          else process.exit(process.exitCode ?? 0);
        }
      `,
        ],
        cwd: CLI_PACKAGE_ROOT,
        env: {
          ...process.env,
          HOME: home,
          USERPROFILE: home,
          NO_COLOR: '1',
          OPENKNOWLEDGE_CHANNEL: 'stable',
        },
        stdin: 'ignore',
        timeout: 25_000,
      });
      const stderr = result.stderr.toString();
      const stdout = result.stdout.toString();
      const diagnostics = `exitedDueToTimeout=${result.exitedDueToTimeout} signal=${result.signalCode}\nstdout:\n${stdout}\nstderr:\n${stderr}`;
      expect(result.exitedDueToTimeout, diagnostics).toBe(false);
      expect(result.exitCode, diagnostics).toBe(0);
      const line = stdout.split('\n').find((line) => line.startsWith('single-file-witness:'));
      expect(line).toBeDefined();
      expect(JSON.parse(line?.slice('single-file-witness:'.length) ?? 'null')).toEqual({
        status: 200,
        singleFile: true,
        worktreeRoot: brainDir,
      });
      expect(stderr).not.toContain('Using OpenKnowledge brain at');
      expect(readFileSync(file, 'utf8')).toBe(bytes);
      expect(existsSync(brainDir)).toBe(false);
      expect(existsSync(join(notes, '.openknowledge'))).toBe(false);
    },
    30_000,
  );

  test.each([
    'relative',
    'absolute',
    'missing',
    'dot',
    'empty',
    'global-cwd-relative',
    'omitted',
  ] as const)(
    '`openknowledge deinit` preserves invocation-relative targeting (%s)',
    (targetKind) => {
      const fixture = realpathSync(makeFixture());
      const home = join(fixture, 'home');
      const outer = join(fixture, 'outer');
      const sub = join(outer, 'sub');
      const intended = join(sub, 'target');
      const sibling = join(outer, 'target');
      const missingSibling = join(outer, 'missing');
      mkdirSync(home);
      for (const dir of [outer, intended, sibling, missingSibling]) {
        makeBrainRoot(dir);
        writeFileSync(join(dir, 'canary.txt'), dir);
      }
      const targets = {
        relative: ['./target'],
        absolute: [intended],
        missing: ['./missing'],
        dot: ['.'],
        empty: [''],
        'global-cwd-relative': ['./target'],
        omitted: [],
      };
      const cwd = targetKind === 'global-cwd-relative' ? relative(CLI_PACKAGE_ROOT, sub) : sub;
      const { exitCode, stdout, stderr } = spawnCli(
        ['--cwd', cwd, 'deinit', ...targets[targetKind], '--yes', '--json'],
        { HOME: home, USERPROFILE: home },
      );

      expect(exitCode).toBe(0);
      if (targetKind === 'omitted') {
        expect(stderr).toContain(`[openknowledge] Using OpenKnowledge brain at ${outer}`);
      } else {
        const expectedTarget =
          targetKind === 'relative' ||
          targetKind === 'absolute' ||
          targetKind === 'global-cwd-relative'
            ? intended
            : targetKind === 'missing'
              ? join(sub, 'missing')
              : sub;
        expect(outsideTempDir(stderr)).not.toContain('Using OpenKnowledge brain at');
        expect(stderr).toContain(`[openknowledge] Deinit target: ${expectedTarget}`);
      }
      expect(existsSync(join(outer, '.openknowledge'))).toBe(targetKind !== 'omitted');
      expect(existsSync(join(intended, '.openknowledge'))).toBe(
        targetKind !== 'relative' &&
          targetKind !== 'absolute' &&
          targetKind !== 'global-cwd-relative',
      );
      expect(existsSync(join(sibling, '.openknowledge'))).toBe(true);
      expect(existsSync(join(missingSibling, '.openknowledge'))).toBe(true);
      for (const dir of [outer, intended, sibling, missingSibling]) {
        expect(readFileSync(join(dir, 'canary.txt'), 'utf8')).toBe(dir);
      }
      if (targetKind === 'missing' || targetKind === 'dot' || targetKind === 'empty') {
        expect(stdout).toContain('Nothing to remove.');
      }
    },
    30_000,
  );

  test('`openknowledge preview` from a subdirectory previews the brain root', () => {
    const root = makeFixture();
    makeBrainRoot(root);
    writeFileSync(join(root, 'hello.md'), '# hello\n');
    const sub = join(root, 'unrelated', 'deep');
    mkdirSync(sub, { recursive: true });

    const { exitCode, stdout, stderr } = spawnCli(['--cwd', sub, 'preview']);

    expect(exitCode).toBe(0);
    expect(stderr).toContain(`[openknowledge] Using OpenKnowledge brain at ${realpathSync(root)}`);
    expect(stdout).toContain('hello.md');
  }, 30_000);

  test('no disclosure line when cwd is already the brain root', () => {
    const root = makeFixture();
    makeBrainRoot(root);

    const { exitCode, stderr } = spawnCli(['--cwd', root, 'preview']);

    expect(exitCode).toBe(0);
    expect(stderr).not.toContain('Using OpenKnowledge brain at');
  }, 30_000);

  test('`openknowledge mcp` from a subdirectory keeps stdout clean for JSON-RPC', () => {
    const root = makeFixture();
    makeBrainRoot(root);
    const sub = join(root, 'notes');
    mkdirSync(sub, { recursive: true });

    const { exitCode, stdout, stderr } = spawnCli(['--cwd', sub, 'mcp']);

    expect(exitCode).toBe(0);
    expect(stderr).toContain(`[openknowledge] Using OpenKnowledge brain at ${realpathSync(root)}`);
    expect(stdout).toBe('');
  }, 30_000);
});
