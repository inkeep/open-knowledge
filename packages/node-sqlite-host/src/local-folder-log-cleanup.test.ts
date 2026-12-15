import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { hostname, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { BRAIN_DIAGNOSTIC_FILES } from '@inkeep/openknowledge-core';
import { brainLogsKeyForCanonicalPath, okBrainLogsDir } from '@inkeep/openknowledge-core/server';
import {
  acquireServerLock,
  getMachineId,
  lockFilePath,
  releaseServerLock,
} from '@inkeep/openknowledge-server';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { type FolderHostSandbox, makeFolderHostSandbox } from './folder-host-rig.test-helper.ts';
import { brainDirectory } from './named-brain-metadata.ts';

const DAY_MS = 24 * 60 * 60 * 1000;

let machineHome: string;
let sandbox: FolderHostSandbox;

beforeEach(async () => {
  machineHome = mkdtempSync(join(tmpdir(), 'ok-log-cleanup-machine-home-'));
  vi.stubEnv('HOME', machineHome);
  vi.stubEnv('USERPROFILE', machineHome);
  sandbox = await makeFolderHostSandbox({}, 'ok-log-cleanup-');
});

afterEach(async () => {
  try {
    await sandbox.close();
  } finally {
    vi.unstubAllEnvs();
    rmSync(machineHome, { recursive: true, force: true });
  }
});

function otherBrainLogs(name: string, ageMs: number): string {
  const brainsRoot = dirname(okBrainLogsDir(sandbox.folder, sandbox.home));
  return writeBrainLogs(
    join(brainsRoot, brainLogsKeyForCanonicalPath(join(sandbox.root, name))),
    ageMs,
  );
}

function writeBrainLogs(path: string, ageMs: number): string {
  mkdirSync(path, { recursive: true });
  const at = new Date(Date.now() - ageMs);
  for (const file of [BRAIN_DIAGNOSTIC_FILES.logsCurrent, BRAIN_DIAGNOSTIC_FILES.lossCurrent]) {
    writeFileSync(join(path, file), '{}\n');
    utimesSync(join(path, file), at, at);
  }
  utimesSync(path, at, at);
  return path;
}

test('starting a folder brain with local diagnostics off leaves inactive brains’ logs in place', async () => {
  const stale = otherBrainLogs('inactive-project', 30 * DAY_MS);

  await sandbox.start({ diagnosticsRecord: false });

  expect(existsSync(stale)).toBe(true);
});

test('starting a folder brain removes inactive brains’ diagnostic logs and keeps recent ones', async () => {
  const stale = otherBrainLogs('inactive-project', 30 * DAY_MS);
  const recent = otherBrainLogs('recent-project', DAY_MS);
  expect(existsSync(stale)).toBe(true);

  await sandbox.start();

  expect(existsSync(recent)).toBe(true);
  expect(existsSync(stale)).toBe(false);
  expect(existsSync(okBrainLogsDir(sandbox.folder, sandbox.home))).toBe(true);
});

test('starting a folder brain keeps a running named brain’s diagnostic logs and removes a stopped one’s', async () => {
  const running = brainDirectory('running-notes', {});
  const stopped = brainDirectory('stopped-notes', {});
  mkdirSync(running, { recursive: true });
  mkdirSync(stopped, { recursive: true });
  acquireServerLock(running, { port: 0, worktreeRoot: running, kind: 'interactive' });
  try {
    const runningLogs = writeBrainLogs(okBrainLogsDir(running, sandbox.home), 30 * DAY_MS);
    const stoppedLogs = writeBrainLogs(okBrainLogsDir(stopped, sandbox.home), 30 * DAY_MS);

    await sandbox.start();

    expect(existsSync(runningLogs)).toBe(true);
    expect(existsSync(stoppedLogs)).toBe(false);
  } finally {
    releaseServerLock(running);
  }
});

test('starting a folder brain keeps a named brain’s diagnostic logs while its server lock belongs to another machine', async () => {
  const shared = brainDirectory('shared-notes', {});
  mkdirSync(shared, { recursive: true });
  writeFileSync(
    lockFilePath(shared, 'server'),
    JSON.stringify({
      pid: process.pid,
      hostname: 'another-machine',
      machineId: randomUUID(),
      port: 4000,
      startedAt: new Date().toISOString(),
      worktreeRoot: shared,
    }),
  );
  const sharedLogs = writeBrainLogs(okBrainLogsDir(shared, sandbox.home), 30 * DAY_MS);

  await sandbox.start();

  expect(existsSync(sharedLogs)).toBe(true);
});

test('starting a folder brain removes a named brain’s diagnostic logs when its server lock was left by an exited server', async () => {
  const crashed = brainDirectory('crashed-notes', {});
  mkdirSync(crashed, { recursive: true });
  const exited = spawnSync(process.execPath, ['-e', '']);
  writeFileSync(
    lockFilePath(crashed, 'server'),
    JSON.stringify({
      pid: exited.pid,
      hostname: hostname(),
      machineId: getMachineId(),
      port: 4000,
      startedAt: new Date().toISOString(),
      worktreeRoot: crashed,
    }),
  );
  const crashedLogs = writeBrainLogs(okBrainLogsDir(crashed, sandbox.home), 30 * DAY_MS);

  await sandbox.start();

  expect(existsSync(crashedLogs)).toBe(false);
});
