import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { HocuspocusProvider } from '@hocuspocus/provider';
import { LOCAL_HOST_SANDBOX_MARKER } from '@inkeep/openknowledge-core/server';
import { DEFAULT_DIAGNOSTICS_RECORD } from '@inkeep/openknowledge-core/settings';
import { afterEach, expect, test, vi } from 'vitest';
import * as Y from 'yjs';
import { configureTestGitRepository } from '../../../test-support/configure-git-fixture.test-helper.ts';
import { type LocalFolderHost, startLocalFolderHost } from './local-folder.ts';

const POLL = { timeout: 20_000, interval: 50 };

const roots: string[] = [];
const hosts: LocalFolderHost[] = [];
const providers: HocuspocusProvider[] = [];

afterEach(async () => {
  for (const provider of providers.splice(0)) provider.destroy();
  for (const host of hosts.splice(0)) await host.close().catch(() => undefined);
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});

function git(cwd: string, ...args: string[]): string {
  return execFileSync(
    'git',
    ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', ...args],
    {
      cwd,
      encoding: 'utf8',
      stdio: 'pipe',
      env: {
        ...Object.fromEntries(
          Object.entries(process.env).filter(([name]) => !name.startsWith('GIT_')),
        ),
        GIT_CONFIG_GLOBAL: '/dev/null',
        GIT_CONFIG_NOSYSTEM: '1',
      },
    },
  ).trim();
}

async function bootFolderWithSettings(
  settings = 'validation:\n  links: warning\n',
): Promise<{ host: LocalFolderHost; folder: string }> {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'ok-branch-settings-')));
  roots.push(root);
  await writeFile(join(root, LOCAL_HOST_SANDBOX_MARKER), '');
  const folder = join(root, 'notes');
  await mkdir(join(folder, '.openknowledge'), { recursive: true });
  await writeFile(join(folder, '.openknowledge', 'config.yml'), settings);
  await writeFile(join(folder, '.gitignore'), '.openknowledge/local/\n');
  await writeFile(join(folder, 'plan.md'), '# Plan\n');
  git(folder, 'init', '-q', '-b', 'main');
  configureTestGitRepository(folder, (args) => git(folder, ...args));
  git(folder, 'add', '.');
  git(folder, 'commit', '-q', '-m', 'main');
  git(folder, 'checkout', '-q', '-b', 'other');
  git(folder, 'rm', '-q', '.openknowledge/config.yml');
  git(folder, 'commit', '-q', '-m', 'other');
  git(folder, 'checkout', '-q', 'main');
  const host = await startLocalFolderHost({
    diagnosticsRecord: DEFAULT_DIAGNOSTICS_RECORD,
    contentDir: folder,
    stateRoot: join(root, 'state'),
    authorityRegistryPath: join(root, 'authority', 'registry.sqlite'),
    skillsHome: join(root, 'home'),
  });
  hosts.push(host);
  await host.opening;
  return { host, folder };
}

test('an index-only git add keeps settings editable while the write waits for Git to settle', async ({
  signal,
}) => {
  const { host, folder } = await bootFolderWithSettings();
  const url = `${host.url}/v1/brains/local/settings`;
  const headers = { 'openknowledge-connection-type': 'cli' };
  git(folder, 'rm', '--cached', 'plan.md');
  expect(await host.localBrain.folderBranch.settled()).toBeUndefined();
  vi.useFakeTimers({ toFake: ['Date'] });
  let read: Response;
  try {
    git(folder, 'add', 'plan.md');
    read = await fetch(url, { headers, signal });
    expect(host.localBrain.gitFence.observe()).toMatchObject({
      kind: 'busy',
      reasons: ['git-settling'],
    });
  } finally {
    vi.useRealTimers();
  }
  const changed = await fetch(url, {
    method: 'PATCH',
    headers: { ...headers, 'content-type': 'application/json' },
    body: JSON.stringify({ set: { 'validation.links': 'off' } }),
    signal,
  });
  const capabilities = { change: { allowed: true, reasons: [] } };
  expect(changed.status).toBe(200);
  expect((await changed.json()).settings['validation.links']).toMatchObject({
    value: 'off',
    capabilities,
  });
  expect(read.status).toBe(200);
  expect((await read.json()).settings['validation.links']).toMatchObject({
    value: 'on',
    capabilities,
  });
});

test('an unreadable file keeps the origin and Git refusals ahead of the file error', async () => {
  const broken = 'validation:\n  links: on\n  links: off\n';
  const { host, folder } = await bootFolderWithSettings(broken);
  await host.localBrain.files.reconcile();
  const url = `${host.url}/v1/brains/local/settings`;
  const headers = { 'openknowledge-connection-type': 'cli' };
  const denied = { ...headers, origin: 'https://example.com' };
  for (const held of [false, true]) {
    if (held) {
      git(folder, 'checkout', '-q', '-b', 'side');
      await expect
        .poll(async () => (await host.localBrain.files.reconcile()).fenced?.reasons[0], POLL)
        .toBe('mismatch@.:refs/heads/main:refs/heads/side');
    }
    for (const admitted of [true, false]) {
      const requestHeaders = admitted ? headers : denied;
      const read = await fetch(url, { headers: requestHeaders });
      expect(read.status).toBe(admitted ? 200 : 403);
      const answer = await read.json();
      const reasons = [...(held ? ['git_operation_in_progress'] : []), 'settings_unreadable'];
      if (admitted) {
        const row = { source: 'unreadable', capabilities: { change: { allowed: false, reasons } } };
        expect(answer).toMatchObject({
          settings: { 'validation.links': row, 'content.attachmentFolderPath': row },
          unreadable: { line: 3, column: 3 },
        });
      } else {
        expect(answer.code).toBe('INVALID_ORIGIN');
        expect(answer).not.toHaveProperty('data.reasons');
      }
      const write = await fetch(url, {
        method: 'PATCH',
        headers: { ...requestHeaders, 'content-type': 'application/json' },
        body: JSON.stringify({ reset: ['validation.links'] }),
      });
      expect(write.status).toBe(admitted ? 409 : 403);
      const refusal = await write.json();
      if (admitted) {
        expect(refusal.code.toLowerCase()).toBe(
          answer.settings['validation.links'].capabilities.change.reasons[0],
        );
      } else expect(refusal.code).toBe('INVALID_ORIGIN');
      if (admitted && !held) expect(refusal.data.reasons).toEqual(reasons);
      else expect(refusal).not.toHaveProperty('data.reasons');
    }
  }
  expect(await readFile(join(folder, '.openknowledge', 'config.yml'), 'utf8')).toBe(broken);
});

test('a setting changed through the app just before a checkout is not reverted by Sync other instead', async () => {
  const { host, folder } = await bootFolderWithSettings();
  await host.localBrain.files.reconcile();

  const changed = await fetch(`${host.url}/v1/brains/local/settings`, {
    method: 'PATCH',
    headers: { 'content-type': 'application/json', 'openknowledge-connection-type': 'cli' },
    body: JSON.stringify({ set: { 'validation.links': 'off' } }),
  });
  expect(changed.status).toBe(200);
  git(folder, 'commit', '-q', '-am', 'links off');
  git(folder, 'checkout', '-q', 'other');
  await expect
    .poll(async () => (await host.localBrain.files.reconcile()).fenced?.reasons[0])
    .toBe('mismatch@.:refs/heads/main:refs/heads/other');

  const switched = await fetch(`${host.url}/v1/local/folder-sync/switch`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'openknowledge-connection-type': 'cli' },
    body: JSON.stringify({ branch: 'other' }),
  });
  expect(await switched.json()).toMatchObject({ kind: 'syncing' });
  expect(await readFile(join(folder, '.openknowledge', 'config.yml'), 'utf8')).toContain(
    'links: off',
  );
});

function listenForSettings(host: LocalFolderHost, signal: AbortSignal): Promise<{ count: number }> {
  signal.throwIfAborted();
  const heard = { count: 0 };
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('__system__ did not sync')), 10_000);
    const provider = new HocuspocusProvider({
      token: JSON.stringify({ clientConnectionType: 'browser' }),
      url: `${host.url.replace('http:', 'ws:')}/collab`,
      name: '__system__',
      document: new Y.Doc(),
      onStateless: ({ payload }) => {
        if ((JSON.parse(payload) as { ch?: string }).ch === 'settings') heard.count++;
      },
      onSynced: () => {
        clearTimeout(timer);
        resolve(heard);
      },
      onAuthenticationFailed: ({ reason }) => {
        clearTimeout(timer);
        reject(new Error(`__system__ was refused: ${reason}`));
      },
    });
    providers.push(provider);
    signal.addEventListener('abort', () => provider.destroy(), { once: true });
  });
}

async function changeReasons(host: LocalFolderHost): Promise<unknown> {
  const read = await fetch(`${host.url}/v1/brains/local/settings`, {
    headers: { 'openknowledge-connection-type': 'cli' },
  });
  const answer = (await read.json()) as {
    settings: Record<string, { capabilities: { change: { reasons: string[] } } }>;
  };
  return answer.settings['validation.links']?.capabilities.change.reasons;
}

test('a Git hold that starts and ends without touching the settings file tells open settings readers to read again', async ({
  signal,
}) => {
  const { host, folder } = await bootFolderWithSettings();
  await host.localBrain.files.reconcile();
  const heard = await listenForSettings(host, signal);
  expect(await changeReasons(host)).toEqual([]);

  const beforeHold = heard.count;
  git(folder, 'checkout', '-q', '-b', 'side');
  await expect
    .poll(async () => (await host.localBrain.files.reconcile()).fenced?.reasons[0], POLL)
    .toBe('mismatch@.:refs/heads/main:refs/heads/side');
  await expect.poll(() => heard.count, POLL).toBeGreaterThan(beforeHold);
  expect(await changeReasons(host)).toEqual(['git_operation_in_progress']);

  let readAtCount = heard.count;
  let readOnSignal: unknown;
  git(folder, 'checkout', '-q', 'main');
  await expect
    .poll(async () => {
      if (heard.count > readAtCount) {
        readAtCount = heard.count;
        readOnSignal = await changeReasons(host);
      }
      return readOnSignal;
    }, POLL)
    .toEqual([]);
});
