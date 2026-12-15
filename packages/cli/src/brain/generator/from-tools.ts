import { randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import { OPENKNOWLEDGE_DIR } from '@inkeep/openknowledge-core/constants/openknowledge-dir';
import {
  type CommandToolDefinition,
  type CommandToolJsonSchema,
  EDIT_RETRY_ADVICE,
  type KeyedOperation,
  toolCallReads,
  toolKeyedOperation,
  toolOperationReads,
  UNDO_RETRY_ADVICE,
} from '@inkeep/openknowledge-server/brain-cloud-api-tools';
import type {
  CallToolResult,
  ForwardedToolCall,
} from '@inkeep/openknowledge-server/brain-forwarding';
import { Command } from 'commander';
import { retiredNameMessage, skillScopeOption } from '../../commands/previous-option-names.ts';
import { addOutputFormatOptions, outputFormat } from '../../output-format.ts';
import { brainOptionValue } from '../brain-option.ts';
import { cliClientInfo } from '../identity.ts';
import { printBrainResult, refusesOnlyArgument } from '../output.ts';
import {
  addSchemaOptions,
  object,
  operationBranches,
  parseArgs,
  putArgument,
  schemaFields,
  UsageError,
} from '../schema.ts';
import { EXIT } from './exit-codes.ts';
import type { BrainCommandOptions } from './index.ts';

const EXEC_JSON = 'Print the complete structured result instead of the shell output.';

function generatedKeyNotice(
  key: string,
  kind: KeyedOperation,
  ifMatch: unknown,
  prefix: '--' | '--op.',
): string {
  const named = `Idempotency key ${key}.`;
  if (kind === 'undo')
    return `${named} ${UNDO_RETRY_ADVICE} If you retry, repeat the same command with ${prefix}idempotencyKey ${key}.`;
  if (kind === 'create')
    return `${named} If this call is interrupted, repeat the same command with ${prefix}idempotencyKey ${key} to avoid creating a duplicate.`;
  const retry =
    typeof ifMatch === 'string'
      ? `If interrupted, rerun it unchanged with ${prefix}idempotencyKey ${key} and the same ${prefix}ifMatch in the same session. After the key expires, the edit can apply again if the text returns to that etag.`
      : 'If interrupted, read the document first. If the document did not exist, check whether it exists now.';
  return `${named} ${retry} ${EDIT_RETRY_ADVICE} A precondition-failed (exit 65) can mean the edit already applied or someone else changed the text. After that error or an uncertain result, read the document. Rerun without ${prefix}idempotencyKey and with ${prefix}ifMatch set to the etag you read only if the document does not show the change.`;
}

const OUTPUT_SCHEMA_HELP = "Print the JSON Schema of this command's JSON result and exit.";

const OUTPUT_SCHEMA: Readonly<Record<string, string>> = {
  exec: `${OUTPUT_SCHEMA_HELP} Exec prints that result only with --json; without it, exec prints shell text, which has no schema. For a hosted brain, the CLI saves binary files it reads: a filesRead entry it saves gains localPath and loses link, and one whose download fails gains downloadError and keeps link.`,
  read_asset: `${OUTPUT_SCHEMA_HELP} With --out, the result adds localPath.`,
  skills: `${OUTPUT_SCHEMA_HELP} In a folder with no brain selected, skills import prints text, which has no schema.`,
};

export const QUOTING =
  "Exec takes one nonempty command. Words made only of ASCII letters, digits and _@%+=:,./- that do not start with a hyphen may be left unquoted; put the options first and quote any other command whole as one argument, for example: exec --json 'ls -la'.";

const EXEC_OPERAND = "'<shell command>'";
const PLAIN_WORD = /^[\w@%+=:,./][\w@%+=:,./-]*$/;

function execCommand(words: unknown): unknown {
  if (!Array.isArray(words) || words.length < 2) return Array.isArray(words) ? words[0] : words;
  if (words.every((word) => typeof word === 'string' && PLAIN_WORD.test(word)))
    return words.join(' ');
  throw new UsageError(QUOTING);
}

const ASKS_UPLOAD_CONSENT: ReadonlySet<string | undefined> = new Set([
  'create_from_folder',
  'bind_folder',
]);

function printable(text: string): string {
  return text.replace(/\p{Cc}/gu, '');
}

function uploadConsentQuestion(
  tool: string,
  kind: string | undefined,
  result: CallToolResult,
): string | undefined {
  if (tool !== 'brains' || !ASKS_UPLOAD_CONSENT.has(kind)) return undefined;
  const body = result.structuredContent;
  if (!object(body) || !object(body.error) || body.error.code !== 'upload-consent-required')
    return undefined;
  const data = object(body.error.data) ? body.error.data : {};
  const files =
    typeof data.files !== 'number'
      ? 'the files'
      : data.countComplete === false
        ? `at least ${data.files} files`
        : `${data.files} files`;
  const folder = typeof data.folder === 'string' ? ` from ${printable(data.folder)}` : '';
  const uploadTo =
    typeof data.uploadTo === 'string' ? printable(data.uploadTo) : 'OpenKnowledge Cloud';
  return `Upload ${files}${folder} to ${uploadTo}? [y/N] `;
}

export function addToolCommands(
  root: Command,
  configure: (command: Command) => Command,
  options: BrainCommandOptions,
  definitions: readonly CommandToolDefinition[],
  schemas: readonly CommandToolJsonSchema[],
  setExit: (code: number) => void,
): void {
  for (const definition of definitions) {
    const json = schemas.find((entry) => entry.name === definition.name);
    if (!json) throw new Error(`Missing brain tool schema: ${definition.name}`);
    const tool = configure(new Command(definition.name))
      .description(definition.config.description)
      .summary(definition.config.description.split('\n', 1)[0] ?? definition.name)
      .enablePositionalOptions();
    root.addCommand(tool);
    if (definition.name === 'exec') {
      tool.usage(`[options] ${EXEC_OPERAND}`);
      tool.addHelpText(
        'after',
        "\nWords made only of ASCII letters, digits and _@%+=:,./- that do not start with a hyphen may be left unquoted, as in exec cat notes.md. Any other command is quoted whole. Your shell expands unquoted words before the CLI sees them, so a glob, ~ or $VAR is resolved on this computer, not in the brain. Quote the whole command to have the brain's shell expand it.\n\nIn a Cloud brain, a binary file the command names, such as an image or PDF, is downloaded to a new temporary folder on this computer. A Saved <brain path> to <local path> line after the output gives its path; with --json, its filesRead entry's localPath does. Binary files reached through a glob or a recursive search are not downloaded.",
      );
      const term = root.createHelp().subcommandTerm.bind(root.createHelp());
      root.configureHelp({
        subcommandTerm: (command) =>
          command === tool ? `exec [options] ${EXEC_OPERAND}` : term(command),
      });
    }
    if (definition.name === 'skills')
      tool.addHelpText(
        'after',
        '\nAn explicit brain or supported pin selects brain tools. Otherwise a recognized folder uses its retained commands. skills installed lists the skills installed on this computer.',
      );
    if (definition.name === 'read_asset')
      tool
        .option(
          '--out <file>',
          'Also save the file on this computer at this path, replacing any file there; a relative path starts from the current folder. The result adds localPath.',
        )
        .addHelpText(
          'after',
          '\nread_asset finds the file by path or by file ID and prints its details and link. To save the file on this computer, add --out FILE.',
        );
    const branches = operationBranches(json.inputSchema);
    const setup = (
      target: Command,
      kind?: string,
      parentRead?: ReturnType<typeof addSchemaOptions>,
    ) => {
      const branch = kind === undefined ? undefined : branches.get(kind);
      const readOnly =
        kind !== undefined &&
        (definition.operations ?? [])
          .filter((entry) => entry.op === kind)
          .every(toolOperationReads);
      const { summary: _summary, ...properties } = json.inputSchema.properties ?? {};
      const inputSchema = branch
        ? {
            ...json.inputSchema,
            properties: { ...(readOnly ? properties : json.inputSchema.properties), op: branch },
            required: [...new Set([...(json.inputSchema.required ?? []), 'op'])],
          }
        : json.inputSchema;
      const read = addSchemaOptions(target, inputSchema, definition.name, kind);
      target
        .option('--args <json>', 'Pass the actual tool input object; overlapping flags are errors.')
        .option('--schema', 'Print the exact MCP input JSON Schema for this command and exit.')
        .option('--output-schema', OUTPUT_SCHEMA[definition.name] ?? OUTPUT_SCHEMA_HELP);
      addOutputFormatOptions(target, definition.name === 'exec' ? EXEC_JSON : undefined);
      const watches = definition.name === 'brains' && kind === 'sync_folder';
      if (watches)
        target.option(
          '--watch',
          'After the pass, keep folder sync running and print each change of state until Ctrl-C. Ctrl-C lets go of folder sync, which stops it for every folder unless the app or another command still keeps it running, and waits until this folder is released.',
        );
      if (definition.name === 'exec')
        target
          .argument(
            '[command...]',
            `One shell command against the brain, after all CLI options; quote it whole unless every word may be left unquoted, as described below. Paths resolve relative to -w, --workdir. ${OPENKNOWLEDGE_DIR}/ paths are reserved.`,
          )
          .passThroughOptions()
          .option('-i, --stdin', 'Read text from fd 0 only when explicitly requested.');
      if (definition.name === 'skills' && kind === 'import')
        target
          .addHelpText(
            'after',
            '\nThe brain fetches the skill from skills.sh or GitHub into .agents/skills. With --scope global, the CLI imports a local directory, Git repository or skills.sh skill into your skills on this computer.',
          )
          .argument(
            '[source]',
            'skills.sh URL or owner/repo[/subpath]; with --scope global, also a Git URL or local directory.',
          )
          .addOption(skillScopeOption('Import into brain or global skill storage.'));
      target.action(async (...values: unknown[]) => {
        const opts = target.optsWithGlobals<Record<string, unknown>>();
        if (opts.schema) {
          options.io.out(`${JSON.stringify(inputSchema, null, 2)}\n`);
          return;
        }
        if (opts.outputSchema) {
          options.io.out(`${JSON.stringify(json.outputSchema, null, 2)}\n`);
          return;
        }
        const format = outputFormat(opts);
        let input = parseArgs(opts.args);
        if (parentRead)
          input = parentRead(input, undefined, new Set(schemaFields(inputSchema).keys()));
        input = read(input, brainOptionValue(root));
        const operand =
          target.registeredArguments.length === 0
            ? undefined
            : definition.name === 'exec'
              ? execCommand(values[0])
              : values[0];
        if (operand !== undefined)
          putArgument(input, definition.name === 'exec' ? ['command'] : ['op', 'source'], operand);
        if (
          definition.name === 'exec' &&
          (typeof input.command !== 'string' || input.command.length === 0)
        )
          throw new UsageError(QUOTING);
        if (definition.name === 'exec') {
          if (Object.hasOwn(input, 'attachImages') && input.attachImages !== false)
            throw new UsageError(
              'The CLI saves binary files to a temp folder and never attaches images, so remove attachImages from --args.',
            );
          input.attachImages = false;
        }
        if (opts.stdin === true && Object.hasOwn(input, 'stdin'))
          throw new UsageError('--stdin conflicts with stdin supplied in --args.');
        if (Object.hasOwn(input, 'project'))
          throw new UsageError(
            retiredNameMessage('`project`', '`brain`', 'Pass --brain, or `brain` in --args.'),
          );
        const cwd = typeof opts.cwd === 'string' ? opts.cwd : options.cwd;
        const context = {
          cwd,
          stdin: opts.stdin === true,
          brain: typeof input.brain === 'string' ? input.brain : undefined,
          ...(typeof opts.out === 'string' ? { out: resolve(options.cwd, cwd, opts.out) } : {}),
        };
        const operation =
          kind ??
          (object(input.op) && typeof input.op.kind === 'string' ? input.op.kind : undefined);
        const parsed = definition.config.inputSchema.safeParse(input);
        if (!parsed.success)
          throw new UsageError(
            parsed.error.issues
              .map((issue) => `${issue.path.join('.') || 'arguments'}: ${issue.message}`)
              .join('; '),
          );
        const args = parsed.data;
        const keyed = toolKeyedOperation(definition.name, args);
        const fields = object(args.op) ? args.op : args;
        if (keyed !== undefined && fields.idempotencyKey === undefined) {
          const key = randomUUID();
          fields.idempotencyKey = key;
          const prefix = fields === args ? '--' : '--op.';
          options.io.err(`${generatedKeyNotice(key, keyed, fields.ifMatch, prefix)}\n`);
        }
        if (definition.name === 'skills' && options.local) {
          const local = await options.local({
            tool: definition.name,
            operation,
            arguments: args,
            scope: typeof opts.scope === 'string' ? opts.scope : undefined,
            context,
            format,
          });
          if (local !== undefined) {
            setExit(local);
            return;
          }
        }
        if (definition.name === 'skills' && operation === 'import' && opts.scope === 'global')
          throw new UsageError(
            'Global skill import needs the local importer; it cannot be sent to a brain host.',
          );
        const call: ForwardedToolCall = {
          tool: definition.name,
          arguments: args,
          client: cliClientInfo(options.env ?? process.env, options.version),
          signal: options.signal ?? new AbortController().signal,
          readOnly: toolCallReads(definition, args),
        };
        const asked = await options.dispatch(call, context);
        const consent = uploadConsentQuestion(definition.name, kind, asked);
        const first =
          consent !== undefined &&
          options.confirm !== undefined &&
          object(args.op) &&
          args.op.uploadConsent !== false
            ? (await options.confirm(consent))
              ? await options.dispatch(
                  { ...call, arguments: { ...args, op: { ...args.op, uploadConsent: true } } },
                  context,
                )
              : undefined
            : asked;
        if (first === undefined) {
          options.io.err('Nothing was uploaded.\n');
          setExit(EXIT.cancelled);
          return;
        }
        const passed = first.structuredContent;
        if (
          watches &&
          opts.watch === true &&
          options.watchFolder !== undefined &&
          first.isError !== true &&
          object(passed) &&
          typeof passed.folder === 'string'
        ) {
          printBrainResult(definition.name, first, format, options.io);
          setExit(await options.watchFolder(passed.folder));
          return;
        }
        const result =
          definition.name === 'exec' && refusesOnlyArgument(first, 'exec', 'attachImages')
            ? await options.dispatch(
                {
                  ...call,
                  arguments: Object.fromEntries(
                    Object.entries(call.arguments).filter(([key]) => key !== 'attachImages'),
                  ),
                },
                context,
              )
            : first;
        setExit(printBrainResult(definition.name, result, format, options.io));
      });
      return read;
    };
    const read = setup(tool);
    for (const [kind, branch] of branches) {
      const child = configure(new Command(kind)).description(branch.description ?? '');
      tool.addCommand(child);
      setup(child, kind, read);
    }
    if (definition.name === 'skills') {
      const installed = addOutputFormatOptions(
        configure(new Command('installed')).description(
          'List skills installed locally across your agents.',
        ),
      );
      tool.addCommand(installed);
      installed.action(async () => {
        const opts = installed.optsWithGlobals<Record<string, unknown>>();
        setExit(
          (await options.local?.({
            tool: 'skills',
            operation: 'installed',
            arguments: {},
            context: { cwd: typeof opts.cwd === 'string' ? opts.cwd : options.cwd, stdin: false },
            format: outputFormat(opts),
          })) ?? EXIT.service,
        );
      });
    }
  }
}
