import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Command, Option } from 'commander';
import { expect, test } from 'vitest';
import {
  buildLocalContract,
  commandContract,
  gateLocalContract,
  type LocalContract,
  readLocalBase,
} from './local-tool-contract.ts';

const committed = readFileSync(new URL('../local-tool-contract.json', import.meta.url), 'utf8');
const current = await buildLocalContract();

const majors = (declaresBreak: boolean) => () => ({
  baseMajor: 0,
  declaresBreak,
  countsCommittedChangesets: true,
});

// biome-ignore lint/suspicious/noExplicitAny: fixtures edit arbitrary snapshot paths
type Edit = (snapshot: any) => void;

function released(edit: Edit): string {
  const snapshot = structuredClone(current);
  edit(snapshot);
  return `${JSON.stringify(snapshot, null, 2)}\n`;
}

test('local-tool-contract.json matches the local tools and CLI commands; regenerate it with pnpm --dir packages/cli run local-tool-contract:write', () => {
  expect(current).toEqual(JSON.parse(committed) as LocalContract);
  expect(gateLocalContract(committed, current, majors(false)).result.status).toBe('current');
});

test.each<[string, Edit, string]>([
  [
    'a local-only tool',
    (snapshot) => {
      snapshot.tools['mcp retired'] = snapshot.tools['mcp skill_registry'];
    },
    'mcp retired: tool removed or renamed',
  ],
  [
    'an op of a local tool',
    (snapshot) => {
      snapshot.tools['mcp brains'].inputSchema.properties.op.oneOf.push({
        type: 'object',
        properties: { kind: { const: 'retired' } },
        required: ['kind'],
      });
    },
    'mcp brains input.op.oneOf: the [["kind","retired"]] variant was removed',
  ],
  [
    'a CLI command',
    (snapshot) => {
      snapshot.tools['cli retired'] = snapshot.tools['cli ps'];
    },
    'cli retired: tool removed or renamed',
  ],
  [
    'a CLI option',
    (snapshot) => {
      snapshot.tools['cli ps'].inputSchema.properties['--retired'] = {};
    },
    'cli ps input.--retired: removed',
  ],
  [
    'an exit code',
    (snapshot) => {
      snapshot.tools['cli exit codes'].inputSchema.properties.exits.properties.usage.const = 2;
    },
    'cli exit codes input.exits.usage: constant changed from 2 to 64',
  ],
])('removing or changing %s is a break that needs the breaking changeset', (_what, edit, line) => {
  const before = released(edit);
  const refused = gateLocalContract(before, current, majors(false)).result;
  expect(refused.status).toBe('breaking');
  expect(refused.message).toContain(`  - ${line}`);
  expect(refused.message).toContain('add a `minor` changeset');
  expect(gateLocalContract(before, current, majors(true)).result.status).toBe('allowed');
});

test('a description change makes the snapshot stale without being a break', () => {
  const before = released((snapshot) => {
    snapshot.descriptions['mcp skill_registry'] = '0000000000000000';
  });
  expect(gateLocalContract(before, current, majors(true)).result).toEqual({
    status: 'stale',
    message:
      'local-tool-contract.json is stale. Run: pnpm --dir packages/cli run local-tool-contract:write',
  });
});

test.each([false, true])('a local tool removal with launchWindow %s', (launchWindow) => {
  const snapshot = released((before) => {
    before.tools['mcp retired'] = before.tools['mcp skill_registry'];
  });
  const read = () => ({ ...majors(false)(), baseMajor: 1, launchWindow });
  const base = { ref: 'start', snapshot };
  const { result, report } = gateLocalContract(committed, current, read, base);
  expect(result.status).toBe(launchWindow ? 'current' : 'breaking');
  expect((report ?? result).message).toContain('mcp retired: tool removed or renamed');
  if (launchWindow) {
    expect(report?.status).toBe('reported');
    expect(report?.message).toContain('local tool and CLI');
    expect(report?.message).toContain('temporary v1-beta launch window');
    expect(gateLocalContract(snapshot, current, read).result.status).toBe('reported');
    expect(gateLocalContract(undefined, current, read, base).result.status).toBe('stale');
  }
});

const resolveCommand = () =>
  new Command('resolve')
    .argument('<path>')
    .argument('[more...]')
    .option('-q, --quiet')
    .addOption(new Option('--strategy <strategy>').choices(['mine', 'theirs']).default('mine'));

function commandBreaks(change: (command: Command) => Command) {
  const tools = (command: Command): LocalContract => ({
    ...current,
    tools: { 'cli resolve': commandContract(command) },
  });
  const before = `${JSON.stringify(tools(resolveCommand()), null, 2)}\n`;
  return gateLocalContract(before, tools(change(resolveCommand())), majors(false)).result;
}

const without = (command: Command, flag: string): Command => {
  const options = command.options as Option[];
  options.splice(
    options.findIndex((option) => option.long === flag),
    1,
  );
  return command;
};

test.each<[string, (command: Command) => Command, string]>([
  [
    'drops a listed choice',
    (command) =>
      without(command, '--strategy').addOption(
        new Option('--strategy <strategy>').choices(['mine']).default('mine'),
      ),
    'cli resolve input.--strategy: enum lost ["theirs"]',
  ],
  [
    'changes a default',
    (command) =>
      without(command, '--strategy').addOption(
        new Option('--strategy <strategy>').choices(['mine', 'theirs']).default('theirs'),
      ),
    'cli resolve input.--strategy: default changed from "mine" to "theirs"',
  ],
  [
    'makes a switch take a value',
    (command) => without(command, '--quiet').option('-q, --quiet <level>'),
    'cli resolve input.--quiet: type no longer allows boolean',
  ],
  [
    'makes a switch take an optional value',
    (command) => without(command, '--quiet').option('-q, --quiet [level]'),
    'cli resolve input.--quiet: type no longer allows boolean',
  ],
  [
    'drops a short flag',
    (command) => without(command, '--quiet').option('--quiet'),
    'cli resolve input.-q: removed',
  ],
  [
    'adds a required option',
    (command) => command.requiredOption('--by <name>'),
    'cli resolve input.--by',
  ],
])('a command that %s breaks scripts that call it', (_what, change, line) => {
  const result = commandBreaks(change);
  expect(result.status).toBe('breaking');
  expect(result.message).toContain(`  - ${line}`);
});

test('a command that gains an optional option or a choice breaks nothing', () => {
  expect(
    commandBreaks((command) =>
      without(command, '--strategy')
        .addOption(
          new Option('--strategy <strategy>').choices(['mine', 'theirs', 'both']).default('mine'),
        )
        .option('--dry-run'),
    ).status,
  ).toBe('stale');
});

test('a command that stops listing its choices still accepts each of them', () => {
  expect(
    commandBreaks((command) =>
      without(command, '--strategy').addOption(new Option('--strategy <strategy>').default('mine')),
    ).status,
  ).toBe('stale');
});

test("the base comparison reads this package's snapshot at the given ref", () => {
  const index = mkdtempSync(join(tmpdir(), 'ok-local-tool-contract-'));
  const git = (args: readonly string[], input = '') =>
    execFileSync('git', args, {
      cwd: fileURLToPath(new URL('..', import.meta.url)),
      encoding: 'utf8',
      env: { ...process.env, GIT_INDEX_FILE: join(index, 'index') },
      input,
    }).trim();
  try {
    const blob = git(['hash-object', '-w', '--stdin'], 'the snapshot at that ref');
    const path = `${git(['rev-parse', '--show-prefix'])}local-tool-contract.json`;
    git(['update-index', '--add', '--cacheinfo', `100644,${blob},${path}`]);
    expect(readLocalBase(git(['write-tree']))).toBe('the snapshot at that ref');
  } finally {
    rmSync(index, { recursive: true, force: true });
  }
});
