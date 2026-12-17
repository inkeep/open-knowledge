import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { LOCAL_HOST_SANDBOX_MARKER } from '@inkeep/openknowledge-core/server';
import { DEFAULT_DIAGNOSTICS_RECORD } from '@inkeep/openknowledge-core/settings';
import { afterEach, expect, test } from 'vitest';
import { type LocalFolderBrain, startLocalFolderBrain } from './local-folder.ts';

const roots: string[] = [];
const brains: LocalFolderBrain[] = [];

afterEach(async () => {
  for (const brain of brains.splice(0)) await brain.close().catch(() => undefined);
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});

async function openFolder(files: Record<string, string>) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'ok-write-targets-')));
  roots.push(root);
  await writeFile(join(root, LOCAL_HOST_SANDBOX_MARKER), '');
  const folder = join(root, 'notes');
  await mkdir(join(folder, '.openknowledge'), { recursive: true });
  await writeFile(join(folder, '.openknowledge', 'config.yml'), '');
  for (const [path, content] of Object.entries(files)) {
    await mkdir(join(folder, path, '..'), { recursive: true });
    await writeFile(join(folder, path), content);
  }
  const brain = await startLocalFolderBrain({
    diagnosticsRecord: DEFAULT_DIAGNOSTICS_RECORD,
    configHomeDir: join(root, 'home'),
    contentDir: folder,
    stateRoot: join(root, 'state'),
    authorityRegistryPath: join(root, 'authority', 'registry.sqlite'),
  });
  brains.push(brain);
  return { root, folder, project: brain };
}

async function brokenLinksOf(brain: LocalFolderBrain, markdown: string) {
  const result = await brain.runtime.application.editDocument({
    kind: 'agent-write-md',
    documentPath: 'journal/today.md',
    body: { documentPath: 'journal/today.md', markdown, position: 'replace' },
    agent: {
      rawAgentId: undefined,
      suppliedWriterId: undefined,
      displayName: 'Write targets test',
      clientName: undefined,
      clientVersion: undefined,
      label: undefined,
      colorSeed: undefined,
    },
    actor: 'agent-write-targets-test',
    summary: { kind: 'value', value: 'Link a file' },
    attribution: {
      actor: 'agent-write-targets-test',
      session: 'write-targets-test',
      summary: 'Link a file',
    },
  });
  return result.brokenLinks;
}

test('a link to a code file the brain indexed is not reported missing', async () => {
  const { project: brain } = await openFolder({
    'journal/today.md': '# Today\n',
    'src/probe.py': 'print("probe")\n',
  });

  expect(await brokenLinksOf(brain, '[probe](../src/probe.py)\n')).toEqual([]);
});

test('a link to a file written after boot resolves before file sync indexes it', async () => {
  const { folder, project: brain } = await openFolder({ 'journal/today.md': '# Today\n' });
  await mkdir(join(folder, 'src'), { recursive: true });
  await writeFile(join(folder, 'src', 'fresh.py'), 'print("fresh")\n');

  expect(await brokenLinksOf(brain, '[fresh](../src/fresh.py)\n')).toEqual([]);
});

test('a link to a missing file is reported missing', async () => {
  const { project: brain } = await openFolder({ 'journal/today.md': '# Today\n' });

  expect(await brokenLinksOf(brain, '[gone](../src/gone.py)\n')).toEqual([
    expect.objectContaining({ href: '../src/gone.py', reason: 'no_such_asset' }),
  ]);
});

test('a link to a file the ignore rules leave out is reported as excluded', async () => {
  const { project: brain } = await openFolder({
    '.gitignore': 'secret.txt\n',
    'journal/today.md': '# Today\n',
    'secret.txt': 'hidden\n',
  });

  expect(await brokenLinksOf(brain, '[secret](../secret.txt)\n')).toEqual([
    expect.objectContaining({ href: '../secret.txt', reason: 'excluded' }),
  ]);
});

test('a link through a symlink that leaves the brain is reported missing', async () => {
  const { root, folder, project: brain } = await openFolder({ 'journal/today.md': '# Today\n' });
  await writeFile(join(root, 'outside.txt'), 'outside\n');
  await symlink(join(root, 'outside.txt'), join(folder, 'escape.txt'));

  expect(await brokenLinksOf(brain, '[escape](../escape.txt)\n')).toEqual([
    expect.objectContaining({ href: '../escape.txt', reason: 'no_such_asset' }),
  ]);
});

test('a link through an ignored symlink that leaves the brain is reported missing, not excluded', async () => {
  const {
    root,
    folder,
    project: brain,
  } = await openFolder({
    '.gitignore': 'escape.txt\n',
    'journal/today.md': '# Today\n',
  });
  await writeFile(join(root, 'outside.txt'), 'outside\n');
  await symlink(join(root, 'outside.txt'), join(folder, 'escape.txt'));

  expect(await brokenLinksOf(brain, '[escape](../escape.txt)\n')).toEqual([
    expect.objectContaining({ href: '../escape.txt', reason: 'no_such_asset' }),
  ]);
});
