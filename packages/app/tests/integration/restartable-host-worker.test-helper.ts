import { writeFileSync } from 'node:fs';
import type { RestartWorkerMessage } from './restartable-server.test-helper.ts';

type LocalFolderHost = Awaited<
  ReturnType<
    typeof import('@inkeep/openknowledge-node-sqlite-host/local-folder').startLocalFolderHost
  >
>;

let booting: Promise<LocalFolderHost> | undefined;
let stopping: Promise<void> | undefined;

let shutdownTraceFd: 4 | undefined;
function writeShutdownTrace(record: () => Record<string, unknown>): void {
  if (shutdownTraceFd === undefined) return;
  try {
    writeFileSync(shutdownTraceFd, `${JSON.stringify(record())}\n`);
  } catch (error) {
    console.error(JSON.stringify({ pid: process.pid, shutdownTraceError: String(error) }));
  }
}
function recordShutdown(
  event: 'stop-started' | 'close-started' | 'close-finished' | 'before-exit' | 'exited',
  code?: number,
): void {
  writeShutdownTrace(() => ({
    pid: process.pid,
    event,
    atNs: process.hrtime.bigint().toString(),
    code,
  }));
}
function stop(code: number): Promise<void> {
  stopping ??= (async () => {
    recordShutdown('stop-started');
    const started = performance.now();
    let phase: 'boot' | 'host.close' | 'exit' = 'boot';
    const report = (): void => {
      const resources: Record<string, number> = {};
      for (const kind of process.getActiveResourcesInfo()) {
        resources[kind] = (resources[kind] ?? 0) + 1;
      }
      console.error(
        JSON.stringify({
          pid: process.pid,
          phase,
          elapsedMs: Math.round(performance.now() - started),
          resources,
        }),
      );
    };
    setInterval(report, 1_000).unref();
    try {
      report();
      const host = await booting;
      phase = 'host.close';
      report();
      if (host !== undefined) recordShutdown('close-started');
      await host?.close();
      if (host !== undefined) recordShutdown('close-finished');
    } catch (error) {
      code = 1;
      if (process.connected) process.send?.({ status: 'error', message: String(error) });
      else process.stderr.write(`${String(error)}\n`);
    } finally {
      phase = 'exit';
      recordShutdown('before-exit', code);
      process.once('exit', (exitCode) => recordShutdown('exited', exitCode));
      process.exitCode = code;
      if (process.connected) process.disconnect();
    }
  })();
  return stopping;
}

process.once('disconnect', () => {
  void stop(1);
});

const {
  startLocalFolderHost,
}: typeof import('@inkeep/openknowledge-node-sqlite-host/local-folder') = await import(
  process.env.OK_TEST_RESTART_HOST_MODULE ?? '@inkeep/openknowledge-node-sqlite-host/local-folder'
);

process.once(
  'message',
  async ({
    shutdownTraceFd: receivedTraceFd,
    waitForFirstOpen,
    ...options
  }: RestartWorkerMessage) => {
    shutdownTraceFd = receivedTraceFd === 4 ? 4 : undefined;
    try {
      const onCloseStep: NonNullable<Parameters<typeof startLocalFolderHost>[0]['onCloseStep']> = (
        event,
      ) => {
        writeShutdownTrace(() => ({
          pid: process.pid,
          event: 'close-step',
          step: event.step,
          phase: event.phase,
          atNs: event.atNs,
          ...(event.phase === 'failure' ? { error: String(event.error) } : {}),
        }));
      };
      booting = startLocalFolderHost({ ...options, onCloseStep });
      const host = await booting;
      if (waitForFirstOpen) await host.opening;
      if (!process.connected) {
        await stop(1);
        return;
      }
      process.on('message', async (command) => {
        if (command !== 'shutdown') return;
        await stop(0);
      });
      process.send?.({
        status: 'ready',
        port: host.port,
        pid: process.pid,
        serverInstanceId: host.serverInstanceId,
        lockDir: host.lockDir,
        url: host.url,
      });
    } catch (error) {
      if (process.connected) process.send?.({ status: 'error', message: String(error) });
      await stop(1);
    }
  },
);
