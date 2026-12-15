import { execFileSync } from 'node:child_process';
import { rm } from 'node:fs/promises';
import { join } from 'node:path';
import { waitWithinTestBudget } from '@inkeep/openknowledge-server/testing';
import { afterEach, expect, test } from 'vitest';
import { configureTestGitRepository } from '../../../test-support/configure-git-fixture.test-helper.ts';
import {
  call,
  type FolderHostSandbox,
  makeFolderHostSandbox,
} from './folder-host-rig.test-helper.ts';
import type { LocalFolderHost } from './local-folder.ts';

const WAIT = { timeoutMs: 30_000 };

const sandboxes: FolderHostSandbox[] = [];

afterEach(async () => {
  for (const sandbox of sandboxes.splice(0)) await sandbox.close();
});

function git(folder: string, ...args: string[]): string {
  return execFileSync('git', args, {
    cwd: folder,
    encoding: 'utf8',
    stdio: 'pipe',
    env: {
      ...Object.fromEntries(
        Object.entries(process.env).filter(([name]) => !name.startsWith('GIT_')),
      ),
      GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_AUTHOR_NAME: 'Test',
      GIT_AUTHOR_EMAIL: 't@example.com',
      GIT_COMMITTER_NAME: 'Test',
      GIT_COMMITTER_EMAIL: 't@example.com',
    },
  });
}

async function searchPaths(host: LocalFolderHost, query: string): Promise<string[]> {
  const found = await call(host, 'QUERY', 'search', { query });
  if (found.status === 503 && found.body?.code === 'DERIVED_INDEX_BUILDING')
    return ['(search index building)'];
  expect(found.status, JSON.stringify(found.body)).toBe(200);
  return found.body.items.map((result: { path: string }) => result.path);
}

async function backlinkSources(host: LocalFolderHost, path: string): Promise<string[]> {
  const listed = await call(host, 'GET', `links/backlinks?path=${encodeURIComponent(path)}`);
  if (listed.status === 404) return ['(no document at this path)'];
  expect(listed.status, JSON.stringify(listed.body)).toBe(200);
  return listed.body.items.map((entry: { path: string }) => entry.path);
}

async function deadTargets(host: LocalFolderHost): Promise<string[]> {
  const listed = await call(host, 'QUERY', 'links/dead', {});
  expect(listed.status, JSON.stringify(listed.body)).toBe(200);
  return listed.body.items.map((link: { target: string }) => link.target);
}

async function equalsWithin<T>(label: string, read: () => Promise<T>, expected: T) {
  let last: T | undefined;
  await waitWithinTestBudget(
    label,
    async () => {
      last = await read();
      return JSON.stringify(last) === JSON.stringify(expected);
    },
    WAIT,
  ).catch((error: unknown) => {
    throw new Error(`${label}: last read ${JSON.stringify(last)}`, { cause: error });
  });
}

test('a linked page removed outside the app and restored from the trash is searchable and linked again', async () => {
  const sandbox = await makeFolderHostSandbox({
    'hub.md': '# Hub\n\nSee [[target]].\n',
    'target.md': '# Target\n\nThe zanzibarite lives here.\n',
  });
  sandboxes.push(sandbox);
  git(sandbox.folder, 'init', '-q', '-b', 'main');
  configureTestGitRepository(sandbox.folder);
  git(sandbox.folder, 'add', '-A');
  git(sandbox.folder, 'commit', '-q', '-m', 'base');
  const host = await sandbox.start();
  await host.opening;
  await equalsWithin('the target found by search', () => searchPaths(host, 'zanzibarite'), [
    'target.md',
  ]);
  await equalsWithin('the hub linking the target', () => backlinkSources(host, 'target.md'), [
    'hub.md',
  ]);

  await rm(join(sandbox.folder, 'target.md'));
  await host.localBrain.files.reconcile();
  await equalsWithin(
    'the removed page reaching the trash',
    async () =>
      ((await call(host, 'GET', 'trash')).body.items as { path: string }[]).map(
        (entry) => entry.path,
      ),
    ['target.md'],
  );
  await equalsWithin('the removed page leaving search', () => searchPaths(host, 'zanzibarite'), []);
  await equalsWithin('the hub link going dead', () => deadTargets(host), ['target']);

  const [entry] = (await call(host, 'GET', 'trash')).body.items as { id: string }[];
  const restored = await call(
    host,
    'POST',
    `trash/${encodeURIComponent(entry?.id ?? '')}/restore`,
    {},
  );
  expect(restored.status, JSON.stringify(restored.body)).toBe(200);
  await host.localBrain.files.reconcile();

  await equalsWithin('the restored page found by search', () => searchPaths(host, 'zanzibarite'), [
    'target.md',
  ]);
  await equalsWithin(
    'the hub linking the restored page',
    () => backlinkSources(host, 'target.md'),
    ['hub.md'],
  );
  expect(await deadTargets(host)).toEqual([]);
}, 90_000);
