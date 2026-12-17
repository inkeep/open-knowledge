import { spawnSync } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';

const SQLITE_BUSY = 5;
const [, , task, ...args] = process.argv;
mkdirSync('.turbo', { recursive: true });
const lock = new DatabaseSync('.turbo/desktop-build.lock');
try {
  try {
    lock.exec('BEGIN EXCLUSIVE');
  } catch (error) {
    if (error.errcode !== SQLITE_BUSY) throw error;
    throw new Error(
      'Another Desktop task is using this checkout. Finish it before starting ' + task + '.',
      { cause: error },
    );
  }
  const result = spawnSync(process.execPath, ['--run', task, '--', ...args], { stdio: 'inherit' });
  if (result.error) throw result.error;
  if (result.signal) throw new Error(task + ' terminated by ' + result.signal);
  process.exitCode = result.status ?? 1;
} finally {
  lock.close();
}
