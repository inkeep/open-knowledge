import { lstat, readdir, readFile } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import type { BrainDb as ProjectDb } from '@inkeep/openknowledge-sqlite-storage/db/contract';
import type { PageText } from './cloud-database.ts';
import type { PageFileObservation, PageFileOnDisk } from './cloud-waiting.ts';

function errorCode(error: unknown): string | undefined {
  return (error as NodeJS.ErrnoException).code;
}

async function namesIn(
  listings: Map<string, Promise<ReadonlySet<string>>>,
  dir: string,
): Promise<ReadonlySet<string>> {
  let names = listings.get(dir);
  if (names === undefined) {
    names = readdir(dir).then((entries) => new Set(entries.map((name) => name.normalize('NFC'))));
    listings.set(dir, names);
  }
  return names;
}

async function onDiskAt(
  path: string,
  syncedBytes: Uint8Array | undefined,
  listings: Map<string, Promise<ReadonlySet<string>>>,
): Promise<PageFileOnDisk> {
  let stat: Awaited<ReturnType<typeof lstat>>;
  try {
    stat = await lstat(path);
  } catch (error) {
    const code = errorCode(error);
    return code === 'ENOENT' || code === 'ENOTDIR' ? { kind: 'missing' } : { kind: 'unavailable' };
  }
  if (stat.isSymbolicLink()) return { kind: 'symlink' };
  if (!stat.isFile()) return { kind: 'other' };
  let bytes: Uint8Array;
  try {
    if (!(await namesIn(listings, dirname(path))).has(basename(path).normalize('NFC')))
      return { kind: 'misspelled' };
    bytes = new Uint8Array(await readFile(path));
  } catch {
    return { kind: 'unreadable' };
  }
  let text: string | null;
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    text = null;
  }
  return {
    kind: 'file',
    bytes,
    text,
    holdsSyncedBytes: syncedBytes !== undefined && Buffer.from(syncedBytes).equals(bytes),
  };
}

export async function observePageFiles(
  db: ProjectDb,
  folder: string,
  workspaceId: string | null,
  mapped: ReadonlyMap<string, string>,
  pages: readonly PageText[],
): Promise<PageFileObservation[]> {
  const synced = new Map(
    workspaceId === null
      ? []
      : (
          await db.query<{ doc_id: string; base_bytes: Uint8Array }>(
            'SELECT doc_id, base_bytes FROM base_content WHERE workspace_id = ?',
            [workspaceId],
          )
        ).rows.map((row) => [row.doc_id, row.base_bytes]),
  );
  const listings = new Map<string, Promise<ReadonlySet<string>>>();
  const observed: PageFileObservation[] = [];
  for (const { document: doc, source } of pages) {
    const mappedPath = mapped.get(doc.docId);
    const atMapping =
      mappedPath !== undefined && mappedPath.normalize('NFC') === doc.path.normalize('NFC');
    const path = atMapping ? mappedPath : doc.path;
    observed.push({
      docId: doc.docId,
      path,
      mapped: atMapping,
      brainText: source,
      onDisk: await onDiskAt(
        join(folder, path),
        atMapping ? synced.get(doc.docId) : undefined,
        listings,
      ),
    });
  }
  return observed;
}

export async function fileMayBeAt(folder: string, relPath: string): Promise<boolean> {
  try {
    return (await lstat(join(folder, relPath))).isFile();
  } catch (error) {
    const code = errorCode(error);
    return code !== 'ENOENT' && code !== 'ENOTDIR';
  }
}
