import { resolve } from 'node:path';
import { Command } from 'commander';
import type { GatewayStart } from '../../background-host/host/gateway-client.ts';
import { cloudCommandAction } from '../../commands/command-error.ts';
import { inheritedBrainOptionValue } from '../brain-option.ts';
import type { AgentEnvironment } from '../identity.ts';
import { interruptExitCode, watchInterrupts } from '../interrupts.ts';
import type { BrainIo } from '../output.ts';
import { EXIT } from './exit-codes.ts';

const SETTLED_EXITS: ReadonlySet<number> = new Set([EXIT.ok, EXIT.failed]);

export function cloudUploadCommand(deps: {
  readonly home: string;
  readonly cwd: string;
  readonly io: BrainIo;
  readonly env: AgentEnvironment;
  readonly start?: () => Promise<GatewayStart>;
}): Command {
  return new Command('upload')
    .description(
      'Upload any local file, up to the per-file upload limit (100 MiB by default), to a Cloud brain and print its path; a .md or .mdx file becomes a page, and a code, config, text or diagram file a text document. Run upload --help for its options.',
    )
    .helpOption(false)
    .allowUnknownOption()
    .allowExcessArguments()
    .argument('[args...]')
    .action((args: string[], _options: unknown, command: Command) =>
      cloudCommandAction(deps.io, async () => {
        const { runCloudUpload } = await import('../../commands/upload.ts');
        const interrupts = await watchInterrupts();
        try {
          const code = await runCloudUpload(args, {
            home: deps.home,
            cwd: resolve(deps.cwd, command.parent?.opts<{ cwd?: string }>().cwd ?? '.'),
            brain: inheritedBrainOptionValue(command),
            fetch,
            env: deps.env,
            io: {
              out: (text) => deps.io.out(`${text}\n`),
              err: (text) => deps.io.err(`${text}\n`),
            },
            signal: interrupts.signal,
            ...(deps.start === undefined ? {} : { start: deps.start }),
          });
          const received = interrupts.received();
          return received === undefined || SETTLED_EXITS.has(code)
            ? code
            : interruptExitCode(received);
        } finally {
          interrupts.release();
        }
      }),
    );
}
