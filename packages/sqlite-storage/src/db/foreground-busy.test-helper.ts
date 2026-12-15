import { join } from 'node:path';
import { applyLocalBrainMigrations } from './migrate.ts';
import { openNodeSqliteDb } from './open.ts';

const [mode, directory] = process.argv.slice(2);
if (!directory || !['migration', 'write', 'timeout'].includes(mode ?? '')) {
  throw new Error('A foreground busy scenario and fixture directory are required');
}
const file = join(directory, 'project.sqlite');
let retries = 0;
const holder = openNodeSqliteDb(file);
const subject = openNodeSqliteDb(file, { onBusyRetry: () => retries++ });
if (mode === 'write') await subject.query('CREATE TABLE foreground_write (value INTEGER)');

await new Promise<void>((resolve) => process.once('beforeExit', () => resolve()));
await holder.query('BEGIN IMMEDIATE');
const release =
  mode === 'timeout' ? undefined : setTimeout(() => void holder.query('ROLLBACK'), 250);
release?.unref();
try {
  if (mode === 'migration') {
    await applyLocalBrainMigrations(subject);
  } else if (mode === 'write') {
    await subject.query('INSERT INTO foreground_write VALUES (42)');
    const rows = await subject.query<{ value: number }>('SELECT value FROM foreground_write');
    if (rows.rows[0]?.value !== 42) throw new Error('The foreground write did not land');
  } else {
    try {
      await subject.transaction(() => undefined, { beginTimeoutMs: 120 });
      throw new Error('A lock held past its original deadline was accepted');
    } catch (error) {
      if (!(error instanceof Error) || !error.message.includes('within 120ms')) throw error;
    }
  }
  if (retries === 0) throw new Error('The foreground operation never encountered the real lock');
  console.log(JSON.stringify({ completed: mode, retries }));
} finally {
  if (release !== undefined) clearTimeout(release);
  holder.close();
  subject.close();
}
