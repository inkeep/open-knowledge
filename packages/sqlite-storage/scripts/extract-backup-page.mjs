import { copyFile, mkdir, mkdtemp, readdir, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve, sep } from 'node:path';
import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import { isAdmissibleDocumentName } from '@inkeep/openknowledge-core/route-admit';
import { isSystemDoc } from '@inkeep/openknowledge-server/storage-runtime';
import { applyLocalBrainMigrations } from '../src/db/migrate.ts';
import { UnsupportedMigrationHistoryError } from '../src/db/migration-bundle.ts';
import { migrations } from '../src/db/migrations.generated.ts';
import { openNodeSqliteDb } from '../src/db/open.ts';
import { preSquashLedger } from '../src/db/pre-squash-ledger.ts';
import { inspectLocalRebuild } from '../src/local-store-inspector.ts';
import { createStoredHeadReader } from '../src/persistence/stored-head-read.ts';
import { docFileSuffix } from '../src/registry/catalog/names.ts';
import { createSqliteDocRegistry } from '../src/registry/registry.ts';

function otherCheckout(schemaVersion) {
  return `This checkout cannot read the backup's database. Use one whose packages/sqlite-storage/drizzle/meta/_journal.json lists ${schemaVersion}.`;
}

async function adoptNewHistory(db, schemaVersion) {
  if (schemaVersion !== preSquashLedger.at(-1)[0]) throw new Error(otherCheckout(schemaVersion));
  const [baseline] = migrations;
  await db.transaction((tx) => {
    tx.query('DELETE FROM __drizzle_migrations');
    tx.query('INSERT INTO __drizzle_migrations (hash, created_at) VALUES (?, ?)', [
      baseline.hash,
      baseline.folderMillis,
    ]);
  });
}

async function readPage(file, page) {
  const inspected = inspectLocalRebuild(file);
  const db = openNodeSqliteDb(file, { fileMustExist: true });
  try {
    if (inspected?.reason === 'migration-squash')
      await adoptNewHistory(db, inspected.schemaVersion);
    await applyLocalBrainMigrations(db);
    const { rows } = await db.query('SELECT brain_id FROM brains');
    if (rows.length !== 1) throw new Error('Expected one local brain in this backup.');
    const registry = await createSqliteDocRegistry({ db, brainId: rows[0].brain_id });
    const path = storedDocumentPath(page);
    const id = registry.idForPath(path);
    if (!id || registry.pathForId(id) !== path || isSystemDoc(path))
      throw new Error(`Page not found in this backup: ${page}`);
    const read = await createStoredHeadReader({ db, registry })(path);
    if (!read.ok) throw new Error(`Cannot read ${page} from the backup: ${read.reason}`);
    return read.content;
  } finally {
    db.close();
  }
}

export async function extractBackupPage(backup, page, destination) {
  if (
    !isAdmissibleDocumentName(page) ||
    page.split('/').some((part) => part === '' || part === '.') ||
    !docFileSuffix(page)
  )
    throw new Error('Use a relative Markdown path such as notes/draft.md.');
  const root = await realpath(backup);
  const output = resolve(destination);
  const parent = await realpath(dirname(output));
  if (parent === root || parent.startsWith(`${root}${sep}`))
    throw new Error('Choose a new directory outside the backup.');
  const scratch = await mkdtemp(join(tmpdir(), 'openknowledge-page-'));
  try {
    const source = join(root, 'project.sqlite');
    const file = join(scratch, 'project.sqlite');
    await copyFile(source, file);
    if ((await readdir(root)).includes('project.sqlite-wal'))
      await copyFile(`${source}-wal`, `${file}-wal`);
    const content = await readPage(file, page);
    await mkdir(output, { mode: 0o700 });
    const path = join(output, 'recovered.md');
    await writeFile(path, content, { flag: 'wx', mode: 0o600 });
    return path;
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}

if (import.meta.main) {
  try {
    if (process.argv.length !== 5)
      throw new Error(
        'Usage: extract-backup-page.mjs <backup-directory> <page.md> <new-directory>',
      );
    process.stdout.write(`${await extractBackupPage(...process.argv.slice(2))}\n`);
  } catch (error) {
    const message =
      error instanceof UnsupportedMigrationHistoryError
        ? otherCheckout("the schemaVersion in the backup's manifest.json")
        : error.message;
    process.stderr.write(`${message}\n`);
    process.exitCode = 1;
  }
}
