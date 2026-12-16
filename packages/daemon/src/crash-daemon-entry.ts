import { runCli } from './cli.ts';
import { createDaemonLogger } from './logger.ts';
import { createAuthenticatedTransport } from './transport.ts';

async function main(): Promise<void> {
  const prefix = process.env.OK_DAEMON_DOC_PREFIX;
  if (prefix?.startsWith('storm-') && process.env.OK_DAEMON_STORM_DIAGNOSTICS === prefix) {
    const { installStormChildObservation } = await import('./crash-storm-child.test-helper.ts');
    installStormChildObservation();
  }
  const holdPath = process.env.OK_CRASH_DAEMON_HOLD_PATH;
  const holdMarker = process.env.OK_CRASH_DAEMON_HOLD_MARKER;
  if (holdPath !== undefined && holdMarker !== undefined) {
    const { installPushHold } = await import('./crash-push-hold.test-helper.ts');
    installPushHold({ relPath: holdPath, marker: holdMarker });
  }
  const headers = JSON.parse(process.env.OK_CRASH_DAEMON_HEADERS ?? '{}') as Record<string, string>;
  const { code, daemon } = await runCli(process.argv.slice(2), {
    logger: createDaemonLogger('crash-daemon', { level: 'silent' }),
    desktopTransport: async (serverUrl, deps) =>
      createAuthenticatedTransport(
        serverUrl,
        async () => headers,
        globalThis.fetch,
        undefined,
        undefined,
        deps?.identity,
      ),
    ...(prefix !== undefined && { docFilter: (name: string) => name.startsWith(prefix) }),
  });
  if (daemon === undefined) {
    process.exit(code);
    return;
  }

  process.stdout.write('DAEMON_READY\n');

  setInterval(() => {
    if (process.ppid === 1) process.exit(0);
  }, 500).unref();

  const shutdown = (): void => {
    void daemon.stop().finally(() => process.exit(0));
  };
  process.once('SIGTERM', shutdown);
  process.once('SIGINT', shutdown);
}

void main();
