import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, test } from 'vitest';
import { DESKTOP_PRODUCTS } from '../../constants/product.ts';
import {
  type BackgroundHostPaths,
  backgroundHostPaths,
  ensurePrivateRunDir,
  readRegisteredProcesses,
  registerHostProcess,
  scanRegisteredProcesses,
} from '../index.ts';

let home: string;
let paths: BackgroundHostPaths;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'ok-registry-'));
  chmodSync(home, 0o700);
  paths = backgroundHostPaths(DESKTOP_PRODUCTS.cloud, home);
  ensurePrivateRunDir(paths);
});

afterEach(() => {
  rmSync(home, { recursive: true, force: true });
});

test('a brain server record is written under both the brain and the earlier keys', () => {
  registerHostProcess(paths, {
    pid: 4242,
    kind: 'project-server',
    project: 'notes',
    projectRoot: '/work/notes',
    hostPid: 1,
    osStartedAt: null,
    startedAt: '2026-12-05T00:00:00.000Z',
  });
  const written = JSON.parse(readFileSync(join(paths.runDir, 'process-4242.json'), 'utf8'));
  expect(written).toMatchObject({
    kind: 'project-server',
    project: 'notes',
    brain: 'notes',
    projectRoot: '/work/notes',
    brainRoot: '/work/notes',
  });
  expect(readRegisteredProcesses(paths)).toEqual([
    expect.objectContaining({ pid: 4242, project: 'notes', projectRoot: '/work/notes' }),
  ]);
});

test('a record a later version writes under brain names alone reads as the same brain server', () => {
  const path = join(paths.runDir, 'process-4343.json');
  writeFileSync(
    path,
    JSON.stringify({
      pid: 4343,
      kind: 'brain-server',
      brain: 'notes',
      brainRoot: '/work/notes',
      hostPid: 1,
      osStartedAt: null,
      startedAt: '2026-12-05T00:00:00.000Z',
    }),
    { mode: 0o600 },
  );
  expect(readRegisteredProcesses(paths)).toEqual([
    expect.objectContaining({
      pid: 4343,
      kind: 'project-server',
      project: 'notes',
      projectRoot: '/work/notes',
    }),
  ]);
});

test('a scan keeps every readable record and reports every record it could not read', () => {
  const register = (pid: number) =>
    registerHostProcess(paths, {
      pid,
      kind: 'project-server',
      project: `brain-${pid}`,
      projectRoot: `/work/brain-${pid}`,
      hostPid: 1,
      osStartedAt: null,
      startedAt: '2026-12-05T00:00:00.000Z',
    });
  register(2001);
  register(9001);
  const malformed = [join(paths.runDir, 'process-3.json'), join(paths.runDir, 'process-4.json')];
  for (const path of malformed) writeFileSync(path, '{', { mode: 0o600 });
  const { entries, issues } = scanRegisteredProcesses(paths);
  expect(entries.map((entry) => entry.pid)).toEqual([2001, 9001]);
  expect(issues).toHaveLength(2);
  expect(issues).toEqual(
    expect.arrayContaining(malformed.map((path) => expect.stringContaining(path))),
  );
});
