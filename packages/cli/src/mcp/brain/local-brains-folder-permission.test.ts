import { spawn } from 'node:child_process';
import { mkdir, mkdtemp, rm, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DESKTOP_PRODUCTS } from '@inkeep/openknowledge-core';
import { backgroundHostPaths } from '@inkeep/openknowledge-core/server';
import { expect, onTestFinished, test } from 'vitest';
import { createHolderStop } from '../../background-host/children/brain-server-operation.ts';
import {
  folderPermissionNotice,
  protectedFolderOf,
} from '../../background-host/children/protected-folder.ts';
import { createBrainSupervisor } from '../../background-host/children/supervisor.ts';
import { createLocalBrains } from './local-brains.ts';

const NEVER_READY = 'setTimeout(() => undefined, 60_000);';
const EXITS_WITHOUT_A_REASON = 'process.exit(1);';
const SHORT_WAIT = { startupDeadlineMs: 300, readyTimeoutMs: 600 };
const LONG_WAIT = { startupDeadlineMs: 15_000, readyTimeoutMs: 15_000 };

async function macBrain(
  inHome: readonly string[],
  server: { readonly script: string; readonly wait: typeof SHORT_WAIT },
  stateFolder: 'in-home' | 'linked-elsewhere' = 'in-home',
) {
  const root = await mkdtemp(join(tmpdir(), 'folder-permission-'));
  onTestFinished(() => rm(root, { recursive: true, force: true }));
  const home = join(root, 'person');
  await mkdir(home, { recursive: true });
  if (stateFolder === 'linked-elsewhere') {
    const { userHomeDirName } = DESKTOP_PRODUCTS.cloud;
    const elsewhere = join(root, 'elsewhere', userHomeDirName);
    await mkdir(elsewhere, { recursive: true });
    await symlink(elsewhere, join(home, userHomeDirName), 'junction');
  }
  const stateHome = backgroundHostPaths(DESKTOP_PRODUCTS.cloud, home).home;
  const brainRoot = join(home, ...inHome, 'notes');
  const lockDir = join(home, 'state', 'notes');
  await mkdir(brainRoot, { recursive: true });
  await mkdir(lockDir, { recursive: true });
  const brainId = 'd1345678-1234-4234-8234-123456789012';
  let serverStarts = 0;
  const supervisor = createBrainSupervisor({
    cliEntry: process.execPath,
    channel: 'cloud',
    runtimeVersion: 'test',
    protocolVersion: 1,
    ...server.wait,
    home: stateHome,
    protectedFolderSystem: { platform: 'darwin', userHome: home },
    authorityRegistryPath: join(root, 'server-authority.sqlite'),
    stopHolder: createHolderStop(() => undefined),
    spawn: (file, _args, options) => {
      serverStarts++;
      return spawn(file, ['-e', server.script], options);
    },
  });
  onTestFinished(() => supervisor.close());
  const local = createLocalBrains({
    keepalive: false,
    log: () => undefined,
    discover: () => [
      {
        kind: 'imported',
        scope: 'this-device',
        alias: 'notes',
        projectId: brainId,
        directory: lockDir,
        databasePath: join(lockDir, `${brainId}.sqlite`),
        contentRoot: brainRoot,
        projectRoot: brainRoot,
        lockDir,
      },
    ],
    startFolder: (brain) => supervisor.startFolder(brain),
  });
  onTestFinished(() => local.close());
  const [target] = await local.list();
  if (target === undefined) throw new Error('the brain is not listed');
  return {
    projectRoot: brainRoot,
    home,
    serverStarts: () => serverStarts,
    async openInApp() {
      const opened = await supervisor.startBrain({
        target: {
          kind: 'folder',
          brainRoot,
          lockDir,
          alias: 'notes',
          brainId,
        },
      });
      if (opened.kind !== 'failed') throw new Error(`the brain opened: ${JSON.stringify(opened)}`);
      return opened.failure;
    },
    async callFromAgent() {
      const before = serverStarts;
      const result = await local.call(target, {
        tool: 'exec',
        readOnly: true,
        arguments: { command: 'pwd' },
        client: undefined,
        signal: new AbortController().signal,
      });
      const [content] = result.content;
      const { error } = JSON.parse(content?.type === 'text' ? content.text : '{}');
      return { starts: serverStarts - before, error };
    },
  };
}

const documentsNotice = folderPermissionNotice({ kind: 'home-folder', name: 'Documents' });

test('on a Mac, a brain kept in the Documents folder whose server does not become ready in time: the app and every call are told that macOS may be asking for or blocking that folder, and each call starts it once', async () => {
  const brain = await macBrain(['Documents'], { script: NEVER_READY, wait: SHORT_WAIT });

  const failure = await brain.openInApp();
  expect(failure).toMatchObject({ kind: 'start-timeout', exited: false });
  expect(failure.message).toContain(documentsNotice);

  for (const call of ['first call', 'later call']) {
    const { starts, error } = await brain.callFromAgent();
    expect({ starts, code: error.code, retryable: error.retryable }, call).toEqual({
      starts: 1,
      code: 'brain-unavailable',
      retryable: true,
    });
    expect(error.message, call).toContain(documentsNotice);
  }
}, 60_000);

test('on a Mac, a brain kept in the Documents folder whose server ends before it is ready with no recognised cause: the app and the first call are told that macOS may be asking for or blocking that folder, and once repeated exits pause the brain the paused answer tells them too', async () => {
  const brain = await macBrain(['Documents'], { script: EXITS_WITHOUT_A_REASON, wait: LONG_WAIT });

  const failure = await brain.openInApp();
  expect(failure).toMatchObject({ kind: 'start-timeout', exited: true });
  expect(failure.message).toContain(documentsNotice);

  const first = await brain.callFromAgent();
  expect({
    starts: first.starts,
    code: first.error.code,
    retryable: first.error.retryable,
  }).toEqual({ starts: 2, code: 'brain-unavailable', retryable: true });
  expect(first.error.message).toContain(documentsNotice);

  const later = await brain.callFromAgent();
  expect(later.starts).toBe(0);
  expect(later.error.message).toContain(
    'stopped unexpectedly several times in a row, so OpenKnowledge paused it.',
  );
  expect(later.error.message).toContain(documentsNotice);

  const reopened = await brain.openInApp();
  expect(reopened.kind).toBe('crash-loop');
  expect(reopened.message).toContain(documentsNotice);
}, 60_000);

test('on a Mac whose OpenKnowledge folder is a link to a folder outside the home folder, a brain kept in the Documents folder whose server does not become ready in time is still told that macOS may be asking for or blocking that folder', async () => {
  const brain = await macBrain(
    ['Documents'],
    { script: NEVER_READY, wait: SHORT_WAIT },
    'linked-elsewhere',
  );

  const failure = await brain.openInApp();
  expect(failure.kind).toBe('start-timeout');
  expect(failure.message).toContain(documentsNotice);

  const { error } = await brain.callFromAgent();
  expect(error.message).toContain(documentsNotice);
}, 60_000);

test('on a Mac, a brain kept outside the folders macOS protects whose server does not become ready in time keeps the message it had, and a call starts it once', async () => {
  const brain = await macBrain(['Projects'], { script: NEVER_READY, wait: SHORT_WAIT });
  expect(
    protectedFolderOf(brain.projectRoot, { platform: 'darwin', userHome: brain.home }),
  ).toBeNull();

  const failure = await brain.openInApp();
  expect(failure.kind).toBe('start-timeout');
  expect(failure.message).toMatch(/^notes's server did not become ready within \d+ seconds\.$/);

  expect(await brain.callFromAgent()).toEqual({
    starts: 1,
    error: {
      code: 'brain-unavailable',
      message:
        '`this-device/notes` could not be started, so nothing ran: `notes` could not be started: it did not become ready in time',
      retryable: true,
    },
  });
}, 60_000);
