import { Command, Option } from 'commander';
import { writeRetiredEnvVarWarnings } from '../mcp/shared/retired-env-warnings.ts';
import { failEarlyHandshake } from '../working-directory.ts';
import { retiredFlagMessage } from './previous-option-names.ts';

interface McpCommandOptions {
  readyCheck?: boolean;
  port?: string;
  brain?: string;
  brainId?: string;
  projectId?: string | true;
}

function refuseRetiredPins(opts: McpCommandOptions): void {
  if (opts.projectId !== undefined) throw new Error(retiredFlagMessage('project-id', 'brain-id'));
}

export function mcpCommand(): Command {
  const cmd = new Command('mcp')
    .description('Start the MCP stdio server for your OpenKnowledge brains')
    .option('-p, --port <port>', 'Proxy stdio to the brain running on this local port', undefined)
    .option(
      '--ready-check',
      'Report whether this installation can serve Cloud brain tools, without starting a server',
    )
    .option(
      '--brain <brain>',
      'With the brain tool surface, the brain a call uses when it names none',
    )
    .option('--brain-id <id>', 'With the brain tool surface, a brain id used as the default brain')
    .addOption(new Option('--project-id [id]').hideHelp())
    .addOption(new Option('--no-bundle-proxy').hideHelp())
    .action(async (opts: McpCommandOptions) => {
      try {
        refuseRetiredPins(opts);
        if (opts.readyCheck === true) {
          const { runMcpReadinessCheck } = await import('../mcp/brain/readiness.ts');
          process.exitCode = await runMcpReadinessCheck();
          return;
        }
        writeRetiredEnvVarWarnings(process.env, process.stderr);
        const startupCwd = process.cwd();
        const project = opts.brain;
        const projectId = opts.brainId;
        const { runBrainMcp } = await import('../mcp/brain/run.ts');
        await runBrainMcp({
          startupCwd,
          ...(opts.port !== undefined ? { port: opts.port } : {}),
          ...(project !== undefined ? { project } : {}),
          ...(projectId !== undefined ? { projectId } : {}),
        });
      } catch (err) {
        failEarlyHandshake(err);
        process.stderr.write(
          `MCP server failed to start: ${err instanceof Error ? err.message : String(err)}\n`,
        );
        process.exitCode = 1;
      }
    });

  return cmd;
}
