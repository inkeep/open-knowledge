import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { HocuspocusProvider } from '@hocuspocus/provider';
import { LOCAL_HOST_SANDBOX_MARKER } from '@inkeep/openknowledge-core/server';
import { DEFAULT_DIAGNOSTICS_RECORD } from '@inkeep/openknowledge-core/settings';
import { afterEach, expect, test } from 'vitest';
import * as Y from 'yjs';
import { holdFirstOpenCheck } from './first-open-window.test-helper.ts';
import { type LocalFolderHost, startLocalFolderHost } from './local-folder.ts';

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

async function bootFolder(options: { git: boolean; head?: 'detached' | 'linked-worktree' }) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'ok-git-branch-')));
  roots.push(root);
  await writeFile(join(root, LOCAL_HOST_SANDBOX_MARKER), '');
  let folder = join(root, 'notes');
  await mkdir(join(folder, '.openknowledge'), { recursive: true });
  await writeFile(join(folder, '.openknowledge', 'config.yml'), '');
  await writeFile(join(folder, 'plan.md'), '# Plan\n\nOn main.\n');
  if (options.git) {
    git(folder, 'init', '-q', '-b', 'main');
    git(folder, 'add', '.');
    git(folder, 'commit', '-q', '-m', 'main');
    git(folder, 'checkout', '-q', '-b', 'feature');
    await writeFile(join(folder, 'plan.md'), '# Plan\n\nOn feature.\n');
    git(folder, 'commit', '-q', '-am', 'feature');
    git(folder, 'checkout', '-q', 'main');
    if (options.head === 'detached') git(folder, 'checkout', '-q', '--detach');
    if (options.head === 'linked-worktree') {
      const worktree = join(root, 'topic');
      git(folder, 'worktree', 'add', '-q', '-b', 'topic', worktree);
      folder = worktree;
    }
  }
  return { host: await startHost(root, folder), folder, root };
}

async function startHost(root: string, folder: string): Promise<LocalFolderHost> {
  const host = await startLocalFolderHost({
    diagnosticsRecord: DEFAULT_DIAGNOSTICS_RECORD,
    contentDir: folder,
    stateRoot: join(root, 'state'),
    authorityRegistryPath: join(root, 'authority', 'registry.sqlite'),
    skillsHome: join(root, 'home'),
  });
  hosts.push(host);
  return host;
}

function collabUrl(host: LocalFolderHost): string {
  return `${host.url.replace('http:', 'ws:')}/collab`;
}

async function reportedBranch(host: LocalFolderHost): Promise<string | null> {
  const response = await fetch(`${host.url}/v1/brains/local/server/status`, {
    headers: { 'openknowledge-connection-type': 'cli' },
  });
  expect(response.status).toBe(200);
  return ((await response.json()) as { currentBranch: string | null }).currentBranch;
}

function openPage(host: LocalFolderHost, claim: { expectedBranch?: string }): Promise<string> {
  return new Promise((resolve) => {
    const provider = new HocuspocusProvider({
      url: collabUrl(host),
      name: 'plan.md',
      document: new Y.Doc(),
      token: JSON.stringify({ ...claim, clientConnectionType: 'browser' }),
      onSynced: () => resolve('admitted'),
      onAuthenticationFailed: ({ reason }) => resolve(`refused: ${reason}`),
    });
    providers.push(provider);
  });
}

async function switchTo(host: LocalFolderHost, folder: string, ...checkout: string[]) {
  git(folder, 'checkout', '-q', ...checkout);
  await host.localBrain.files.reconcile();
}

async function reportedFolderSync(host: LocalFolderHost): Promise<unknown> {
  const response = await fetch(`${host.url}/v1/brains/local/server/status`, {
    headers: { 'openknowledge-connection-type': 'cli' },
  });
  expect(response.status).toBe(200);
  return ((await response.json()) as { folderSync?: unknown }).folderSync;
}

test("server info names the locked branch and the pause while sync is paused on another branch, and a page opens on any branch with or without an older app's branch claim", async () => {
  const { host, folder } = await bootFolder({ git: true });

  expect(await reportedBranch(host)).toBe('main');
  expect(await reportedFolderSync(host)).toEqual({
    kind: 'syncing',
    repositories: [{ path: '', lockedBranch: 'main', checkedOutBranch: 'main' }],
  });
  expect(await openPage(host, {})).toBe('admitted');
  expect(await openPage(host, { expectedBranch: 'feature' })).toBe('admitted');

  await host.opening;
  await switchTo(host, folder, 'feature');
  expect(await reportedBranch(host)).toBe('main');
  expect(await reportedFolderSync(host)).toEqual({
    kind: 'paused',
    repositories: [{ path: '', lockedBranch: 'main', checkedOutBranch: 'feature' }],
    pauses: [{ kind: 'mismatch', path: '', lockedBranch: 'main', checkedOutBranch: 'feature' }],
    action: 'switch',
  });
  expect(await openPage(host, {})).toBe('admitted');
  expect(await openPage(host, { expectedBranch: 'main' })).toBe('admitted');

  await switchTo(host, folder, '--detach');
  expect(await reportedBranch(host)).toBe('main');
  expect(await reportedFolderSync(host)).toMatchObject({
    kind: 'paused',
    pauses: [{ kind: 'detached', lockedBranch: 'main', checkedOutBranch: null }],
    action: null,
  });
  expect(await openPage(host, {})).toBe('admitted');
});

test('a pause and its resume reach a connected app as server-info, and the switch moves the locked branch', async () => {
  const { host, folder } = await bootFolder({ git: true });
  await host.opening;
  const states: string[] = [];
  const provider = new HocuspocusProvider({
    url: collabUrl(host),
    name: '__system__',
    document: new Y.Doc(),
    token: JSON.stringify({ clientConnectionType: 'browser' }),
    onStateless: ({ payload }) => {
      const message = JSON.parse(payload) as {
        ch?: string;
        currentBranch?: string;
        folderSync?: { kind: string };
      };
      if (message.ch === 'server-info')
        states.push(`${message.folderSync?.kind}:${message.currentBranch}`);
    },
  });
  providers.push(provider);
  await expect.poll(() => states).toContain('syncing:main');

  await switchTo(host, folder, 'feature');
  await expect.poll(() => states.at(-1)).toBe('paused:main');

  const switched = await fetch(`${host.url}/v1/local/folder-sync/switch`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'openknowledge-connection-type': 'cli' },
    body: JSON.stringify({ branch: 'main' }),
  });
  expect(switched.status).toBe(409);
  expect(await switched.json()).toMatchObject({
    code: 'FOLDER_SYNC_NOT_CHECKED_OUT',
    data: { branch: 'main', checkedOutBranches: ['feature'] },
  });

  const accepted = await fetch(`${host.url}/v1/local/folder-sync/switch`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'openknowledge-connection-type': 'cli' },
    body: JSON.stringify({ branch: 'feature' }),
  });
  expect(await accepted.json()).toEqual({
    outcome: 'switched',
    folderSync: {
      kind: 'syncing',
      repositories: [{ path: '', lockedBranch: 'feature', checkedOutBranch: 'feature' }],
    },
  });
  await expect.poll(() => states.at(-1)).toBe('syncing:feature');
  expect(await reportedBranch(host)).toBe('feature');
  const read = await fetch(`${host.url}/v1/local/folder-sync`, {
    headers: { 'openknowledge-connection-type': 'cli' },
  });
  expect(await read.json()).toEqual({
    kind: 'syncing',
    repositories: [{ path: '', lockedBranch: 'feature', checkedOutBranch: 'feature' }],
  });
});

test('a host restarted while sync is paused on another branch names the locked branch', async () => {
  const { host, folder, root } = await bootFolder({ git: true });
  await host.opening;
  await switchTo(host, folder, 'feature');
  await host.close();

  const restarted = await startHost(root, folder);
  await restarted.opening;

  expect(await reportedBranch(restarted)).toBe('main');
});

test('a folder outside Git reports no branch and admits a page', async () => {
  const { host } = await bootFolder({ git: false });
  await host.opening;

  expect(await reportedBranch(host)).toBeNull();
  expect(await openPage(host, {})).toBe('admitted');
  expect(await openPage(host, { expectedBranch: 'main' })).toBe('admitted');
});

test('while a first open checks its import, server info names the locked branch and a page opens', async () => {
  const check = holdFirstOpenCheck();
  const { host } = await bootFolder({ git: true });
  await check.checking;

  expect(await reportedBranch(host)).toBe('main');
  expect(await openPage(host, {})).toBe('admitted');
  expect(await openPage(host, { expectedBranch: 'feature' })).toBe('admitted');

  check.release();
  await host.opening;
  expect(await reportedBranch(host)).toBe('main');
});

test('a first open on a detached HEAD is refused with the reason', async () => {
  await expect(bootFolder({ git: true, head: 'detached' })).rejects.toThrow(
    "Importing this folder isn't available while folder sync is paused: this folder has a detached HEAD; check out a branch to resume.",
  );
});

test.each([
  {
    checkout: 'a folder outside Git',
    options: { git: false },
    branch: null,
  },
  {
    checkout: 'a linked worktree',
    options: { git: true, head: 'linked-worktree' },
    branch: 'topic',
  },
] as const)(
  'while a first open checks its import, $checkout reports the locked branch it reports once it opens',
  async ({ options, branch }) => {
    const check = holdFirstOpenCheck();
    const { host } = await bootFolder(options);
    await check.checking;
    const during = await reportedBranch(host);

    check.release();
    await host.opening;
    await host.localBrain.files.reconcile();
    const opened = await reportedBranch(host);

    expect({ during, opened }).toEqual({ during: branch, opened: branch });
  },
);

test('an agent write while the folder is on another branch is held in the brain with branch guidance and no next step', async () => {
  const { host, folder } = await bootFolder({ git: true });
  await host.opening;
  await switchTo(host, folder, 'feature');

  const edited = await host.runtime.application.editDocument({
    kind: 'agent-write-md',
    docName: 'plan.md',
    body: { docName: 'plan.md', markdown: 'Written while paused.\n', position: 'append' },
    agent: {
      rawAgentId: undefined,
      suppliedWriterId: undefined,
      displayName: 'Branch pause probe',
      clientName: undefined,
      clientVersion: undefined,
      label: undefined,
      colorSeed: undefined,
    },
    actor: 'agent-branch-pause-probe',
    summary: { kind: 'absent' },
    attribution: { actor: 'agent-branch-pause-probe', session: 'pause', summary: undefined },
  });

  expect(edited).toMatchObject({ outcome: 'projection-held', saved: false, nextStep: 'none' });
  expect(edited).toHaveProperty(
    'detail',
    "The folder is on branch feature but this brain syncs from main, so folder sync is paused. The edit is kept in the document. It is saved in the brain, not in the folder's file, and OpenKnowledge writes it to the file once folder sync resumes. File reads, such as exec, show the folder's checked-out branch, not this edit, so do not read the file to check it. Ask the user to check out main, or to switch the brain to feature. Do not repeat this write.",
  );
}, 30_000);

test('the folder-sync read sees a checkout that changed no file, without waiting for a sync pass', async () => {
  const { host, folder } = await bootFolder({ git: true });
  await host.opening;
  await host.localBrain.files.reconcile();
  git(folder, 'checkout', '-q', '-b', 'hotfix');
  const read = await fetch(`${host.url}/v1/local/folder-sync`, {
    headers: { 'openknowledge-connection-type': 'cli' },
  });
  expect(await read.json()).toEqual({
    kind: 'paused',
    repositories: [{ path: '', lockedBranch: 'main', checkedOutBranch: 'hotfix' }],
    pauses: [{ kind: 'mismatch', path: '', lockedBranch: 'main', checkedOutBranch: 'hotfix' }],
    action: 'switch',
  });
});
