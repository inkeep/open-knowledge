import { createHash } from 'node:crypto';
import { createReadStream, existsSync, lstatSync } from 'node:fs';
import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { syncFileAndParents } from '@inkeep/openknowledge-native-config';
import {
  tracedCopyFile,
  tracedFlush,
  tracedMkdir,
  tracedRename,
  tracedRm,
  tracedWriteFile,
} from '@inkeep/openknowledge-server/fs-traced';
import { getDaemonLogger } from './logger.ts';

const MANIFEST = 'manifest.json';

export const BACKUP_DIRECTORY_NAME = /^\d{4}-\d\d-\d\dT\d\d-\d\d-\d\d\.\d{3}Z$/;

export class BackupRefusedError extends Error {
  readonly problem: 'special-file' | 'copy-differs';
  readonly path: string;

  constructor(problem: BackupRefusedError['problem'], path: string) {
    super(
      problem === 'special-file'
        ? `${path} is a link or a special file, which a backup cannot hold`
        : `the copy of ${path} does not match the original`,
    );
    this.name = 'BackupRefusedError';
    this.problem = problem;
    this.path = path;
  }
}

export interface VerifiedBackupRequest {
  readonly storage: string;
  readonly directory: string;
  readonly partialName: string;
  readonly leavesOut: (name: string) => boolean;
  readonly sameSource: (recordedManifest: unknown) => boolean;
  readonly manifest: (timestamp: string) => object;
}

export interface VerifiedBackup {
  readonly path: string;
  readonly reused: boolean;
}

export async function fileDigest(path: string): Promise<string> {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  return hash.digest('hex');
}

async function storageDigest(
  directory: string,
  {
    copyTo,
    leavesOut = () => false,
  }: { readonly copyTo?: string; readonly leavesOut?: (name: string) => boolean } = {},
): Promise<string> {
  const hash = createHash('sha256');
  if (copyTo) await tracedMkdir(copyTo, { mode: 0o700 });
  const entries = await readdir(directory, { withFileTypes: true });
  for (const entry of entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))) {
    if (leavesOut(entry.name)) continue;
    const path = join(directory, entry.name);
    const target = copyTo && join(copyTo, entry.name);
    hash.update(JSON.stringify([entry.name, entry.isDirectory()]));
    if (entry.isDirectory()) {
      hash.update(await storageDigest(path, target === undefined ? {} : { copyTo: target }));
    } else {
      if (!entry.isFile()) throw new BackupRefusedError('special-file', path);
      if (target) {
        await tracedCopyFile(path, target);
        await tracedFlush(target, async () => syncFileAndParents(target));
      }
      hash.update(await fileDigest(path));
    }
  }
  return hash.digest('hex');
}

async function recordedManifest(backup: string): Promise<unknown> {
  const path = join(backup, MANIFEST);
  if (lstatSync(path, { throwIfNoEntry: false })?.isFile() !== true) return undefined;
  const body = await readFile(path, 'utf8');
  try {
    return JSON.parse(body);
  } catch (error) {
    if (error instanceof SyntaxError) return undefined;
    throw error;
  }
}

export async function newestBackup(
  directory: string,
  sameSource: VerifiedBackupRequest['sameSource'],
): Promise<string | undefined> {
  const newestFirst = (await readdir(directory, { withFileTypes: true }))
    .filter((entry) => entry.isDirectory() && BACKUP_DIRECTORY_NAME.test(entry.name))
    .map((entry) => join(directory, entry.name))
    .sort()
    .reverse();
  for (const backup of newestFirst) if (sameSource(await recordedManifest(backup))) return backup;
  return undefined;
}

async function identicalBackup({
  storage,
  directory,
  leavesOut,
  sameSource,
}: VerifiedBackupRequest): Promise<string | undefined> {
  const backup = await newestBackup(directory, sameSource);
  if (backup === undefined) return undefined;
  return (await storageDigest(storage, { leavesOut })) ===
    (await storageDigest(backup, { leavesOut: (name) => name === MANIFEST }))
    ? backup
    : undefined;
}

async function removePartial(partial: string): Promise<void> {
  try {
    await tracedRm(partial, { recursive: true, force: true });
  } catch (error) {
    getDaemonLogger('verified-backup').warn(
      { err: error, outcome: 'partial-backup-kept', path: partial },
      'Could not remove an unfinished backup; the next backup of the same storage removes it',
    );
  }
}

async function publishAt(time: Date, partial: string, directory: string): Promise<string> {
  const path = join(directory, time.toISOString().replaceAll(':', '-'));
  try {
    await tracedRename(partial, path);
    return path;
  } catch (error) {
    if (!existsSync(path)) throw error;
    return publishAt(new Date(time.getTime() + 1), partial, directory);
  }
}

export async function keepVerifiedBackup(request: VerifiedBackupRequest): Promise<VerifiedBackup> {
  const { storage, directory, partialName, leavesOut, manifest } = request;
  const partial = join(directory, partialName);
  await tracedRm(partial, { recursive: true, force: true });
  const identical = await identicalBackup(request);
  if (identical !== undefined) return { path: identical, reused: true };
  const startedAt = new Date();
  let path: string;
  try {
    const expected = await storageDigest(storage, { copyTo: partial, leavesOut });
    if ((await storageDigest(partial)) !== expected)
      throw new BackupRefusedError('copy-differs', storage);
    await tracedWriteFile(
      join(partial, MANIFEST),
      `${JSON.stringify(manifest(startedAt.toISOString()), null, 2)}\n`,
      { flag: 'wx', mode: 0o600, flush: true },
    );
    path = await publishAt(startedAt, partial, directory);
  } catch (error) {
    await removePartial(partial);
    throw error;
  }
  const published = join(path, MANIFEST);
  await tracedFlush(published, async () => syncFileAndParents(published));
  return { path, reused: false };
}
