import { once } from 'node:events';
import { existsSync, writeSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { CustodyStore } from './custody-store.ts';
import type { DaemonLogger } from './logger.ts';

const SILENT: DaemonLogger = { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} };

const [path = '', waitBefore = '', release = ''] = process.argv.slice(2);
const parent = process.ppid;
const pause = new Int32Array(new SharedArrayBuffer(4));

function waitForRelease(): void {
  writeSync(1, 'waiting');
  while (!existsSync(release)) {
    if (process.ppid !== parent) process.exit(1);
    Atomics.wait(pause, 0, 0, 10);
  }
}

if (waitBefore !== '') {
  const exec = DatabaseSync.prototype.exec;
  let waited = false;
  DatabaseSync.prototype.exec = function (sql) {
    if (!waited && this.location() !== null && sql === waitBefore) {
      waited = true;
      waitForRelease();
    }
    exec.call(this, sql);
  };
}

writeSync(1, 'ready');
await once(process.stdin, 'data');
process.stdin.destroy();
CustodyStore.open(path, { logger: SILENT }).close();
