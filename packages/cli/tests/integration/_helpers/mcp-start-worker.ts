import { type ChildProcess, type Serializable, spawn } from 'node:child_process';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import { brainLockDir } from '@inkeep/openknowledge-core/brain-discovery';

function sendIpc(peer: Pick<NodeJS.Process, 'connected' | 'send'>, message: Serializable) {
  if (!peer.connected) return;
  peer.send?.(message, (error) => {
    if (error) console.error(error);
  });
}

if (process.argv[2] === 'start') {
  const exitBeforeStart = () => process.exit(0);
  if (!process.connected) exitBeforeStart();
  process.once('disconnect', exitBeforeStart);
  const start = once(process, 'message');
  sendIpc(process, 'waiting');
  await start;
  process.off('disconnect', exitBeforeStart);
  process.disconnect?.();
  process.argv = [
    process.execPath,
    fileURLToPath(new URL('../../../src/cli.ts', import.meta.url)),
    ...process.argv.slice(2),
    '--mode',
    'browser',
    '--no-open-browser',
  ];
  await import('../../../src/cli.ts');
} else {
  const brainRoot = process.argv[2];
  if (brainRoot === undefined) throw new Error('Missing test brain folder');
  let child: ChildProcess | undefined;
  const stop = () => {
    const server = child;
    if (!server || server.exitCode !== null || server.signalCode !== null) process.exit(0);
    server.once('exit', () => process.exit(0));
    server.kill('SIGTERM');
    setTimeout(() => {
      if (server.exitCode === null && server.signalCode === null) server.kill('SIGKILL');
    }, 5000).unref();
  };
  process.once('disconnect', () => {
    child?.ref();
    stop();
  });
  process.on('message', (message) => {
    if (message === 'start' && child) sendIpc(child, 'start');
    if (message === 'stop') stop();
  });
  sendIpc(process, { phase: 'loading resolver' });
  const { resolveFolderServerUrl } = await import('../../../src/mcp/brain/folder-server-url.ts');
  sendIpc(process, { phase: 'resolving folder' });
  const url = await resolveFolderServerUrl(
    {
      projectDir: brainRoot,
      lockDir: brainLockDir(brainRoot),
      timeoutMs: 60_000,
    },
    (command, args, options) => {
      child = spawn(command, [...process.execArgv, ...args], {
        ...options,
        detached: false,
        stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
      });
      sendIpc(process, { phase: 'server spawned', pid: child.pid });
      child.on('message', (message) => {
        if (message === 'waiting') sendIpc(process, { waiting: true, pid: child?.pid });
      });
      child.on('exit', (code, signal) => {
        sendIpc(process, { exited: true, code, signal: signal ?? undefined });
      });
      return child;
    },
  ).then(
    (endpoint) => ({ url: endpoint.url }),
    (error: unknown) => ({ error: String(error) }),
  );
  sendIpc(process, url);
}
