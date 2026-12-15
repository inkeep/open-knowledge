import { Command } from 'commander';
import { adoptSystemCrashReporter } from '../native/system-crash-reporter.ts';
import { cloudMcpProxyCommand } from './mcp-cloud-proxy.ts';

async function recordStartFailure(startId: string, failure: unknown): Promise<void> {
  try {
    const [
      { DESKTOP_PRODUCTS, resolveDesktopProductName },
      { backgroundHostPaths, writeStartFailure },
    ] = await Promise.all([
      import('@inkeep/openknowledge-core'),
      import('@inkeep/openknowledge-core/server'),
    ]);
    writeStartFailure(
      backgroundHostPaths(DESKTOP_PRODUCTS[resolveDesktopProductName()]),
      startId,
      failure instanceof Error ? failure.message : String(failure),
    );
  } catch (error) {
    process.stderr.write(
      `[openknowledge] the failed start could not be recorded for its starter: ${error instanceof Error ? error.message : String(error)}\n`,
    );
  }
}

export function hostCommand(): Command {
  const command = new Command('host')
    .description('Run the background process for this channel.')
    .option('--host-kind <kind>', 'app or cli', 'cli')
    .option('--trigger <trigger>', 'login, app, pipe, cli, menu, user or update', 'cli')
    .option('--port <port>', 'gateway port (defaults to the channel port)')
    .option('--start-id <id>', 'the start this process answers if its boot fails')
    .action(
      async (opts: { hostKind: string; trigger: string; port?: string; startId?: string }) => {
        try {
          await adoptSystemCrashReporter();
          const [{ HOST_TRIGGERS }, { runBackgroundHost }] = await Promise.all([
            import('@inkeep/openknowledge-core/server'),
            import('../background-host/host/run-host.ts'),
          ]);
          const host = await runBackgroundHost({
            kind: opts.hostKind === 'app' ? 'app' : 'cli',
            trigger: HOST_TRIGGERS.find((value) => value === opts.trigger) ?? 'cli',
            ...(opts.port !== undefined ? { port: Number(opts.port) } : {}),
            ...(opts.startId !== undefined ? { startId: opts.startId } : {}),
            exitProcess: true,
          });
          if (typeof host === 'string') process.exit(0);
        } catch (error) {
          if (opts.startId !== undefined) await recordStartFailure(opts.startId, error);
          throw error;
        }
      },
    );
  command.addCommand(
    new Command('folder-sync').option('--ok-cloud-host-child <pid>').action(async () => {
      const { childProcessParentPort, runFolderHostProcess } = await import(
        '@inkeep/openknowledge-daemon/bindings'
      );
      runFolderHostProcess(childProcessParentPort());
    }),
    { hidden: true },
  );
  command.addCommand(cloudMcpProxyCommand(), { hidden: true });
  return command;
}
