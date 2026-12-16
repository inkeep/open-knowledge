import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative, sep } from 'node:path';
import { BRAIN_DIAGNOSTIC_FILES } from '@inkeep/openknowledge-core';
import { brainStateFoldersDir } from '@inkeep/openknowledge-core/brain-discovery';
import { okBrainLogsDir } from '@inkeep/openknowledge-core/server';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { machineIdFilePath } from '../../server/src/machine-id.ts';
import { type FolderHostSandbox, makeFolderHostSandbox } from './folder-host-rig.test-helper.ts';

const machine = vi.hoisted(() => ({ home: '' }));
vi.mock('node:os', async (original) => ({
  ...(await original<typeof import('node:os')>()),
  homedir: () => machine.home,
}));

let sandbox: FolderHostSandbox;

function machineHomeEntries(): string[] {
  const folders = relative(machine.home, brainStateFoldersDir(machine.home));
  return readdirSync(machine.home, { encoding: 'utf8', recursive: true })
    .filter((entry) => entry !== folders && !entry.startsWith(folders + sep))
    .sort();
}

function machineIdentityOnly(): string[] {
  const identity = relative(machine.home, machineIdFilePath(machine.home));
  return [dirname(identity), identity].sort();
}

beforeEach(async () => {
  machine.home = mkdtempSync(join(tmpdir(), 'ok-diagnostics-machine-home-'));
  mkdirSync(dirname(machineIdFilePath(machine.home)), { recursive: true });
  writeFileSync(machineIdFilePath(machine.home), 'machine-id-of-this-host\n');
  sandbox = await makeFolderHostSandbox({}, 'ok-diagnostics-home-');
});

afterEach(async () => {
  try {
    await sandbox.close();
  } finally {
    rmSync(machine.home, { recursive: true, force: true });
  }
});

test('a folder host started with a sandboxed home writes its diagnostic logs there and keeps diagnostics out of machine-wide logs', async () => {
  const host = await sandbox.start();
  await host.close();

  expect(readdirSync(okBrainLogsDir(sandbox.folder, sandbox.home))).toContain(
    BRAIN_DIAGNOSTIC_FILES.spansCurrent,
  );
  expect(machineHomeEntries()).toEqual(machineIdentityOnly());
});

test('a folder host started with a sandboxed home records a crash in the sandboxed home', async () => {
  await sandbox.start();

  (process as unknown as NodeJS.EventEmitter).emit(
    'uncaughtExceptionMonitor',
    new Error('crash under a sandboxed home'),
    'uncaughtException',
  );

  const logs = readFileSync(
    join(okBrainLogsDir(sandbox.folder, sandbox.home), BRAIN_DIAGNOSTIC_FILES.logsCurrent),
    'utf-8',
  );
  expect(logs).toContain('crash under a sandboxed home');
  expect(machineHomeEntries()).toEqual(machineIdentityOnly());
});
