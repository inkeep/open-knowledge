import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, test } from 'vitest';

const CLI_PACKAGE_ROOT = join(import.meta.dirname, '..', '..');
const SCRATCH = realpathSync(mkdtempSync(join(tmpdir(), 'ok-brain-settings-problems-')));
const HOME = join(SCRATCH, 'home');
mkdirSync(HOME);

afterAll(() => {
  rmSync(SCRATCH, { recursive: true, force: true });
});

function brainWithSettingsFile(text: string): { folder: string; file: string } {
  const folder = mkdtempSync(join(SCRATCH, 'brain-'));
  mkdirSync(join(folder, '.openknowledge'));
  const file = join(folder, '.openknowledge', 'config.yml');
  writeFileSync(file, text);
  return { folder, file };
}

function runCli(folder: string, args: readonly string[], { home = HOME }: { home?: string } = {}) {
  const result = Bun.spawnSync({
    cmd: [
      'node',
      '--import',
      'tsx',
      '--conditions=development',
      '-e',
      `
      process.argv = [process.execPath, process.cwd() + '/src/cli.ts', '--cwd', ${JSON.stringify(folder)}, ...${JSON.stringify(args)}];
      await import('./src/cli.ts');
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
  return {
    exitCode: result.exitCode,
    stdout: result.stdout.toString(),
    stderr: result.stderr.toString(),
  };
}

function linesWith(text: string, needle: string): string[] {
  return text.split('\n').filter((line) => line.includes(needle));
}

describe('a brain settings file at the start of a command', () => {
  test('a stored value that cannot be used lets the command run, warns once on the error stream, and leaves standard output as it is without it', () => {
    const { folder, file } = brainWithSettingsFile(
      'validation:\n  links: 42\ncontent:\n  attachmentFolderPath: /media\n',
    );

    const unusable = runCli(folder, ['preview']);
    writeFileSync(file, 'validation:\n  links: error\ncontent:\n  attachmentFolderPath: /media\n');
    const usable = runCli(folder, ['preview']);

    expect(unusable.exitCode).toBe(0);
    expect(linesWith(unusable.stderr, "can't be used")).toEqual([
      `[openknowledge] ${file}: the value of validation.links can't be used, so its default is used.`,
    ]);
    expect(unusable.stdout).toBe(usable.stdout);
    expect(usable.stdout).toContain('Found 0 markdown files');
    expect(usable.exitCode).toBe(0);
    expect(linesWith(usable.stderr, "can't be used")).toEqual([]);
  }, 60_000);

  test('a setting written as one key lets the command run, warns once on the error stream with its nested form, and leaves standard output as it is', () => {
    const { folder, file } = brainWithSettingsFile(
      'validation.links: off\ncontent:\n  attachmentFolderPath: ./media\n',
    );

    const misplaced = runCli(folder, ['preview']);
    writeFileSync(file, 'content:\n  attachmentFolderPath: ./media\n');
    const nested = runCli(folder, ['preview']);

    expect(misplaced.exitCode).toBe(0);
    expect(linesWith(misplaced.stderr, 'written as one key')).toEqual([
      `[openknowledge] ${file}: validation.links is written as one key, so it is not read and its default is used. Write it nested instead: validation: { links: <value> }`,
    ]);
    expect(misplaced.stdout).toBe(nested.stdout);
    expect(nested.exitCode).toBe(0);
    expect(linesWith(nested.stderr, 'written as one key')).toEqual([]);
  }, 60_000);

  test('a settings file that cannot be parsed lets the command run and warns once with the file and the place', () => {
    const { folder, file } = brainWithSettingsFile('validation:\n  links: [off\n');

    const run = runCli(folder, ['preview']);

    expect(run.exitCode).toBe(0);
    const warnings = linesWith(run.stderr, 'uses its default');
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain(file);
    expect(warnings[0]).toMatch(
      /at line \d+, column \d+, so every brain setting uses its default\.$/,
    );
    expect(run.stdout).toContain('Found 0 markdown files');
  }, 60_000);
});

describe('the commands that check a settings file', () => {
  test('the health check warns about a stored value that cannot be used and names the setting', () => {
    const { folder } = brainWithSettingsFile('validation:\n  links: 42\n');

    const run = runCli(folder, ['diagnose', 'health', '--check', 'config-yaml', '--json']);

    expect(run.exitCode).toBe(0);
    const [result] = run.stdout
      .split('\n')
      .filter((line) => line.startsWith('{'))
      .map((line) => JSON.parse(line) as { name: string; status: string; summary: string });
    expect(result).toMatchObject({ name: 'config-yaml', status: 'warn' });
    expect(result?.summary).toContain("the value of validation.links can't be used");
  }, 60_000);

  test('the health check warns about a setting written as one key and shows its nested form', () => {
    const { folder } = brainWithSettingsFile('validation.links: off\n');

    const run = runCli(folder, ['diagnose', 'health', '--check', 'config-yaml', '--json']);

    expect(run.exitCode).toBe(0);
    const [result] = run.stdout
      .split('\n')
      .filter((line) => line.startsWith('{'))
      .map((line) => JSON.parse(line) as { name: string; status: string; summary: string });
    expect(result).toMatchObject({ name: 'config-yaml', status: 'warn' });
    expect(result?.summary).toContain(
      'validation.links is written as one key, so it is not read and its default is used. Write it nested instead: validation: { links: <value> }',
    );
  }, 60_000);
});
