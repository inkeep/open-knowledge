import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { LOCAL_HOST_SANDBOX_MARKER } from '@inkeep/openknowledge-core/server';
import { DEFAULT_DIAGNOSTICS_RECORD } from '@inkeep/openknowledge-core/settings';
import { expect } from 'vitest';
import { holdFirstOpenCheck } from './first-open-window.test-helper.ts';
import {
  type ImportAgainEvent,
  type LocalFolderHost,
  type LocalFolderHostOptions,
  startLocalFolderHost,
} from './local-folder.ts';

const roots: string[] = [];
const hosts: LocalFolderHost[] = [];
const holds: { release(): void }[] = [];

export function holding<Hold extends { release(): void }>(hold: Hold): Hold {
  holds.push(hold);
  return hold;
}

export async function cleanUpImportAgain(): Promise<void> {
  for (const hold of holds.splice(0)) hold.release();
  for (const host of hosts.splice(0)) await host.close().catch(() => undefined);
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
}

export async function notesFolder(pages: readonly string[] = []) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'ok-import-again-')));
  roots.push(root);
  await writeFile(join(root, LOCAL_HOST_SANDBOX_MARKER), '');
  const folder = join(root, 'notes');
  await mkdir(join(folder, '.openknowledge'), { recursive: true });
  await writeFile(join(folder, '.openknowledge', 'config.yml'), '');
  await writeFile(join(folder, 'welcome.md'), '# Welcome\n');
  for (const page of pages) await writeFile(join(folder, `${page}.md`), `# ${page}\n`);
  return {
    root,
    folder,
    registryPath: join(root, 'authority', 'registry.sqlite'),
    projects: join(root, 'state', 'brains'),
  };
}

export async function startedHost(
  notes: Awaited<ReturnType<typeof notesFolder>>,
  options: Partial<LocalFolderHostOptions> = {},
): Promise<LocalFolderHost> {
  const host = await startLocalFolderHost({
    diagnosticsRecord: DEFAULT_DIAGNOSTICS_RECORD,
    contentDir: notes.folder,
    stateRoot: join(notes.root, 'state'),
    authorityRegistryPath: notes.registryPath,
    skillsHome: join(notes.root, 'home'),
    ...options,
  });
  hosts.push(host);
  return host;
}

export async function hostInFirstOpen(
  notes: Awaited<ReturnType<typeof notesFolder>>,
  options: Partial<LocalFolderHostOptions> = {},
) {
  const check = holding(holdFirstOpenCheck());
  const host = await startedHost(notes, options);
  host.opening?.catch(() => undefined);
  await check.checking;
  return { host, check };
}

export async function failedHost(options: Partial<LocalFolderHostOptions> = {}) {
  const notes = await notesFolder();
  const { host, check } = await hostInFirstOpen(notes, options);
  check.fail('welcome.md');
  await expect(host.opening).rejects.toThrow();
  return { ...notes, host };
}

function retryOpen(host: LocalFolderHost): Promise<Response> {
  return fetch(`${host.url}/v1/local/brain-open/retry`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'openknowledge-connection-type': 'cli' },
    body: '{}',
  });
}

export async function retried(host: LocalFolderHost): Promise<unknown> {
  const response = await retryOpen(host);
  expect(response.status).toBe(200);
  return response.json();
}

export function nextImportAgain(host: LocalFolderHost): Promise<ImportAgainEvent> {
  return new Promise((resolve) => {
    const stop = host.onImportAgain((event) => {
      stop();
      resolve(event);
    });
  });
}

export async function nextOpening(
  host: LocalFolderHost,
): Promise<{ readonly opening: Promise<void> }> {
  const event = await nextImportAgain(host);
  if (event.kind === 'failed') throw event.error;
  return event;
}

export function arrivals(host: LocalFolderHost, count: number): Promise<void> {
  const reached = Promise.withResolvers<void>();
  let seen = 0;
  const onRequest = () => {
    seen += 1;
    if (seen < count) return;
    host.httpServer.off('request', onRequest);
    reached.resolve();
  };
  host.httpServer.on('request', onRequest);
  return reached.promise;
}

export function v1Create(
  host: LocalFolderHost,
  docName: string,
  content: string,
  signal?: AbortSignal,
) {
  return fetch(`${host.url}/v1/brains/local/documents`, {
    method: 'POST',
    headers: {
      'openknowledge-connection-type': 'cli',
      'content-type': 'application/json',
      origin: host.url,
    },
    body: JSON.stringify({ path: `${docName}.md`, content }),
    ...(signal === undefined ? {} : { signal }),
  });
}

function apiRename(host: LocalFolderHost, fromPath: string, toPath: string) {
  return fetch(`${host.url}/api/rename-path`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'openknowledge-connection-type': 'cli' },
    body: JSON.stringify({ kind: 'file', fromPath, toPath }),
  });
}

export function contentRead(host: LocalFolderHost, docName: string) {
  return fetch(
    `${host.url}/v1/brains/local/documents/content?${new URLSearchParams({ path: `${docName}.md` })}`,
    { headers: { 'openknowledge-connection-type': 'cli' } },
  );
}

export async function onDisk(folder: string, path: string): Promise<string | undefined> {
  return readFile(join(folder, path), 'utf8').catch(() => undefined);
}

const PER_REQUEST_HEADERS = new Set([
  'connection',
  'content-length',
  'date',
  'keep-alive',
  'transfer-encoding',
  'x-request-id',
]);

async function answer(response: Promise<Response>) {
  const answered = await response;
  const headers = Object.fromEntries(answered.headers);
  expect(headers['x-request-id']).toEqual(expect.any(String));
  return {
    status: answered.status,
    headers: Object.fromEntries(
      Object.entries(headers).filter(([name]) => !PER_REQUEST_HEADERS.has(name)),
    ),
    body: (await answered.text()).replace(/"urn:uuid:[0-9a-f-]+"/, '"urn:uuid:"'),
  };
}

const HELD_DELETE_DOCUMENT_ID = 'held-delete-document';

export async function heldAnswers(host: LocalFolderHost) {
  const [write, deletion, skillImport, read, pageRead, legacyWrite] = await Promise.all([
    answer(v1Create(host, 'held', '# Held\n')),
    answer(
      fetch(`${host.url}/v1/brains/local/documents/${HELD_DELETE_DOCUMENT_ID}`, {
        method: 'DELETE',
        headers: { 'openknowledge-connection-type': 'cli', origin: host.url },
      }),
    ),
    answer(
      fetch(`${host.url}/v1/brains/local/skills/import`, {
        method: 'POST',
        headers: {
          'openknowledge-connection-type': 'cli',
          'content-type': 'application/json',
          origin: host.url,
        },
        body: JSON.stringify({ source: 'https://example.com/skill.md' }),
      }),
    ),
    answer(
      fetch(`${host.url}/v1/brains/local/links/graph`, {
        headers: { 'openknowledge-connection-type': 'cli' },
      }),
    ),
    answer(contentRead(host, 'later')),
    answer(apiRename(host, 'welcome.md', 'renamed.md')),
  ]);
  return { write, deletion, skillImport, read, pageRead, legacyWrite };
}
