import { randomUUID } from 'node:crypto';
import {
  acquireServerAuthority,
  acquireServerLock,
  markServerLockDraining,
  resolveLockDir,
  snapshotServerContentScope,
} from '@inkeep/openknowledge-server';

const [, , folder] = process.argv;

if (!folder || !process.send) {
  process.stderr.write(
    'authority-holder-worker: usage: fork(authority-holder-worker.ts, [folder]) with an IPC channel\n',
  );
  process.exit(64);
}

acquireServerAuthority({
  scope: snapshotServerContentScope(folder),
  projectDir: folder,
  serverInstanceId: randomUUID(),
});

process.on('message', (message) => {
  if (message !== 'drain') return;
  const lockDir = resolveLockDir(folder);
  acquireServerLock(lockDir, { port: 0, worktreeRoot: folder, kind: 'interactive' });
  markServerLockDraining(lockDir);
  process.send?.('draining');
});

process.send('held');

const keepAlive = setInterval(() => {}, 1 << 30);
process.on('exit', () => clearInterval(keepAlive));
