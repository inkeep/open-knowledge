import { spawnSync } from 'node:child_process';

const WRAPPER_SPAWN_TIMEOUT_MS = 65_000;

import { copyFileSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, describe, expect, test } from 'vitest';
import { createTempDirFactory } from '../../../../test-support/temp-dir.test-helper.ts';

const __dirname = dirname(fileURLToPath(import.meta.url));
const BIN_DIR = resolve(__dirname, '..', '..', 'resources', 'cli', 'bin');

const WINDOWS = process.platform === 'win32';
const makeTempDir = createTempDirFactory(afterAll);

const EXPECTED_HUMAN_LINE =
  'OpenKnowledge has been removed. Reinstall from the OpenKnowledge installer.';
const EXPECTED_JSON = {
  error: 'ok-bundle-missing',
  hint: 'OpenKnowledge app appears to have been removed. Reinstall it, or remove OpenKnowledge entries from your MCP config.',
};

function stageOrphanedWrapper(sourceName: string, stagedName: string): string {
  const root = mkdtempSync(join(tmpdir(), 'ok-wrapper-win-'));
  const binDir = join(root, 'resources', 'cli', 'bin');
  mkdirSync(binDir, { recursive: true });
  const staged = join(binDir, stagedName);
  copyFileSync(join(BIN_DIR, sourceName), staged);
  return staged;
}

function stageInstalledWrapper(sourceName: string, stagedName: string, executable: string): string {
  const root = makeTempDir('ok-wrapper-win-installed-');
  const cli = join(root, 'resources', 'cli');
  for (const entry of ['dist/cli.mjs', 'project/openknowledge.mjs']) {
    const path = join(cli, entry);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(
      path,
      `console.log(JSON.stringify([${JSON.stringify(entry)}, ...process.argv.slice(2)]));`,
    );
  }
  const staged = join(cli, 'bin', stagedName);
  mkdirSync(dirname(staged));
  copyFileSync(join(BIN_DIR, sourceName), staged);
  copyFileSync(process.execPath, join(root, executable));
  return staged;
}

function envWithoutChannel(): NodeJS.ProcessEnv {
  const { OPENKNOWLEDGE_CHANNEL: _ignored, ...rest } = process.env;
  return rest;
}

function stderrLines(stderr: string): string[] {
  return stderr.split(/\r?\n/).filter((line) => line.trim().length > 0);
}

describe.skipIf(!WINDOWS)('Windows openknowledge wrapper bundle-missing contract', () => {
  test('openknowledge.cmd emits two-line stderr and exits 69 when the install is gone', () => {
    const wrapper = stageOrphanedWrapper('ok.cmd', 'openknowledge.cmd');
    const result = spawnSync(process.env.ComSpec ?? 'cmd.exe', ['/d', '/c', wrapper], {
      encoding: 'utf8',
      env: envWithoutChannel(),
      timeout: WRAPPER_SPAWN_TIMEOUT_MS,
    });

    expect(result.status).toBe(69);
    const lines = stderrLines(result.stderr);
    expect(lines).toHaveLength(2);
    expect(lines[0]).toBe(EXPECTED_HUMAN_LINE);
    expect(JSON.parse(lines[1] ?? '')).toEqual(EXPECTED_JSON);
  });

  test('openknowledge.ps1 emits two-line stderr and exits 69 when the install is gone', () => {
    const wrapper = stageOrphanedWrapper('ok.ps1', 'openknowledge.ps1');
    const result = spawnSync(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', wrapper],
      { encoding: 'utf8', env: envWithoutChannel(), timeout: WRAPPER_SPAWN_TIMEOUT_MS },
    );

    expect(result.status).toBe(69);
    const lines = stderrLines(result.stderr);
    expect(lines).toHaveLength(2);
    expect(lines[0]).toBe(EXPECTED_HUMAN_LINE);
    expect(JSON.parse(lines[1] ?? '')).toEqual(EXPECTED_JSON);
  });
});

describe.skipIf(!WINDOWS)('Windows openknowledge wrapper entry', () => {
  test('openknowledge-cloud.cmd runs the main CLI', () => {
    const wrapper = stageInstalledWrapper(
      'ok.cmd',
      'openknowledge-cloud.cmd',
      'OpenKnowledge Cloud.exe',
    );
    const result = spawnSync(process.env.ComSpec ?? 'cmd.exe', ['/d', '/c', wrapper, 'start'], {
      encoding: 'utf8',
      env: envWithoutChannel(),
      timeout: WRAPPER_SPAWN_TIMEOUT_MS,
    });

    expect(result.status, result.stderr).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual(['dist/cli.mjs', 'start']);
  });

  test('openknowledge.cmd runs the main CLI', () => {
    const wrapper = stageInstalledWrapper('ok.cmd', 'openknowledge.cmd', 'OpenKnowledge.exe');
    const result = spawnSync(process.env.ComSpec ?? 'cmd.exe', ['/d', '/c', wrapper, 'start'], {
      encoding: 'utf8',
      env: envWithoutChannel(),
      timeout: WRAPPER_SPAWN_TIMEOUT_MS,
    });

    expect(result.status, result.stderr).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual(['dist/cli.mjs', 'start']);
  });

  test('openknowledge-cloud.ps1 runs the main CLI', () => {
    const wrapper = stageInstalledWrapper(
      'ok.ps1',
      'openknowledge-cloud.ps1',
      'OpenKnowledge Cloud.exe',
    );
    const result = spawnSync(
      'powershell.exe',
      [
        '-NoProfile',
        '-NonInteractive',
        '-ExecutionPolicy',
        'Bypass',
        '-File',
        wrapper,
        'start',
        '--help',
      ],
      { encoding: 'utf8', env: envWithoutChannel(), timeout: WRAPPER_SPAWN_TIMEOUT_MS },
    );

    expect(result.status, result.stderr).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual(['dist/cli.mjs', 'start', '--help']);
  });

  test('openknowledge-cloud.cmd runs the main CLI without arguments', () => {
    const wrapper = stageInstalledWrapper(
      'ok.cmd',
      'openknowledge-cloud.cmd',
      'OpenKnowledge Cloud.exe',
    );
    const result = spawnSync(process.env.ComSpec ?? 'cmd.exe', ['/d', '/c', wrapper], {
      encoding: 'utf8',
      env: envWithoutChannel(),
      timeout: WRAPPER_SPAWN_TIMEOUT_MS,
    });

    expect(result.status, result.stderr).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual(['dist/cli.mjs']);
  });

  test('openknowledge-cloud.ps1 runs the main CLI without arguments', () => {
    const wrapper = stageInstalledWrapper(
      'ok.ps1',
      'openknowledge-cloud.ps1',
      'OpenKnowledge Cloud.exe',
    );
    const result = spawnSync(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', wrapper],
      { encoding: 'utf8', env: envWithoutChannel(), timeout: WRAPPER_SPAWN_TIMEOUT_MS },
    );

    expect(result.status, result.stderr).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual(['dist/cli.mjs']);
  });
});

describe.skipIf(!WINDOWS)('Windows OpenKnowledge-OSS wrapper bundle-missing contract', () => {
  const incomplete = 'The OpenKnowledge-OSS installation is incomplete. Rebuild it from source.';

  test('oss.cmd emits two-line stderr and exits 69 when the install is gone', () => {
    const wrapper = stageOrphanedWrapper('oss.cmd', 'openknowledge-oss.cmd');
    const result = spawnSync(process.env.ComSpec ?? 'cmd.exe', ['/d', '/c', wrapper], {
      encoding: 'utf8',
      env: envWithoutChannel(),
      timeout: WRAPPER_SPAWN_TIMEOUT_MS,
    });

    expect(result.status).toBe(69);
    const lines = stderrLines(result.stderr);
    expect(lines).toHaveLength(2);
    expect(lines[0]).toBe(incomplete);
    expect(JSON.parse(lines[1] ?? '')).toEqual({ error: 'ok-bundle-missing', hint: incomplete });
  });

  test('oss.ps1 emits two-line stderr and exits 69 when the install is gone', () => {
    const wrapper = stageOrphanedWrapper('oss.ps1', 'openknowledge-oss.ps1');
    const result = spawnSync(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', wrapper],
      { encoding: 'utf8', env: envWithoutChannel(), timeout: WRAPPER_SPAWN_TIMEOUT_MS },
    );

    expect(result.status).toBe(69);
    const lines = stderrLines(result.stderr);
    expect(lines).toHaveLength(2);
    expect(lines[0]).toBe(incomplete);
    expect(JSON.parse(lines[1] ?? '')).toEqual({ error: 'ok-bundle-missing', hint: incomplete });
  });
});
