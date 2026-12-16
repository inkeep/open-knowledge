import { OPEN_KNOWLEDGE_DOCS_URL } from '@inkeep/openknowledge-core/constants/menu-labels';
import {
  type CommandToolDefinition,
  type CommandToolJsonSchema,
  cloudApiToolDefinitions,
  cloudApiToolJsonSchemas,
} from '@inkeep/openknowledge-server/brain-cloud-api-tools';
import type {
  CallToolResult,
  ForwardedToolCall,
} from '@inkeep/openknowledge-server/brain-forwarding';
import type { FederatedDeviceSettings } from '@inkeep/openknowledge-server/brain-mcp';
import {
  brainToolDefinitions,
  brainToolJsonSchemas,
} from '@inkeep/openknowledge-server/brain-tool-definitions';
import { Command, CommanderError, Option } from 'commander';
import { MAIN_ROOT_FLAGS, MAIN_ROOT_VALUE_OPTIONS } from '../../main-root-options.ts';
import type { OutputFormat } from '../../output-format.ts';
import { addBrainOption } from '../brain-option.ts';
import type { AgentEnvironment } from '../identity.ts';
import type { BrainIo } from '../output.ts';
import { brainCliProduct } from '../running-product.ts';
import { UsageError } from '../schema.ts';
import { COMMAND_EXIT, EXIT } from './exit-codes.ts';
import { addToolCommands, QUOTING } from './from-tools.ts';

interface CommandContext {
  readonly cwd: string;
  readonly stdin: boolean;
  readonly brain?: string;
  readonly out?: string;
}
export interface LocalCommand {
  readonly tool: string;
  readonly operation?: string;
  readonly arguments: Record<string, unknown>;
  readonly scope?: string;
  readonly context: CommandContext;
  readonly format: OutputFormat;
}
export interface BrainCommandOptions {
  readonly name: string;
  readonly version: string;
  readonly cwd: string;
  readonly dispatch: (call: ForwardedToolCall, context: CommandContext) => Promise<CallToolResult>;
  readonly io: BrainIo;
  readonly local?: (call: LocalCommand) => Promise<number | undefined>;
  readonly definitions?: readonly CommandToolDefinition[];
  readonly schemas?: readonly CommandToolJsonSchema[];
  readonly signal?: AbortSignal;
  readonly env?: AgentEnvironment;
  readonly deviceSettings?: FederatedDeviceSettings;
  readonly watchFolder?: (folder: string) => Promise<number>;
  readonly confirm?: (question: string) => Promise<boolean>;
}

export const CLI_ONLY_TOOLS: ReadonlySet<string> = new Set(['upload']);

function supportSummary(
  tools: readonly string[],
  commands: readonly string[],
  cli: string,
  app: string,
): string {
  return `
Supported now:
  Brains      Cloud brains you can reach, named local brains while they are open
              in ${app}, and folders imported into ${app},
              whose host this CLI starts when needed. Choose a brain with --brain (name
              or scope/name), the app's pin, or by running inside a brain's synced
              folder or an imported folder. Inside a recognized folder that is not a
              brain, skills import runs the folder workflow. Cloud
              API commands need a Cloud brain. While the app is signed in, commands use
              its sign-in, also with the app closed. While it is not, a person signs
              this CLI in with \`${cli} login\`, an interactive browser
              sign-in; an agent asks the user instead of running it.
  Local       brains create_local --op.source existing --op.folder PATH makes a
              folder of notes a brain on this computer; --op.source new makes an
              empty or missing folder one. --op.name sets its display name. A folder
              that is already a brain answers with that brain and changes nothing.
  Folders     brains create_from_folder --op.folder PATH makes a new Cloud brain
              from a folder of notes and syncs the two; brains bind_folder --brain
              NAME --op.folder PATH syncs a folder with an existing Cloud brain. A
              folder that holds files is refused with its file count, its size and
              who will be able to open the files: tell the user, and add
              --op.uploadConsent only after a yes. A folder another OpenKnowledge
              app on this computer syncs is refused. brains sync_folder runs one
              pass; with --watch it keeps syncing until Ctrl-C. While the app is
              closed and its icon is off, sync runs for about two minutes after
              each call. With the app not signed in on this computer, the
              background process this CLI starts runs it with this CLI's sign-in;
              with the app signed in, the app must be open.
  Tools       ${tools.join(', ')}.
  Cloud       brains, members and invitations: Cloud brain, membership and
              invitation administration through the Cloud API.
  Operations  Cloud API operations no tool covers have no command: steps a person
              takes in the app, such as deleting a brain, stay there.
  Flags       Each input field is a flag of the same camelCase name; a nested field
              joins its path with dots, such as --op.folder. A boolean is a bare flag
              or its --no- form. Numbers, arrays and objects are JSON; text is taken
              as typed. --args takes the whole input as JSON.
  Commands    ${commands.join(', ')}.

Not supported yet:
  - Bulk import: upload adds one file at a time.
  - Moving a local brain to Cloud is done in the app.

`;
}

export function brainToolCommands(deviceSettings?: FederatedDeviceSettings): {
  readonly definitions: readonly CommandToolDefinition[];
  readonly schemas: readonly CommandToolJsonSchema[];
} {
  return {
    definitions: [
      ...brainToolDefinitions().map((definition) =>
        deviceSettings && definition.name === 'settings' ? deviceSettings.definition : definition,
      ),
      ...cloudApiToolDefinitions(),
    ].filter((definition) => !CLI_ONLY_TOOLS.has(definition.name)),
    schemas: [
      ...brainToolJsonSchemas().map((schema) =>
        deviceSettings && schema.name === 'settings'
          ? {
              ...schema,
              inputSchema: deviceSettings.inputJsonSchema,
              outputSchema: deviceSettings.outputJsonSchema,
            }
          : schema,
      ),
      ...cloudApiToolJsonSchemas(),
    ],
  };
}

function addMainCliRootOptions(command: Command): Command {
  const declared = new Set(command.options.map((option) => option.long));
  for (const flag of MAIN_ROOT_FLAGS) command.addOption(new Option(flag).hideHelp());
  for (const name of MAIN_ROOT_VALUE_OPTIONS)
    if (!declared.has(name)) command.addOption(new Option(`${name} <value>`).hideHelp());
  return command;
}

export function createBrainCommand(options: BrainCommandOptions) {
  let exitCode: number = EXIT.ok;
  const setExit = (code: number) => {
    exitCode = code;
  };
  const configure = (command: Command) =>
    command.exitOverride().configureOutput({ writeOut: options.io.out, writeErr: options.io.err });
  const command = addBrainOption(
    addMainCliRootOptions(
      configure(new Command(options.name))
        .version(options.version)
        .enablePositionalOptions()
        .option(
          '--cwd <directory>',
          'Invocation context for selecting a brain or folder; use --workdir for tool paths.',
        ),
    ),
    'Use name or scope/name; overrides app and cwd pins.',
  ).description(
    `Brain tools and OpenKnowledge Cloud API operations for named local and Cloud brains. Inside a recognized folder without a brain selected, skills import runs the folder workflow; skills installed lists the skills installed on this computer. Before writing pages people read, see ${OPEN_KNOWLEDGE_DOCS_URL}/ai-tools/agent-guide.md.`,
  );
  const tools = brainToolCommands(options.deviceSettings);
  addToolCommands(
    command,
    configure,
    options,
    options.definitions ?? tools.definitions,
    options.schemas ?? tools.schemas,
    setExit,
  );
  const generated = new Set(command.commands.map((entry) => entry.name()));
  command.addHelpText('after', () =>
    supportSummary(
      brainToolDefinitions()
        .map(({ name }) => name)
        .filter((name) => generated.has(name)),
      command
        .createHelp()
        .visibleCommands(command)
        .map((entry) => entry.name())
        .filter((name) => name !== 'help' && !generated.has(name)),
      options.name,
      brainCliProduct().productName,
    ),
  );
  return {
    command,
    async run(argv: string[]): Promise<number> {
      try {
        await command.parseAsync(argv, { from: 'user' });
        return exitCode;
      } catch (error) {
        if (error instanceof CommanderError) {
          if (error.exitCode === 0) return EXIT.ok;
          if (error.code === COMMAND_EXIT) return error.exitCode;
          if (argv.includes('exec')) options.io.err(`${QUOTING}\n`);
          return EXIT.usage;
        }
        if (error instanceof UsageError) {
          options.io.err(`${error.message}\n`);
          return EXIT.usage;
        }
        options.io.err(
          'The brain request failed unexpectedly. Check the running brain before retrying.\n',
        );
        return EXIT.failed;
      }
    },
  };
}
