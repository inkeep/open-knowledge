import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { afterEach, expect, test } from 'vitest';
import { openKnowledgeUserHomeDir } from '../constants/openknowledge-user-home.ts';
import { okBrainLogsDir, okEarlierProjectLogsDir } from './brain-logs-dir.ts';

const directories: string[] = [];

function fixture(): { project: string; home: string; root: string } {
  const root = mkdtempSync(join(tmpdir(), 'ok-project-logs-'));
  directories.push(root);
  const brain = join(root, 'project');
  mkdirSync(brain);
  return { project: brain, home: join(root, 'home'), root };
}

afterEach(() => {
  for (const directory of directories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

test('uses an opaque project namespace below the product user logs without creating directories', () => {
  const { project: brain, home } = fixture();
  const path = okBrainLogsDir(brain, home);

  expect(dirname(path)).toBe(join(openKnowledgeUserHomeDir(home), 'logs', 'brains'));
  expect(basename(path)).toMatch(/^[a-f0-9]{64}$/);
  expect(okBrainLogsDir(join(brain, 'child', '..'), home)).toBe(path);
  expect(existsSync(home)).toBe(false);
});

test('isolates two projects with the same basename', () => {
  const first = fixture();
  const second = fixture();

  expect(okBrainLogsDir(first.project, first.home)).not.toBe(
    okBrainLogsDir(second.project, first.home),
  );
});

test('an existing symlink spelling uses the same project namespace', () => {
  const { project: brain, home, root } = fixture();
  const alias = join(root, 'alias');
  symlinkSync(brain, alias, process.platform === 'win32' ? 'junction' : 'dir');

  expect(okBrainLogsDir(alias, home)).toBe(okBrainLogsDir(brain, home));
});

test('a missing project still has a read-only namespaced location', () => {
  const { project: brain, home, root } = fixture();
  const missing = join(root, 'missing');
  const path = okBrainLogsDir(missing, home);

  expect(dirname(path)).toBe(join(openKnowledgeUserHomeDir(home), 'logs', 'brains'));
  expect(basename(path)).toMatch(/^[a-f0-9]{64}$/);
  expect(path).not.toBe(okBrainLogsDir(brain, home));
  expect(existsSync(missing)).toBe(false);
  expect(existsSync(home)).toBe(false);
});

test('an earlier release kept the same project namespace under logs/projects', () => {
  const { project: brain, home } = fixture();

  expect(okEarlierProjectLogsDir(brain, home)).toBe(
    join(openKnowledgeUserHomeDir(home), 'logs', 'projects', basename(okBrainLogsDir(brain, home))),
  );
});
