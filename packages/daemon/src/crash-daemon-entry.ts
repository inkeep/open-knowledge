import { runCli } from './cli.ts';
import { createDaemonLogger } from './logger.ts';

async function main(): Promise<void> {
  const prefix = process.env.OK_DAEMON_DOC_PREFIX;
  if (prefix?.startsWith('storm-') && process.env.OK_DAEMON_STORM_DIAGNOSTICS === prefix) {
    const { installStormChildObservation } = await import('./crash-storm-child.test-helper.ts');
    installStormChildObservation();
  }
  const { code, daemon } = await runCli(process.argv.slice(2), {
    logger: createDaemonLogger('crash-daemon', { level: 'silent' }),
    legacyOperations: true,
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
