import { copyFileSync, existsSync, readdirSync, rmSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { setImmediate } from 'node:timers/promises';
import { FilePageSchema } from '@inkeep/openknowledge-core/schemas/api';
import { LOCAL_HOST_SANDBOX_MARKER } from '@inkeep/openknowledge-core/server';
import { DEFAULT_DIAGNOSTICS_RECORD } from '@inkeep/openknowledge-core/settings';
import { openNodeSqliteDb } from '@inkeep/openknowledge-sqlite-storage/node-storage';
import { expect } from 'vitest';
import { changeAfterBirth } from '../../daemon/src/file-birth.test-helper.ts';
import { isUnhiddenOrPublicationArtifact } from '../../daemon/src/publication-artifact.test-helper.ts';
import { fileActionsByPath } from '../../server/src/file-actions-by-path.test-helper.ts';
import { folderListingPath, leafNameOf } from './files-listing.test-helper.ts';
import {
  type LocalFolderHost,
  type LocalFolderHostOptions,
  startLocalFolderHost,
} from './local-folder.ts';
import { BRAIN_DATABASE_FILE } from './named-brain-metadata.ts';
import {
  type DocumentWriteBody,
  type DocumentWriteInit,
  writeDocumentAt,
} from './write-document.test-helper.ts';

export interface FolderHostSandbox {
  readonly root: string;
  readonly folder: string;
  readonly home: string;
  write(relPath: string, text: string): Promise<string>;
  start(options?: Partial<LocalFolderHostOptions>): Promise<LocalFolderHost>;
  close(): Promise<void>;
}

export const FOLDER_HOST_CONFIG = '';

export async function makeFolderHostSandbox(
  files: Readonly<Record<string, string>> = {},
  prefix = 'ok-folder-host-rig-',
): Promise<FolderHostSandbox> {
  const root = await realpath(await mkdtemp(join(tmpdir(), prefix)));
  await writeFile(join(root, LOCAL_HOST_SANDBOX_MARKER), '');
  const folder = join(root, 'notes');
  const home = join(root, 'home');
  await mkdir(join(folder, '.openknowledge'), { recursive: true });
  await mkdir(home, { recursive: true });
  await writeFile(join(folder, '.openknowledge', 'config.yml'), FOLDER_HOST_CONFIG);
  const write = async (relPath: string, text: string) => {
    const path = join(folder, relPath);
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, text);
    return path;
  };
  for (const [relPath, text] of Object.entries(files)) await write(relPath, text);
  if (process.platform === 'linux') await changeAfterBirth(folder);
  const starts: Promise<LocalFolderHost>[] = [];
  return {
    root,
    folder,
    home,
    write,
    start(options = {}) {
      const starting = startLocalFolderHost({
        diagnosticsRecord: DEFAULT_DIAGNOSTICS_RECORD,
        contentDir: folder,
        stateRoot: join(root, 'state'),
        authorityRegistryPath: join(root, 'authority', 'registry.sqlite'),
        skillsHome: home,
        agentThreads: { globalDir: join(home, '.openknowledge') },
        idleShutdownMs: null,
        ...options,
      });
      starts.push(starting);
      return starting;
    },
    async close() {
      try {
        const started = await Promise.allSettled(starts.splice(0));
        for (const start of started.reverse())
          if (start.status === 'fulfilled') await start.value.close();
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    },
  };
}

export interface FolderHostRig extends FolderHostSandbox {
  readonly host: LocalFolderHost;
  readonly url: string;
  readonly port: number;
}

export async function bootFolderHostRig(
  files: Readonly<Record<string, string>> = {},
  options: Partial<LocalFolderHostOptions> = {},
): Promise<FolderHostRig> {
  const sandbox = await makeFolderHostSandbox(files);
  try {
    const host = await sandbox.start(options);
    return { ...sandbox, host, url: host.url, port: host.port };
  } catch (error) {
    await sandbox.close();
    throw error;
  }
}

interface VersionContributor {
  readonly userId: string | null;
  readonly actor: string | null;
}

interface WireContributor {
  readonly createdBy: { readonly id: string } | null;
  readonly actor: { readonly name: string } | null;
}

export interface DocumentHistory {
  readonly status: number;
  readonly versions: readonly {
    readonly version: string;
    readonly previousVersion: string | null;
    readonly startedAt: string;
    readonly endedAt: string;
    readonly contributors: readonly VersionContributor[];
  }[];
}

const HISTORY_SETTLE_BUDGET_MS = 10_000;

const SHARING_REFUSAL_BUDGET_MS = 10_000;

function isSharingRefusal(error: unknown): boolean {
  return (
    error instanceof Error &&
    'code' in error &&
    (error.code === 'EPERM' || error.code === 'EBUSY' || error.code === 'EACCES')
  );
}

export async function changeFolderOnDisk(
  operation: (() => void) | readonly (() => void)[],
  { platform = process.platform }: { readonly platform?: NodeJS.Platform } = {},
): Promise<void> {
  const steps = typeof operation === 'function' ? [operation] : operation;
  const started = performance.now();
  let attempts = 0;
  let done = 0;
  for (;;) {
    attempts += 1;
    try {
      for (const step of steps.slice(done)) {
        step();
        done += 1;
      }
      return;
    } catch (error) {
      if (platform !== 'win32' || !isSharingRefusal(error)) throw error;
      const waitedMs = performance.now() - started;
      if (waitedMs >= SHARING_REFUSAL_BUDGET_MS)
        throw new Error(
          `Windows refused the folder change on all ${attempts} attempts over ${Math.round(waitedMs)} ms`,
          { cause: error },
        );
    }
    await setImmediate();
  }
}

export async function documentHistory(
  host: LocalFolderHost,
  path: string,
): Promise<DocumentHistory> {
  if (!(await host.settleProjection(HISTORY_SETTLE_BUDGET_MS)))
    throw new Error(
      `The projection did not settle within ${HISTORY_SETTLE_BUDGET_MS} ms, so the history of ${path} was not observed`,
    );
  const metadata = await documentMetadata(host, path);
  if (metadata.docId === undefined) return { status: metadata.status, versions: [] };
  return settledHistoryById(host, metadata.docId);
}

export async function documentHistoryById(
  host: LocalFolderHost,
  documentId: string,
): Promise<DocumentHistory> {
  if (!(await host.settleProjection(HISTORY_SETTLE_BUDGET_MS)))
    throw new Error(
      `The projection did not settle within ${HISTORY_SETTLE_BUDGET_MS} ms, so the history of ${documentId} was not observed`,
    );
  return settledHistoryById(host, documentId);
}

export async function settledHistoryById(
  host: LocalFolderHost,
  documentId: string,
): Promise<DocumentHistory> {
  const response = await fetch(
    `${host.url}/v1/brains/local/documents/${encodeURIComponent(documentId)}/versions?limit=100`,
    { headers: { 'openknowledge-connection-type': 'cli' } },
  );
  if (response.status !== 200) return { status: response.status, versions: [] };
  const { items } = (await response.json()) as {
    items: (Omit<DocumentHistory['versions'][number], 'contributors'> & {
      contributors: WireContributor[];
    })[];
  };
  return {
    status: response.status,
    versions: items.map(({ version, previousVersion, startedAt, endedAt, contributors }) => ({
      version,
      previousVersion,
      startedAt,
      endedAt,
      contributors: contributors.map(({ createdBy, actor }) => ({
        userId: createdBy?.id ?? null,
        actor: actor?.name ?? null,
      })),
    })),
  };
}

async function documentMetadata(
  host: LocalFolderHost,
  path: string,
): Promise<{ readonly status: number; readonly docId?: string }> {
  const response = await fetch(
    `${host.url}/v1/brains/local/documents/lookup?${new URLSearchParams({ path })}`,
    { headers: { 'openknowledge-connection-type': 'cli' } },
  );
  if (response.status !== 200) return { status: response.status };
  const { id } = (await response.json()) as { id: string };
  return { status: response.status, docId: id };
}

export async function documentIdOf(host: LocalFolderHost, path: string): Promise<string> {
  const { status, docId } = await documentMetadata(host, path);
  if (docId === undefined) throw new Error(`${path} has no live document (status ${status})`);
  return docId;
}

export async function newestVersion(host: LocalFolderHost, path: string): Promise<string> {
  const { status, versions } = await documentHistory(host, path);
  const [newest] = versions;
  if (newest === undefined) throw new Error(`${path} lists no version (status ${status})`);
  return newest.version;
}

export function filesIn(folder: string): string[] {
  return readdirSync(folder).filter(isUnhiddenOrPublicationArtifact).sort();
}

export function fileActions(host: LocalFolderHost) {
  return fileActionsByPath((method, path, body) => call(host, method, path, body));
}

export async function movePage(
  host: LocalFolderHost,
  fromPath: string,
  toPath: string,
): Promise<number> {
  return (await fileActions(host).move({ kind: 'file', fromPath, toPath })).status;
}

export async function deletePage(host: LocalFolderHost, path: string): Promise<number> {
  return (await fileActions(host).delete({ kind: 'file', path })).status;
}

export async function renamePage(host: LocalFolderHost, fromPath: string, toPath: string) {
  const moved = await fileActions(host).move({ kind: 'file', fromPath, toPath });
  expect(moved.status, JSON.stringify(moved.body)).toBe(200);
}

export async function livePageNames(host: LocalFolderHost): Promise<string[]> {
  const { rows } = await host.localBrain.project.db.query<{ name: string }>(
    'SELECT name FROM docs WHERE deleted_at IS NULL ORDER BY name',
    [],
  );
  return rows.map(({ name }) => name).sort();
}

const UNSETTLED_OBLIGATIONS =
  'SELECT rel_path, deleted FROM local_projection_obligations WHERE settled_at IS NULL AND superseded_by IS NULL';
const PUBLICATIONS_IN_FLIGHT =
  "SELECT count(*) AS count FROM pending_op WHERE op_id = 'ok:publication:v1'";

function obligationNames(rows: readonly { rel_path: string; deleted: number }[]): string[] {
  return rows.map(({ rel_path, deleted }) => (deleted === 0 ? rel_path : `${rel_path} deleted`));
}

export async function unsettledObligations(host: LocalFolderHost): Promise<string[]> {
  const { rows } = await host.localBrain.project.db.query<{ rel_path: string; deleted: number }>(
    UNSETTLED_OBLIGATIONS,
    [],
  );
  return obligationNames(rows);
}

export async function openState(host: LocalFolderHost) {
  const db = host.localBrain.project.db;
  const conflicts = await db.query<{ reason: string }>(
    'SELECT reason FROM conflict_record WHERE resolved_at IS NULL',
    [],
  );
  const inFlight = await db.query<{ count: number }>(PUBLICATIONS_IN_FLIGHT, []);
  return {
    conflicts: conflicts.rows.map(({ reason }) => reason),
    publicationsInFlight: Number(inFlight.rows[0]?.count),
  };
}

export function settledOrRefusal(host: LocalFolderHost): Promise<string> {
  return host.localBrain.files
    .withFilesSettled(async () => 'ran')
    .catch((error: unknown) => (error instanceof Error ? error.message : String(error)));
}

export async function stopLikeACrash(
  sandbox: FolderHostSandbox,
  host: LocalFolderHost,
  atTheStop: string,
): Promise<string> {
  const database = join(
    sandbox.root,
    'state',
    'brains',
    host.localBrain.project.projectId,
    BRAIN_DATABASE_FILE,
  );
  await host.close();
  copyFileSync(atTheStop, database);
  rmSync(`${database}-wal`, { force: true });
  rmSync(`${database}-shm`, { force: true });
  return database;
}

export async function stoppedSaveIn(database: string) {
  const db = openNodeSqliteDb(database, { fileMustExist: true });
  try {
    const inFlight = await db.query<{ count: number }>(PUBLICATIONS_IN_FLIGHT, []);
    const unsettled = await db.query<{ rel_path: string; deleted: number }>(
      UNSETTLED_OBLIGATIONS,
      [],
    );
    return {
      publicationsInFlight: Number(inFlight.rows[0]?.count),
      unsettled: obligationNames(unsettled.rows).sort(),
    };
  } finally {
    db.close();
  }
}

export async function fileIdAt(
  host: LocalFolderHost,
  kind: 'document' | 'asset' | 'folder' | 'symlink',
  path: string,
): Promise<string> {
  const response = await fetch(
    `${host.url}/v1/brains/local/files?${new URLSearchParams({ recursive: 'true', limit: '5000', kind })}`,
    { headers: { 'openknowledge-connection-type': 'cli' } },
  );
  expect(response.status).toBe(200);
  const { items } = (await response.json()) as {
    readonly items: readonly { readonly id: string; readonly path: string }[];
  };
  const found = items.find((item) => item.path === path);
  if (found === undefined) throw new Error(`no ${kind} is listed at ${path}`);
  return found.id;
}

export async function call(host: LocalFolderHost, method: string, path: string, body?: unknown) {
  const response = await fetch(`${host.url}/v1/brains/local/${path}`, {
    method,
    headers: { 'content-type': 'application/json', 'openknowledge-connection-type': 'cli' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await response.text();
  return { status: response.status, body: text.length === 0 ? undefined : JSON.parse(text) };
}

export async function deleteSkillAt(host: LocalFolderHost, name: string, folder: string) {
  const found = await call(host, 'GET', `folders/lookup?${new URLSearchParams({ path: folder })}`);
  if (found.status !== 200) throw new Error(`folder ${folder}: ${JSON.stringify(found.body)}`);
  return call(host, 'DELETE', `skills/${name}?${new URLSearchParams({ folderId: found.body.id })}`);
}

export async function writeAt(
  host: LocalFolderHost,
  path: string,
  body: DocumentWriteBody,
  init?: DocumentWriteInit,
) {
  const response = await writeDocumentAt(`${host.url}/v1/brains/local`, path, body, init);
  const text = await response.text();
  return { status: response.status, body: text.length === 0 ? undefined : JSON.parse(text) };
}

export async function writeAsAgent(host: LocalFolderHost, documentPath: string, content: string) {
  const response = await writeDocumentAt(`${host.url}/v1/brains/local`, `${documentPath}.md`, {
    content,
    mode: 'replace',
  });
  const body = await response.json();
  expect(response.status, JSON.stringify(body)).toBe(200);
  return { outcome: body.outcome, saved: body.saved };
}

export async function documentContent(
  host: LocalFolderHost,
  documentPath: string,
): Promise<string> {
  const { status, body } = await call(
    host,
    'GET',
    `documents/content?${new URLSearchParams({ path: `${documentPath}.md` })}`,
  );
  expect(status).toBe(200);
  return body.content;
}

export async function moveFolder(host: LocalFolderHost, fromPath: string, toPath: string) {
  const { status, body } = await fileActions(host).move({ kind: 'folder', fromPath, toPath });
  expect(status, JSON.stringify(body)).toBe(200);
}

export async function rootFolders(host: LocalFolderHost): Promise<readonly string[]> {
  const root = await call(host, 'GET', folderListingPath(''));
  expect(root.status).toBe(200);
  return FilePageSchema.parse(root.body)
    .items.filter((item) => item.kind === 'folder')
    .map(leafNameOf)
    .sort();
}

export function listing(path: string): readonly string[] | 'absent' {
  return existsSync(path) ? readdirSync(path).sort() : 'absent';
}

export function onDisk(path: string): Promise<string | null> {
  return readFile(path, 'utf8').catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return null;
    throw error;
  });
}

export async function trashedPaths(host: LocalFolderHost): Promise<readonly string[]> {
  const { status, body } = await call(host, 'GET', 'trash');
  expect(status).toBe(200);
  return body.items.map((entry: { path: string }) => entry.path).sort();
}
