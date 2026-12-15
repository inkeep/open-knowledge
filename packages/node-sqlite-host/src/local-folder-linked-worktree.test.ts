import { execFileSync } from 'node:child_process';
import { existsSync, lstatSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, relative, sep } from 'node:path';
import { brainLocatorFileName } from '@inkeep/openknowledge-core';
import { LOCAL_HOST_SANDBOX_MARKER } from '@inkeep/openknowledge-core/server';
import { DEFAULT_DIAGNOSTICS_RECORD } from '@inkeep/openknowledge-core/settings';
import { initContent, readServerLock, spansCurrentPath } from '@inkeep/openknowledge-server';
import { afterEach, expect, test, vi } from 'vitest';
import { configureTestGitRepository } from '../../../test-support/configure-git-fixture.test-helper.ts';
import { docNameOf, fetchBrainListing } from './files-listing.test-helper.ts';
import {
  type LocalFolderHost,
  type LocalFolderHostOptions,
  startLocalFolderHost,
} from './local-folder.ts';
import { writeDocumentAt } from './write-document.test-helper.ts';

const NOTE = '# Note\n\nOn main.\n';

type CommittedConfig = 'init' | 'none' | { readonly config: string; readonly gitignore: string };

interface Checkout {
  readonly root: string;
  readonly main: string;
  readonly worktree: string;
  readonly adminDir: string;
}

interface ExportedSpan {
  readonly name: string;
  readonly attributes?: readonly { readonly key: string; readonly value: unknown }[];
}

interface ExportedBatch {
  readonly resourceSpans?: readonly {
    readonly scopeSpans?: readonly { readonly spans?: readonly ExportedSpan[] }[];
  }[];
}

const roots: string[] = [];
const hosts: LocalFolderHost[] = [];

afterEach(async () => {
  vi.unstubAllEnvs();
  for (const host of hosts.splice(0)) await host.close().catch(() => undefined);
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});

function git(cwd: string, ...args: string[]): string {
  return execFileSync(
    'git',
    [
      '-c',
      'core.excludesFile=/dev/null',
      '-c',
      'user.name=Test',
      '-c',
      'user.email=test@example.com',
      ...args,
    ],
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
  );
}

async function linkedCheckout(
  options: { readonly nested?: boolean; readonly committed?: CommittedConfig } = {},
): Promise<Checkout> {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'ok-linked-worktree-')));
  roots.push(root);
  await writeFile(join(root, LOCAL_HOST_SANDBOX_MARKER), '');
  const main = join(root, 'main');
  await mkdir(main);
  git(main, 'init', '-q', '-b', 'main');
  configureTestGitRepository(main);
  const committed = options.committed ?? 'init';
  if (committed === 'init') initContent(main);
  else if (committed !== 'none') {
    await mkdir(join(main, '.openknowledge'));
    await writeFile(join(main, '.openknowledge', 'config.yml'), committed.config);
    await writeFile(join(main, '.openknowledge', '.gitignore'), committed.gitignore);
  }
  await writeFile(join(main, 'note.md'), NOTE);
  git(main, 'add', '-A');
  git(main, 'commit', '-q', '-m', 'base');
  const worktree = options.nested === true ? join(main, 'worktrees', 'topic') : join(root, 'topic');
  git(main, 'worktree', 'add', '-q', '-b', 'topic', worktree);
  return { root, main, worktree, adminDir: join(main, '.git', 'worktrees', 'topic') };
}

async function commitBranch(cwd: string, branch: string, content: string): Promise<void> {
  const current = git(cwd, 'branch', '--show-current').trim();
  git(cwd, 'checkout', '-q', '-b', branch);
  await writeFile(join(cwd, 'note.md'), content);
  git(cwd, 'commit', '-q', '-am', branch);
  git(cwd, 'checkout', '-q', current);
}

async function boot(
  checkout: Checkout,
  folder: string,
  options: Partial<LocalFolderHostOptions> = {},
): Promise<LocalFolderHost> {
  const host = await startLocalFolderHost({
    diagnosticsRecord: DEFAULT_DIAGNOSTICS_RECORD,
    contentDir: folder,
    stateRoot: join(checkout.root, 'state'),
    authorityRegistryPath: join(checkout.root, 'authority', 'registry.sqlite'),
    skillsHome: join(checkout.root, 'home'),
    agentThreads: { globalDir: join(checkout.root, 'home', '.openknowledge') },
    ...options,
  });
  hosts.push(host);
  return host;
}

async function writeNote(host: LocalFolderHost, content: string): Promise<void> {
  const response = await writeDocumentAt(`${host.url}/v1/brains/local`, 'note.md', {
    content,
    mode: 'replace',
  });
  expect(response.status, await response.clone().text()).toBe(200);
}

async function servedNote(host: LocalFolderHost): Promise<string> {
  const response = await fetch(`${host.url}/v1/brains/local/documents/content?path=note.md`, {
    headers: { 'openknowledge-connection-type': 'cli' },
  });
  expect(response.status, await response.clone().text()).toBe(200);
  return ((await response.json()) as { content: string }).content;
}

async function listedDocuments(host: LocalFolderHost): Promise<string[]> {
  const { items } = await fetchBrainListing(host.url, { recursive: true, kind: ['document'] });
  return items.flatMap((item) => docNameOf(item) ?? []);
}

function slashSeparatedPath(path: string): string {
  return path.split(sep).join('/');
}

function onDisk(folder: string): Promise<string> {
  return readFile(join(folder, 'note.md'), 'utf8');
}

function locatorBrainId(lockDir: string): string {
  return (
    JSON.parse(readFileSync(join(lockDir, brainLocatorFileName()), 'utf8')) as {
      projectId: string;
    }
  ).projectId;
}

function treeSnapshot(directory: string): string[] {
  const entries: string[] = [];
  const visit = (current: string): void => {
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      const path = join(current, entry.name);
      const name = slashSeparatedPath(relative(directory, path));
      if (entry.isDirectory()) {
        entries.push(`${name}/`);
        visit(path);
      } else {
        const stat = lstatSync(path);
        entries.push(`${name} ${stat.size} ${stat.mtimeMs}`);
      }
    }
  };
  visit(directory);
  return entries.sort();
}

function bootSpans(body: string): ExportedSpan[] {
  return body
    .trim()
    .split('\n')
    .flatMap((line) => (JSON.parse(line) as ExportedBatch).resourceSpans ?? [])
    .flatMap((resource) => resource.scopeSpans ?? [])
    .flatMap((scope) => scope.spans ?? [])
    .filter((span) => span.name === 'ok.boot');
}

test('a host in a linked worktree writes to that worktree, keeps its state there and leaves Git untouched', async () => {
  const checkout = await linkedCheckout();
  const pointer = join(checkout.worktree, '.git');
  expect(statSync(pointer).isFile()).toBe(true);
  expect(readFileSync(pointer, 'utf8').trim()).toBe(
    `gitdir: ${slashSeparatedPath(checkout.adminDir)}`,
  );
  const gitBefore = treeSnapshot(join(checkout.main, '.git'));

  const host = await boot(checkout, checkout.worktree);
  await host.opening;
  expect(host.lockDir).toBe(join(checkout.worktree, '.openknowledge', 'local'));
  expect(readServerLock(host.lockDir)).toMatchObject({ url: host.url });
  expect(locatorBrainId(host.lockDir)).toBe(host.localBrain.project.projectId);
  expect(existsSync(join(checkout.main, '.openknowledge', 'local'))).toBe(false);

  await writeNote(host, '# Note\n\nWritten in the worktree.\n');
  expect(await onDisk(checkout.worktree)).toBe('# Note\n\nWritten in the worktree.\n');
  expect(await onDisk(checkout.main)).toBe(NOTE);
  await host.close();
  expect(treeSnapshot(join(checkout.main, '.git'))).toEqual(gitBefore);

  expect(git(checkout.worktree, 'status', '--porcelain', '--ignored')).toBe(
    ' M note.md\n!! .openknowledge/local/\n',
  );
  expect(git(checkout.main, 'status', '--porcelain')).toBe('');
  git(checkout.main, 'worktree', 'remove', '--force', checkout.worktree);
  expect(existsSync(checkout.worktree)).toBe(false);
  expect(existsSync(checkout.adminDir)).toBe(false);
  expect(git(checkout.main, 'worktree', 'list', '--porcelain')).not.toContain(checkout.worktree);
});

test.each([
  { layout: 'beside', nested: false },
  { layout: 'inside', nested: true },
])(
  'the main checkout and a linked worktree $layout it serve at once as separate brains',
  async ({ nested }) => {
    const checkout = await linkedCheckout({ nested });
    const [main, topic] = await Promise.all([
      boot(checkout, checkout.main),
      boot(checkout, checkout.worktree),
    ]);
    await Promise.all([main.opening, topic.opening]);
    expect(main.port).not.toBe(topic.port);
    expect(main.lockDir).toBe(join(checkout.main, '.openknowledge', 'local'));
    expect(topic.lockDir).toBe(join(checkout.worktree, '.openknowledge', 'local'));
    expect(readServerLock(main.lockDir)).toMatchObject({ url: main.url });
    expect(readServerLock(topic.lockDir)).toMatchObject({ url: topic.url });
    const mainBrain = main.localBrain.project.projectId;
    const topicBrain = topic.localBrain.project.projectId;
    expect(mainBrain).not.toBe(topicBrain);
    expect(locatorBrainId(main.lockDir)).toBe(mainBrain);
    expect(locatorBrainId(topic.lockDir)).toBe(topicBrain);

    await writeNote(main, '# Note\n\nMain checkout.\n');
    await writeNote(topic, '# Note\n\nLinked worktree.\n');
    expect(await onDisk(checkout.main)).toBe('# Note\n\nMain checkout.\n');
    expect(await onDisk(checkout.worktree)).toBe('# Note\n\nLinked worktree.\n');
    expect(await servedNote(main)).toBe('# Note\n\nMain checkout.\n');
    expect(await servedNote(topic)).toBe('# Note\n\nLinked worktree.\n');
    expect(await listedDocuments(main)).toEqual(['note']);
    expect(await listedDocuments(topic)).toEqual(['note']);

    await topic.close();
    expect(readServerLock(topic.lockDir)).toMatchObject({ url: topic.url, draining: true });
    expect(readServerLock(main.lockDir)).toMatchObject({ url: main.url });
    expect(readServerLock(main.lockDir)?.draining).not.toBe(true);
    await writeNote(main, '# Note\n\nMain after the worktree host closed.\n');
    expect(await onDisk(checkout.main)).toBe('# Note\n\nMain after the worktree host closed.\n');
    expect(await onDisk(checkout.worktree)).toBe('# Note\n\nLinked worktree.\n');
  },
);

test('a branch switch inside the linked worktree pauses sync and keeps its unpublished edit until that branch returns', async () => {
  const checkout = await linkedCheckout();
  await commitBranch(checkout.worktree, 'topic-alt', '# Note\n\nOn topic-alt.\n');
  const held = new Set(['note.md']);
  const host = await boot(checkout, checkout.worktree, {
    holdPublication: (relPath: string) => held.has(relPath),
  });

  await writeNote(host, '# Note\n\nDrafted on topic.\n');
  expect(await onDisk(checkout.worktree)).toBe(NOTE);
  git(checkout.worktree, 'checkout', '-q', 'topic-alt');
  held.clear();
  const switched = await host.localBrain.files.reconcile();
  expect(switched.fenced?.reasons).toEqual(['mismatch@.:refs/heads/topic:refs/heads/topic-alt']);
  expect(await onDisk(checkout.worktree)).toBe('# Note\n\nOn topic-alt.\n');
  expect(await servedNote(host)).toBe('# Note\n\nDrafted on topic.\n');
  expect(git(checkout.worktree, 'status', '--porcelain')).toBe('');

  git(checkout.worktree, 'checkout', '-q', 'topic');
  expect((await host.localBrain.files.reconcileSettled()).fenced).toBeUndefined();
  expect(await onDisk(checkout.worktree)).toBe('# Note\n\nDrafted on topic.\n');
  expect(await servedNote(host)).toBe('# Note\n\nDrafted on topic.\n');
  expect(await onDisk(checkout.main)).toBe(NOTE);
});

test('a checkout in the main checkout and a commit in the linked worktree leave the worktree host publishing', async () => {
  const checkout = await linkedCheckout();
  await commitBranch(checkout.main, 'feature', '# Note\n\nOn feature.\n');
  const held = new Set(['note.md']);
  const host = await boot(checkout, checkout.worktree, {
    holdPublication: (relPath: string) => held.has(relPath),
  });

  await writeNote(host, '# Note\n\nDrafted on topic.\n');
  git(checkout.main, 'checkout', '-q', 'feature');
  held.clear();
  const pass = await host.localBrain.files.reconcile();
  expect(pass.fenced).toBeUndefined();
  expect(await onDisk(checkout.worktree)).toBe('# Note\n\nDrafted on topic.\n');
  expect(await servedNote(host)).toBe('# Note\n\nDrafted on topic.\n');
  expect(await onDisk(checkout.main)).toBe('# Note\n\nOn feature.\n');

  git(checkout.worktree, 'commit', '-q', '-am', 'drafted');
  await writeNote(host, '# Note\n\nAfter the commit.\n');
  expect(await onDisk(checkout.worktree)).toBe('# Note\n\nAfter the commit.\n');
});

test('a merge stopped in the linked worktree holds its host writes, and one stopped in the main checkout does not', async () => {
  const checkout = await linkedCheckout();
  await commitBranch(checkout.worktree, 'topic-side', '# Note\n\nOn topic-side.\n');
  await commitBranch(checkout.main, 'main-side', '# Note\n\nOn main-side.\n');
  await writeFile(join(checkout.main, 'note.md'), '# Note\n\nMain moved.\n');
  git(checkout.main, 'commit', '-q', '-am', 'main moved');
  const host = await boot(checkout, checkout.worktree);

  expect(() => git(checkout.main, 'merge', '-q', 'main-side')).toThrow();
  expect(existsSync(join(checkout.main, '.git', 'MERGE_HEAD'))).toBe(true);
  await writeNote(host, '# Note\n\nWritten during the main checkout merge.\n');
  expect(await onDisk(checkout.worktree)).toBe(
    '# Note\n\nWritten during the main checkout merge.\n',
  );

  git(checkout.worktree, 'commit', '-q', '-am', 'host write');
  expect(() => git(checkout.worktree, 'merge', '-q', 'topic-side')).toThrow();
  expect(existsSync(join(checkout.adminDir, 'MERGE_HEAD'))).toBe(true);
  const conflicted = await onDisk(checkout.worktree);
  await writeNote(host, '# Note\n\nWritten during the worktree merge.\n');
  const held = await host.localBrain.files.reconcile();
  expect(held.fenced?.reasons).toContain('MERGE_HEAD');
  expect(await onDisk(checkout.worktree)).toBe(conflicted);
  expect(await servedNote(host)).toBe('# Note\n\nWritten during the worktree merge.\n');

  git(checkout.worktree, 'merge', '--abort');
  const released = await host.localBrain.files.reconcileSettled();
  expect(released.fenced).toBeUndefined();
  expect(await onDisk(checkout.worktree)).toBe('# Note\n\nWritten during the worktree merge.\n');
});

test('a linked worktree moved without Git is refused a first boot behind its stale pointer, and boots once the pointer is removed', async () => {
  const checkout = await linkedCheckout();
  const moved = join(checkout.root, 'moved');
  await rename(checkout.worktree, moved);
  git(checkout.main, 'worktree', 'prune', '--expire', 'now');
  expect(existsSync(checkout.adminDir)).toBe(false);
  expect(readFileSync(join(moved, '.git'), 'utf8').trim()).toBe(
    `gitdir: ${slashSeparatedPath(checkout.adminDir)}`,
  );
  const outsideState = (entry: string) =>
    !entry.startsWith('.openknowledge/local/') && !/^\.ok[/ ]/.test(entry);
  const before = treeSnapshot(moved).filter(outsideState);

  await expect(boot(checkout, moved)).rejects.toMatchObject({
    name: 'FirstImportRefusedError',
    code: 'folder-sync-paused',
    message:
      "Importing this folder isn't available while folder sync is paused: the Git metadata of this folder is malformed; if this is a moved Git worktree, run git worktree repair <this folder> from the main repository, otherwise remove the .git file or restore the repository.",
  });
  expect(treeSnapshot(moved).filter(outsideState)).toEqual(before);

  await rm(join(moved, '.git'));
  const host = await boot(checkout, moved);
  await writeNote(host, '# Note\n\nWritten after the pointer was removed.\n');
  const released = await host.localBrain.files.reconcile();
  expect(released.fenced).toBeUndefined();
  expect(await onDisk(moved)).toBe('# Note\n\nWritten after the pointer was removed.\n');
});

test('a checkout without a committed brain config refuses to boot by name and writes nothing until init scaffolds one', async () => {
  const checkout = await linkedCheckout({ committed: 'none' });
  const gitBefore = treeSnapshot(join(checkout.main, '.git'));
  for (const folder of [checkout.main, checkout.worktree])
    await expect(boot(checkout, folder)).rejects.toMatchObject({
      name: 'MissingOpenKnowledgeConfigError',
      kind: 'openknowledge-dir',
      projectDir: folder,
    });
  await mkdir(join(checkout.worktree, '.openknowledge'));
  await expect(boot(checkout, checkout.worktree)).rejects.toMatchObject({
    name: 'MissingOpenKnowledgeConfigError',
    kind: 'config',
    projectDir: checkout.worktree,
  });
  expect(readdirSync(join(checkout.worktree, '.openknowledge'))).toEqual([]);
  expect(existsSync(join(checkout.main, '.openknowledge'))).toBe(false);
  expect(existsSync(join(checkout.root, 'state'))).toBe(false);
  expect(treeSnapshot(join(checkout.main, '.git'))).toEqual(gitBefore);

  expect(initContent(checkout.worktree)).toMatchObject({
    created: ['.gitignore', 'config.yml'],
  });
  const host = await boot(checkout, checkout.worktree);
  await writeNote(host, '# Note\n\nAfter init.\n');
  expect(await onDisk(checkout.worktree)).toBe('# Note\n\nAfter init.\n');
  expect(await onDisk(checkout.main)).toBe(NOTE);
});

test('init in a linked worktree keeps its committed config and ignores the host state it then writes', async () => {
  const config = '';
  const gitignore = 'drafts/\n';
  const checkout = await linkedCheckout({ committed: { config, gitignore } });
  const result = initContent(checkout.worktree);
  expect(result.skipped).toContain('config.yml');
  expect(result.updated).toContain('.gitignore');
  expect(readFileSync(join(checkout.worktree, '.openknowledge', 'config.yml'), 'utf8')).toBe(
    config,
  );
  const updated = readFileSync(join(checkout.worktree, '.openknowledge', '.gitignore'), 'utf8');
  expect(updated.startsWith(gitignore)).toBe(true);
  expect(updated.split('\n')).toContain('local/');

  const host = await boot(checkout, checkout.worktree);
  await writeNote(host, '# Note\n\nWritten after init.\n');
  await host.close();
  expect(git(checkout.worktree, 'status', '--porcelain', '--ignored')).toBe(
    ' M .openknowledge/.gitignore\n M note.md\n!! .openknowledge/local/\n',
  );
});

test('the boot span records a host booted in a linked worktree', async () => {
  vi.stubEnv('OTEL_SDK_DISABLED', undefined);
  vi.stubEnv('OK_CONSOLE_LEVEL', 'silent');
  const checkout = await linkedCheckout();
  const host = await boot(checkout, checkout.worktree);
  await host.close();
  const spans = bootSpans(
    await readFile(spansCurrentPath(checkout.worktree, join(checkout.root, 'home')), 'utf8'),
  );
  expect(spans).toHaveLength(1);
  expect(spans[0]?.attributes).toEqual(
    expect.arrayContaining([
      { key: 'ok.worktree.kind', value: { stringValue: 'linked' } },
      { key: 'ok.worktree.gitdir', value: { stringValue: `...${sep}worktrees${sep}topic` } },
    ]),
  );
});
