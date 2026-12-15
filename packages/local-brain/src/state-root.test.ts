import { mkdir, mkdtemp, readdir, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  LOCAL_HOST_SANDBOX_MARKER,
  OK_TEST_STATE_ROOT_ENV,
  openKnowledgeUserHomeDir,
} from '@inkeep/openknowledge-core/server';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { localBrainsRoot } from './discovery.ts';
import { openLocalBrain } from './open.ts';

let sandbox: string;
let folder: string;
let stateRoot: string;

beforeEach(async () => {
  sandbox = await realpath(await mkdtemp(join(tmpdir(), 'ok-local-state-root-')));
  await writeFile(join(sandbox, LOCAL_HOST_SANDBOX_MARKER), '');
  folder = join(sandbox, 'notes');
  stateRoot = join(sandbox, 'state');
  await mkdir(folder);
  await writeFile(join(folder, 'note.md'), '# Note\n');
});

afterEach(async () => {
  vi.unstubAllEnvs();
  await rm(sandbox, { recursive: true, force: true });
});

test('an open with no explicit state root keeps its state in the sandboxed test state root', async () => {
  vi.stubEnv(OK_TEST_STATE_ROOT_ENV, stateRoot);

  const brain = await openLocalBrain({ folder, projectDir: folder });
  brain.close();

  expect(brain.stateDirectory).toBe(join(stateRoot, 'brains', brain.projectId));
  expect(await readdir(join(stateRoot, 'imports'))).toHaveLength(1);
  expect(localBrainsRoot()).toBe(join(stateRoot, 'brains'));
});

test('discovery ignores a test state root outside every sandbox', async () => {
  const outside = await realpath(await mkdtemp(join(tmpdir(), 'ok-local-state-root-outside-')));
  vi.stubEnv(OK_TEST_STATE_ROOT_ENV, outside);
  try {
    expect(localBrainsRoot()).toBe(join(openKnowledgeUserHomeDir(), 'brains'));
  } finally {
    await rm(outside, { recursive: true, force: true });
  }
});
