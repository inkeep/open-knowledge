import { lstatSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { LOCAL_HOST_SANDBOX_MARKER } from '@inkeep/openknowledge-core/server';
import { DEFAULT_DIAGNOSTICS_RECORD } from '@inkeep/openknowledge-core/settings';
import { afterEach, expect, test } from 'vitest';
import { type LocalFolderHost, startLocalFolderHost } from './local-folder.ts';

const NAME = 'trip-log';
const SETTLE_MS = 5000;
const roots: string[] = [];
const closers: Array<() => Promise<void>> = [];

afterEach(async () => {
  for (const close of closers.splice(0)) await close().catch(() => undefined);
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});

async function boot(): Promise<{ host: LocalFolderHost; folder: string }> {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'ok-skill-companion-')));
  roots.push(root);
  await writeFile(join(root, LOCAL_HOST_SANDBOX_MARKER), '');
  const folder = join(root, 'notes');
  await mkdir(join(folder, '.openknowledge'), { recursive: true });
  await writeFile(join(folder, '.openknowledge', 'config.yml'), '');
  await writeFile(join(folder, 'welcome.md'), '# Welcome\n');
  const home = join(root, 'home');
  const host = await startLocalFolderHost({
    diagnosticsRecord: DEFAULT_DIAGNOSTICS_RECORD,
    contentDir: folder,
    stateRoot: join(root, 'state'),
    authorityRegistryPath: join(root, 'authority', 'registry.sqlite'),
    skillsHome: home,
    configHomeDir: home,
    agentThreads: { globalDir: join(home, '.openknowledge') },
  });
  closers.push(() => host.close());
  return { host, folder };
}

async function send(host: LocalFolderHost, method: string, path: string, body: unknown) {
  const response = await fetch(`${host.url}/v1/brains/local${path}`, {
    method,
    headers: { 'content-type': 'application/json', 'openknowledge-connection-type': 'cli' },
    body: JSON.stringify(body),
  });
  const parsed = (await response.json()) as Record<string, unknown>;
  expect(response.status, JSON.stringify(parsed)).toBeLessThan(300);
  return parsed;
}

async function onDisk(path: string): Promise<string | null> {
  return lstatSync(path, { throwIfNoEntry: false }) === undefined ? null : readFile(path, 'utf8');
}

const SCRIPT_PATH = `.agents/skills/${NAME}/scripts/run.sh`;

const createScript = (host: LocalFolderHost, content: string) =>
  send(host, 'POST', '/documents', { path: SCRIPT_PATH, content });

const replaceScript = async (host: LocalFolderHost, content: string) => {
  const { document } = (await send(
    host,
    'GET',
    `/documents/content?${new URLSearchParams({ path: SCRIPT_PATH })}`,
    undefined,
  )) as { document: { id: string } };
  return send(host, 'POST', `/documents/${document.id}/content/write`, {
    content,
    mode: 'replace',
  });
};

test('a script written into a skill through the page routes reaches the folder, and later passes still settle', async () => {
  const { host, folder } = await boot();
  await send(host, 'PUT', `/skills/${NAME}`, {
    frontmatter: { name: NAME, description: 'Trip log.' },
    body: '# Trip log\n',
  });
  const script = join(folder, SCRIPT_PATH);
  await createScript(host, 'echo one\n');
  const written = await host.settleProjection(SETTLE_MS);
  const writtenBytes = await onDisk(script);
  const later = await host.settleProjection(SETTLE_MS);
  await replaceScript(host, 'echo two\n');
  const edited = await host.settleProjection(SETTLE_MS);
  const editedBytes = await onDisk(script);
  expect({ written, writtenBytes, later, edited, editedBytes }, JSON.stringify({ script })).toEqual(
    {
      written: true,
      writtenBytes: 'echo one\n',
      later: true,
      edited: true,
      editedBytes: 'echo two\n',
    },
  );
});
