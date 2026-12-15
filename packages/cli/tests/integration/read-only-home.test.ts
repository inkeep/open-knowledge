import { spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { openKnowledgeUserHomeDir } from '@inkeep/openknowledge-core/constants/openknowledge-user-home';
import { expect, onTestFinished, test } from 'vitest';
import { folderModeDeniesWrites } from '../../../../test-support/capabilities.test-helper.ts';

const cliPath = resolve(import.meta.dirname, '../../dist/cli.mjs');

const permissionsDenyWrites = folderModeDeniesWrites();

function readOnlyHome(): { home: string; cwd: string } {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'ok-read-only-home-')));
  const home = join(root, 'home');
  const productHome = openKnowledgeUserHomeDir(home);
  const cwd = join(root, 'cwd');
  mkdirSync(cwd);
  mkdirSync(join(productHome, 'logs'), { recursive: true });
  const readOnly = [join(productHome, 'logs'), productHome, home];
  onTestFinished(() => {
    for (const dir of readOnly) chmodSync(dir, 0o700);
    rmSync(root, { recursive: true, force: true });
  });
  for (const dir of readOnly) chmodSync(dir, 0o500);
  return { home, cwd };
}

test.skipIf(!permissionsDenyWrites)(
  'a command runs and prints only its result when the home folder cannot be written',
  () => {
    const { home, cwd } = readOnlyHome();

    const result = spawnSync(
      process.execPath,
      [cliPath, 'diagnose', 'health', '--check', 'git', '--json'],
      {
        cwd,
        encoding: 'utf8',
        timeout: 30_000,
        env: {
          ...process.env,
          HOME: home,
          USERPROFILE: home,
          NO_COLOR: '1',
          OPENKNOWLEDGE_LOG_LEVEL: 'info',
        },
      },
    );

    expect(result.error).toBeUndefined();
    expect(result.status, result.stderr).toBe(0);
    expect(JSON.parse(result.stdout)).toMatchObject({ name: 'git', status: 'pass' });
    expect(result.stderr).not.toContain('cli command started');
  },
  45_000,
);
