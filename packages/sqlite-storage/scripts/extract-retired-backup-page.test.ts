import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import { expect, onTestFinished, test, vi } from 'vitest';
import { preSquashLedger } from '../src/db/pre-squash-ledger.ts';
import { appendText, createSealDoc, openSealFixture } from '../src/doclog/seal.test-helper.ts';
import { extractBackupPage } from './extract-backup-page.mjs';

vi.mock('../src/db/migrations.generated.ts', () => ({
  migrations: [{ hash: 'squashed', folderMillis: 2000000000000, sql: [] }],
}));

vi.mock('../src/db/migrations-checkpoint.generated.ts', async (load) => {
  const { migrationsCheckpoint } =
    await load<typeof import('../src/db/migrations-checkpoint.generated.ts')>();
  return {
    migrationsCheckpoint: {
      statements: [
        ...migrationsCheckpoint.statements,
        'DELETE FROM __drizzle_migrations',
        "INSERT INTO __drizzle_migrations (hash, created_at) VALUES ('squashed', 2000000000000)",
      ],
    },
  };
});

async function retiredBackup(ledger: typeof preSquashLedger) {
  const root = await mkdtemp(join(tmpdir(), 'extract-retired-'));
  onTestFinished(() => rm(root, { recursive: true, force: true }));
  const backup = join(root, 'backup');
  await mkdir(backup);
  const fixture = await openSealFixture({ file: join(backup, 'project.sqlite') });
  try {
    const page = await createSealDoc(fixture, storedDocumentPath('draft.md'));
    onTestFinished(() => page.source.destroy());
    await appendText(fixture, page, ['Kept only in the old database']);
    await fixture.db.query('DELETE FROM __drizzle_migrations');
    for (const [createdAt, hash] of ledger)
      await fixture.db.query('INSERT INTO __drizzle_migrations (hash, created_at) VALUES (?, ?)', [
        hash,
        createdAt,
      ]);
  } finally {
    fixture.close();
  }
  return { backup, output: join(root, 'output') };
}

test('a build with the new migration history reads a page from a backup made before it', async () => {
  const { backup, output } = await retiredBackup(preSquashLedger);

  await extractBackupPage(backup, 'draft.md', output);

  expect(await readFile(join(output, 'recovered.md'), 'utf8')).toBe(
    'Kept only in the old database',
  );
});

test('a backup from partway through the old history names the checkout that can read it', async () => {
  const { backup, output } = await retiredBackup(preSquashLedger.slice(0, -1));

  await expect(extractBackupPage(backup, 'draft.md', output)).rejects.toThrow(
    `_journal.json lists ${preSquashLedger.at(-2)?.[0]}`,
  );
});
