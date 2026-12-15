import { createHash } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { argv, exit } from 'node:process';
import { fileURLToPath } from 'node:url';
import { OK_CHANNEL_ENV } from '@inkeep/openknowledge-core/constants/product';
import type { Command } from 'commander';
import { AppMajorReadError, appMajorsAt } from '../../../scripts/app-majors.mjs';
import type {
  AppMajors,
  BreakMode,
  DescribedToolContract,
  OutputStreams,
  ReadAppMajors,
  SnapshotNames,
  ToolContract,
} from '../../server/scripts/cloud-tool-contract.ts';
import exitCodes from '../src/brain/exit-codes.json' with { type: 'json' };
import { EXIT } from '../src/brain/generator/exit-codes.ts';

async function inCloudChannel<T>(run: () => Promise<T>): Promise<T> {
  const channel = process.env[OK_CHANNEL_ENV];
  process.env[OK_CHANNEL_ENV] = 'cloud';
  try {
    return await run();
  } finally {
    if (channel === undefined) delete process.env[OK_CHANNEL_ENV];
    else process.env[OK_CHANNEL_ENV] = channel;
  }
}

const [
  {
    buildLocalToolContract,
    bullet,
    ContractReadError,
    checkerGit,
    closedOutputs,
    gateResult,
    normalize,
    readBaseSnapshot,
    releaseBreakPolicy,
    serializeContract,
    wordingDigest,
    workflowCommandData,
    writeCheckOutcomes,
    writeReport,
  },
  { buildBrainCli },
  { START_AT_LOGIN_COMMAND },
] = await inCloudChannel(() =>
  Promise.all([
    import('../../server/scripts/cloud-tool-contract.ts'),
    import('../src/brain-cli.ts'),
    import('../src/commands/start-at-login.ts'),
  ]),
);

export interface LocalContract extends DescribedToolContract {
  readonly cliSchemas: Record<string, { readonly input: string; readonly output: string }>;
}

const SNAPSHOT = fileURLToPath(new URL('../local-tool-contract.json', import.meta.url));
const SNAPSHOT_FROM_SERVER = '../cli/local-tool-contract.json';
const LOCAL_SNAPSHOT: SnapshotNames = {
  file: 'local-tool-contract.json',
  regenerate: 'pnpm --dir packages/cli run local-tool-contract:write',
  subject: 'local tool and CLI',
};

function accepted(value: {
  readonly takesValue: boolean;
  readonly optionalValue: boolean;
  readonly variadic: boolean;
  readonly choices: readonly string[] | undefined;
  readonly fallback: unknown;
}): ToolContract['inputSchema'] {
  const one = {
    type: value.takesValue ? (value.optionalValue ? ['null', 'string'] : 'string') : 'boolean',
    ...(value.choices === undefined ? {} : { enum: [...value.choices] }),
  };
  return {
    ...(value.variadic ? { type: 'array', items: one } : one),
    ...(value.fallback === undefined ? {} : { default: value.fallback }),
  };
}

export function commandContract(command: Command): ToolContract {
  const properties: Record<string, ToolContract['inputSchema']> = {};
  const required: string[] = [];
  for (const option of command.options) {
    const schema = accepted({
      takesValue: option.required || option.optional,
      optionalValue: option.optional,
      variadic: option.variadic,
      choices: option.argChoices,
      fallback: option.defaultValue,
    });
    for (const flag of [option.short, option.long]) if (flag) properties[flag] = schema;
    if (option.mandatory) required.push(option.long ?? option.flags);
  }
  for (const argument of command.registeredArguments) {
    const name = `<${argument.name()}>`;
    properties[name] = accepted({
      takesValue: true,
      optionalValue: false,
      variadic: argument.variadic,
      choices: argument.argChoices,
      fallback: argument.defaultValue,
    });
    if (argument.required) required.push(name);
  }
  return {
    inputSchema: normalize({
      type: 'object',
      properties,
      required: required.sort(),
    }) as ToolContract['inputSchema'],
    outputSchema: null,
    annotations: {},
  };
}

function exitCodeContract(): ToolContract {
  const constants = (codes: Readonly<Record<string, number>>) => ({
    type: 'object',
    properties: Object.fromEntries(
      Object.entries(codes).map(([name, code]) => [name, { const: code }]),
    ),
  });
  return {
    inputSchema: normalize({
      type: 'object',
      properties: {
        exits: constants(EXIT),
        errors: {
          type: 'object',
          properties: Object.fromEntries(
            Object.entries(exitCodes).map(([tool, codes]) => [tool, constants(codes)]),
          ),
        },
      },
    }) as ToolContract['inputSchema'],
    outputSchema: null,
    annotations: {},
  };
}

function schemaDigest(printed: string): string {
  return createHash('sha256')
    .update(JSON.stringify(normalize(JSON.parse(printed))))
    .digest('hex')
    .slice(0, 16);
}

export function buildLocalContract(): Promise<LocalContract> {
  return inCloudChannel(describeCloudChannel);
}

function commandWordingDigest(command: Command): string {
  return wordingDigest(
    command.description(),
    ...command.options.map((option) => option.description),
    ...command.registeredArguments.map((argument) => argument.description),
  );
}

async function describeCloudChannel(): Promise<LocalContract> {
  const printed: string[] = [];
  const failures: string[] = [];
  const buildCli = (startAtLoginPlatform: NodeJS.Platform) =>
    buildBrainCli({
      cwd: '/',
      home: '/',
      env: {},
      product: 'cloud',
      installKind: 'app',
      startAtLoginPlatform,
      io: { out: (text) => printed.push(text), err: (text) => failures.push(text) },
    });
  const cli = await buildCli('darwin');
  const nonMacCli = await buildCli('linux');
  const nonMacStartAtLogin = nonMacCli.command.commands.find(
    (command) => command.name() === START_AT_LOGIN_COMMAND,
  );
  const local = buildLocalToolContract();
  const tools: Record<string, ToolContract> = {
    ...local.tools,
    'cli exit codes': exitCodeContract(),
  };
  const descriptions: Record<string, string> = { ...local.descriptions };
  const cliSchemas: LocalContract['cliSchemas'] = {};
  const prints = async (path: readonly string[], flag: string): Promise<string> => {
    printed.length = 0;
    failures.length = 0;
    const code = await cli.run([...path, flag]);
    if (code !== EXIT.ok)
      throw new Error(`${path.join(' ')} ${flag} exited ${code}: ${failures.join('').trim()}`);
    return schemaDigest(printed.join(''));
  };
  const visit = async (
    command: Command,
    path: readonly string[],
    nonMacCommand?: Command,
  ): Promise<void> => {
    const key = ['cli', ...path].join(' ');
    tools[key] = commandContract(command);
    const digest = commandWordingDigest(command);
    const nonMacDigest = nonMacCommand ? commandWordingDigest(nonMacCommand) : digest;
    descriptions[key] = nonMacDigest === digest ? digest : wordingDigest(digest, nonMacDigest);
    if (command.options.some((option) => option.long === '--schema'))
      cliSchemas[key] = {
        input: await prints(path, '--schema'),
        output: await prints(path, '--output-schema'),
      };
    for (const child of command.commands) {
      const name = child.name();
      const nonMacChild =
        path.length === 0 && name === START_AT_LOGIN_COMMAND
          ? nonMacStartAtLogin
          : nonMacCommand?.commands.find((candidate) => candidate.name() === name);
      await visit(child, [...path, name], nonMacChild);
    }
  };
  await visit(cli.command, []);
  const sorted = <T>(record: Record<string, T>): Record<string, T> =>
    Object.fromEntries(
      Object.keys(record)
        .sort()
        .map((key) => [key, record[key] as T]),
    );
  return {
    tools: sorted(tools),
    descriptions: sorted(descriptions),
    cliSchemas: sorted(cliSchemas),
  };
}

export function gateLocalContract(
  committed: string | undefined,
  current: LocalContract,
  readMajors: ReadAppMajors,
  base?: { readonly ref: string; readonly snapshot: string | undefined },
  mode: BreakMode = 'refuse',
) {
  return gateResult(committed, current, readMajors, base, [], mode, LOCAL_SNAPSHOT);
}

export function readLocalBase(ref: string): string | undefined {
  return readBaseSnapshot(ref, SNAPSHOT_FROM_SERVER);
}

async function main(): Promise<void> {
  const committed = existsSync(SNAPSHOT) ? readFileSync(SNAPSHOT, 'utf8') : undefined;
  const current = await buildLocalContract();
  const closed = closedOutputs(current);
  if (closed.length > 0) {
    process.stderr.write(
      `These advertised tool outputs are closed, so a field or value added later breaks clients that validate them:\n${bullet(closed)}\nWrap the output schema in openedOutput() (packages/server/src/mcp/brain/shared/open-output.ts).\n`,
    );
    exit(1);
  }
  const policy = releaseBreakPolicy({
    env: process.env,
    readFile: (path) => readFileSync(path, 'utf8'),
    git: checkerGit(),
  });
  const streams: OutputStreams = {
    stdout: (text) => process.stdout.write(text),
    stderr: (text) => process.stderr.write(text),
    githubActions: process.env.GITHUB_ACTIONS === 'true',
  };
  const ref = argv.find((arg) => arg.startsWith('--base='))?.slice('--base='.length);
  const base = ref ? { ref, snapshot: readLocalBase(ref) } : undefined;
  const readMajors = (): AppMajors => ({
    ...appMajorsAt(ref ?? 'HEAD', (line: string) => process.stdout.write(`${line}\n`)),
    countsCommittedChangesets: ref !== undefined,
  });
  const { result, report } = gateLocalContract(committed, current, readMajors, base, policy.mode);
  if (report?.status === 'reported') writeReport(streams, report.message);
  else if (report !== null) process.stdout.write(`${report.message}\n`);
  if (argv.includes('--check')) {
    if (!writeCheckOutcomes(result, undefined, streams, LOCAL_SNAPSHOT)) exit(1);
    return;
  }
  if (result.status === 'reported') writeReport(streams, result.message);
  if (result.status === 'breaking') {
    process.stderr.write(`${result.message}\n`);
    exit(1);
  }
  writeFileSync(SNAPSHOT, serializeContract(current));
  process.stdout.write(`Wrote ${SNAPSHOT}\n`);
}

if (import.meta.main) {
  try {
    await main();
  } catch (failure) {
    const message = failure instanceof Error ? failure.message : String(failure);
    const stack =
      failure instanceof Error &&
      !(failure instanceof ContractReadError || failure instanceof AppMajorReadError)
        ? `${failure.stack}\n`
        : '';
    process.stderr.write(`::error::${workflowCommandData(message)}\n${stack}`);
    exit(1);
  }
}
