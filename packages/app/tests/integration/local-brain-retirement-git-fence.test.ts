import { execFileSync } from 'node:child_process';
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { GIT_INDEX_LOCK } from '@inkeep/openknowledge-core/git-repository';
import { afterEach, expect, test } from 'vitest';
import { runTeardownPhases } from '../stress/_helpers/teardown-fs.ts';
import {
  createInspectableServer,
  createTestClient,
  type InspectableServer,
} from './test-harness.ts';

const cleanups: Array<() => Promise<void> | void> = [];
const registerCleanup = (cleanup: () => Promise<void> | void) => {
  cleanups.push(cleanup);
};

afterEach(async () => {
  await runTeardownPhases(...cleanups.splice(0).reverse());
});

function git(cwd: string, ...args: readonly string[]) {
  execFileSync('git', ['-c', 'user.name=tester', '-c', 'user.email=tester@example.com', ...args], {
    cwd,
    stdio: 'pipe',
  });
}

async function startGitServer(contents: string): Promise<InspectableServer> {
  const contentDir = realpathSync(mkdtempSync(join(tmpdir(), 'ok-retirement-git-')));
  registerCleanup(() => rmSync(contentDir, { recursive: true, force: true }));
  writeFileSync(join(contentDir, 'page.md'), contents);
  writeFileSync(join(contentDir, 'other.md'), 'other\n');
  git(contentDir, 'init', '-q', '--initial-branch=main');
  git(contentDir, 'add', 'page.md', 'other.md');
  git(contentDir, 'commit', '-q', '-m', 'seed');
  const server = await createInspectableServer({ contentDir });
  registerCleanup(() => server.shutdown());
  return server;
}

function vetoUnloads(server: InspectableServer, documentName: string) {
  let active = true;
  let refusals = 0;
  server.hocuspocus.configuration.extensions.push({
    async beforeUnloadDocument({ document }) {
      if (document.name !== documentName || !active) return;
      refusals += 1;
      throw new Error(`${documentName} refuses to unload`);
    },
  });
  return {
    refusals: () => refusals,
    stop: () => {
      active = false;
    },
  };
}

test('a real busy git fence leaves a pending retirement untouched and a real steady fence completes it after its accepted context', async () => {
  const server = await startGitServer('A\n');
  const registry = server.localBrain?.storage.docRegistry;
  const files = server.localBrain?.files;
  if (registry === undefined || files === undefined)
    throw new Error('the store-backed host exposes no local project');
  const originalId = registry.idForPath('page.md');
  if (originalId === undefined) throw new Error('page has no document id');

  const tab = await createTestClient(server.port, 'page.md', {
    createOnStoreBacked: false,
    resetOnCleanup: false,
  });
  registerCleanup(() => tab.cleanup());
  const resident = server.hocuspocus.documents.get('page.md');
  if (resident === undefined) throw new Error('the open tab left no resident');

  const veto = vetoUnloads(server, 'page.md');
  rmSync(join(server.contentDir, 'page.md'));
  const first = await files.reconcile();
  expect(first.fenced).toBeUndefined();
  expect(veto.refusals()).toBeGreaterThanOrEqual(1);
  expect(first.pendingRetirements?.retired).toEqual([]);
  expect(first.pendingRetirements?.blocked).toEqual([
    expect.objectContaining({ name: 'page.md', docId: originalId, attempts: 1 }),
  ]);
  const refusalsAfterFirst = veto.refusals();

  writeFileSync(join(server.contentDir, '.git', 'index.lock'), '');
  const busy = await files.reconcile();
  expect(busy.fenced).toEqual({ reasons: [GIT_INDEX_LOCK] });
  expect(veto.refusals()).toBe(refusalsAfterFirst);
  expect(busy.pendingRetirements).toEqual({
    retired: [],
    blocked: [expect.objectContaining({ name: 'page.md', docId: originalId, attempts: 1 })],
  });
  expect(server.hocuspocus.documents.get('page.md')).toBe(resident);
  expect(resident.isDestroyed).toBe(false);

  rmSync(join(server.contentDir, '.git', 'index.lock'));
  veto.stop();
  const steady = await files.reconcileSettled();
  expect(steady.fenced).toBeUndefined();
  expect(steady.pendingRetirements).toEqual({ retired: ['page.md'], blocked: [] });
  expect(server.hocuspocus.documents.get('page.md')).not.toBe(resident);
  expect(resident.isDestroyed).toBe(true);
});
