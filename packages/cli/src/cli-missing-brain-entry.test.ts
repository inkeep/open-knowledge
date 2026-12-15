import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { beforeAll, describe, expect, test } from 'vitest';
import { testHomeEnvironment } from '../../../test-support/test-home-environment.test-helper.ts';

const launcher = join(import.meta.dirname, 'bin.ts');
const tsx = pathToFileURL(createRequire(import.meta.url).resolve('tsx')).href;

function runLauncher(
  args: readonly string[],
  files: readonly string[] = [],
  channel: 'stable' | 'beta' | 'cloud' = 'stable',
) {
  const temp = realpathSync(tmpdir());
  const sandbox = mkdtempSync(join(temp, 'ok-cli-missing-brain-'));
  try {
    const cwd = join(sandbox, 'work');
    const home = join(sandbox, 'home');
    mkdirSync(cwd);
    mkdirSync(home);
    for (const name of files) {
      mkdirSync(dirname(join(cwd, name)), { recursive: true });
      writeFileSync(join(cwd, name), '# A test document\n');
    }

    const result = spawnSync(
      process.execPath,
      ['--import', tsx, '--conditions=development', launcher, ...args],
      {
        cwd,
        encoding: 'utf8',
        env: testHomeEnvironment({
          home,
          launchingHome: home,
          environment: {
            SystemRoot: process.env.SystemRoot,
            CODEX_HOME: home,
            TMPDIR: temp,
            TEMP: temp,
            TMP: temp,
            DO_NOT_TRACK: '1',
            GIT_CEILING_DIRECTORIES: sandbox,
            NODE_DISABLE_COMPILE_CACHE: '1',
            NO_COLOR: '1',
            OK_FORCE_BROWSER: '1',
            OK_SINGLE_FILE_NO_OPEN: '1',
            OPENKNOWLEDGE_CHANNEL: channel,
            OPENKNOWLEDGE_RECLAIM_DISABLE: '1',
          },
        }),
        stdio: ['ignore', 'pipe', 'pipe'],
        timeout: 25_000,
      },
    );
    expect(result.error, result.stderr).toBeUndefined();
    expect(result.signal, result.stderr).toBeNull();
    expect(result.status, result.stderr).toBeTypeOf('number');
    return { cwd, status: result.status, stdout: result.stdout, stderr: result.stderr };
  } finally {
    rmSync(sandbox, { recursive: true, force: true });
  }
}

describe('CLI with a missing brain entry', () => {
  beforeAll(() => {
    expect(existsSync(join(import.meta.dirname, 'project', 'openknowledge.mjs'))).toBe(false);
  });

  test.for([
    { name: 'brains in an empty directory', args: ['brains'], files: [] },
    { name: 'brains beside a same-named file', args: ['brains'], files: ['brains'] },
    { name: 'help brains', args: ['help', 'brains'], files: [] },
    { name: 'help --no-color brains', args: ['help', '--no-color', 'brains'], files: [] },
    {
      name: 'help --log-level debug brains',
      args: ['help', '--log-level', 'debug', 'brains'],
      files: [],
    },
    { name: 'brains --help', args: ['brains', '--help'], files: [] },
  ])('reports the missing entry and recovery for $name', ({ args, files }) => {
    const { status, stderr, stdout } = runLauncher(args, files);
    expect(stderr, `exit ${status}\n${stdout.split('\n')[0]}`).toMatch(
      /\bproject[\\/]openknowledge\.mjs\b/,
    );
    expect(stderr).toMatch(/\b(?:missing|not found|unavailable|could not find)\b/i);
    expect(stderr).toMatch(/\b(?:repair|reinstall)\b/i);
    expect(stderr).not.toMatch(/too many arguments|edits markdown files/i);
    expect(status, stderr).toBe(69);
  });

  test.for([
    { channel: 'beta', productName: 'OpenKnowledge Beta' },
    { channel: 'cloud', productName: 'OpenKnowledge Cloud' },
  ] as const)('names $productName and where the entry was expected', ({ channel, productName }) => {
    const { status, stderr, stdout } = runLauncher(['brains'], [], channel);
    expect(status, stderr).toBe(69);
    expect(stdout).toBe('');
    expect(stderr).toContain(join(import.meta.dirname, 'project', 'openknowledge.mjs'));
    expect(stderr).toContain(productName);
  });

  test.for([
    { name: '--help', args: ['--help'], files: [] },
    { name: '-h', args: ['-h'], files: [] },
    { name: 'help', args: ['help'], files: [] },
    { name: 'help --no-color', args: ['help', '--no-color'], files: [] },
    { name: 'help --log-level debug', args: ['help', '--log-level', 'debug'], files: [] },
    { name: 'help --log-level=debug', args: ['help', '--log-level=debug'], files: [] },
    {
      name: 'help --no-color beside a file named help',
      args: ['help', '--no-color'],
      files: ['help'],
    },
  ])('shows main help for $name', ({ args, files }) => {
    const { status, stdout, stderr } = runLauncher(args, files);
    expect(status, stderr).toBe(0);
    expect(stdout).toContain('Usage: openknowledge [options] [file | command]');
    expect(stdout).toMatch(/^ {2}openknowledge {2,}Launch the desktop app/m);
    expect(stdout).toContain('openknowledge notes.md');
  });

  test.for([
    { name: 'help --bogus', args: ['help', '--bogus'], option: '--bogus' },
    {
      name: 'help --log-level without its value',
      args: ['help', '--log-level'],
      option: '--log-level',
    },
  ])('reports a usage error for $name', ({ args, option }) => {
    const { status, stdout, stderr } = runLauncher(args);
    expect(status).not.toBe(0);
    expect(stderr).toMatch(/^error: /m);
    expect(stderr).toContain(option);
    expect(stdout).not.toContain('Usage: openknowledge');
  });

  test.for([
    { name: 'help --no-color junk', args: ['help', '--no-color', 'junk'] },
    { name: 'help --log-level debug junk', args: ['help', '--log-level', 'debug', 'junk'] },
  ])('reports a usage error for an unknown topic after a root option in $name', ({ args }) => {
    const { status, stdout, stderr } = runLauncher(args);
    expect(status, stdout.split('\n')[0]).not.toBe(0);
    expect(stderr).toMatch(/^error: /m);
    expect(stdout).not.toContain('Usage: openknowledge');
  });

  test('runs preview as a main command', () => {
    const { status, stdout, stderr } = runLauncher(
      ['preview'],
      ['notes.md', '.openknowledge/config.yml'],
    );
    expect(status, stderr).toBe(0);
    expect(stdout).toContain('Sample: notes.md');
  });

  test('shows the main topic for preview --help', () => {
    const { status, stdout, stderr } = runLauncher(['preview', '--help']);
    expect(status, stderr).toBe(0);
    expect(stdout).toContain('Usage: openknowledge preview');
    expect(stdout).toContain('Show what content the watcher will track');
  });

  test('validates an explicit file path named like a brain command', () => {
    const { cwd, status, stderr } = runLauncher(['./brains'], ['brains']);
    expect(status, stderr).toBe(1);
    expect(stderr).toContain(
      `OpenKnowledge edits markdown files (.md / .mdx): ${join(cwd, 'brains')}`,
    );
  });
});
