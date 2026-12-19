import { generateResourceId } from '@inkeep/openknowledge-core/resource-ids';
import { BRAIN_SETTINGS, settingsChangeSchema } from '@inkeep/openknowledge-core/settings';
import {
  cloudApiToolDefinitions,
  cloudApiToolJsonSchemas,
} from '@inkeep/openknowledge-server/brain-cloud-api-tools';
import type { ForwardedToolCall } from '@inkeep/openknowledge-server/brain-forwarding';
import { deviceSettingsTool } from '@inkeep/openknowledge-server/brain-mcp-device-settings';
import {
  brainToolDefinitions,
  brainToolJsonSchemas,
} from '@inkeep/openknowledge-server/brain-tool-definitions';
import { Command } from 'commander';
import { describe, expect, test, vi } from 'vitest';
import { z } from 'zod';
import { addSchemaOptions } from '../schema.ts';
import { type BrainCommandOptions, CLI_ONLY_TOOLS, createBrainCommand } from './index.ts';

const ASSET_ID = generateResourceId('asset');
const VERSION_ID = generateResourceId('assetVersion');
const DOCUMENT_ID = generateResourceId('document');

function harness() {
  const out: string[] = [];
  const err: string[] = [];
  const dispatch = vi.fn<BrainCommandOptions['dispatch']>(async () => ({
    content: [],
    structuredContent: { stdout: 'raw', exitCode: 0 },
  }));
  const local = vi.fn(async () => undefined);
  const cli = createBrainCommand({
    name: 'test-ok',
    version: '1.2.3',
    cwd: '/invoked',
    dispatch,
    local,
    io: { out: (text) => out.push(text), err: (text) => err.push(text) },
  });
  return { ...cli, dispatch, local, out, err };
}

const SEARCH_RESULT = {
  query: 'Marigold',
  ready: true,
  results: [{ kind: 'page', path: 'notes/handbook.md', title: 'handbook', score: 2, signals: {} }],
};

async function searchOutput(...flags: string[]) {
  const cli = harness();
  cli.dispatch.mockResolvedValueOnce({ content: [], structuredContent: SEARCH_RESULT });
  const code = await cli.run([
    'search',
    '--brain',
    'fixture/notes',
    '--query',
    'Marigold',
    ...flags,
  ]);
  return { code, out: cli.out.join(''), err: cli.err.join('') };
}

test('search prints the brain-relative filename in the brain result', async () => {
  const { code, out } = await searchOutput('--json');
  expect(code).toBe(0);
  expect(JSON.parse(out)).toMatchObject({
    results: [{ kind: 'page', path: 'notes/handbook.md' }],
  });
});

test('a brain command prints text by default and the same JSON with --json or --format json', async () => {
  const text = await searchOutput();
  expect(text.code).toBe(0);
  expect(text.out).toBe(
    [
      'query: Marigold',
      'ready: true',
      'results:',
      '  - kind: page',
      '    path: notes/handbook.md',
      '    title: handbook',
      '    score: 2',
      '    signals: {}',
      '',
    ].join('\n'),
  );
  const json = `${JSON.stringify(SEARCH_RESULT, null, 2)}\n`;
  expect((await searchOutput('--json')).out).toBe(json);
  expect((await searchOutput('--format', 'json')).out).toBe(json);
  expect((await searchOutput('--format', 'text')).out).toBe(text.out);
  const unknown = await searchOutput('--format', 'yaml');
  expect(unknown.code).toBe(64);
  expect(unknown.out).toBe('');
});

test('all catalog commands expose exact schemas and help without dispatch or local context reads', async () => {
  for (const definition of [...brainToolJsonSchemas(), ...cloudApiToolJsonSchemas()]) {
    if (CLI_ONLY_TOOLS.has(definition.name)) continue;
    const h = harness();
    expect(await h.run([definition.name, '--schema'])).toBe(0);
    expect(JSON.parse(h.out.join(''))).toEqual(definition.inputSchema);
    expect(h.dispatch).not.toHaveBeenCalled();
    expect(h.local).not.toHaveBeenCalled();
    const output = harness();
    expect(await output.run([definition.name, '--output-schema'])).toBe(0);
    expect(JSON.parse(output.out.join(''))).toEqual(definition.outputSchema);
    expect(output.dispatch).not.toHaveBeenCalled();
    expect(output.local).not.toHaveBeenCalled();
    const help = harness();
    expect(await help.run([definition.name, '--help'])).toBe(0);
    expect(help.out.join('')).toContain('--args');
    expect(help.dispatch).not.toHaveBeenCalled();
    expect(help.local).not.toHaveBeenCalled();
  }
  const h = harness();
  expect(h.command.commands.map((c) => c.name())).toEqual(
    [...brainToolDefinitions(), ...cloudApiToolDefinitions()]
      .map((d) => d.name)
      .filter((name) => !CLI_ONLY_TOOLS.has(name)),
  );
  expect(await h.run(['--version'])).toBe(0);
  expect(h.out.join('')).toBe('1.2.3\n');
});

test('an app-kind command adds device settings while the default command does not', async () => {
  const app = createBrainCommand({
    name: 'test-ok',
    version: '1.2.3',
    cwd: '/invoked',
    dispatch: vi.fn(),
    io: { out: () => undefined, err: () => undefined },
    deviceSettings: deviceSettingsTool(),
  });
  expect(app.command.commands.map((entry) => entry.name())).toContain('settings');
  const settings = app.command.commands.find((entry) => entry.name() === 'settings');
  const help = settings?.helpInformation().replace(/\s+/g, ' ');
  expect(help).toContain(
    '--brain <value> Use name or scope/name for get and update. Device settings ignore this flag.',
  );
  for (const kind of ['get_device', 'update_device']) {
    const device = settings?.commands.find((entry) => entry.name() === kind);
    expect(device?.helpInformation().replace(/\s+/g, ' ')).toContain(
      '--brain <value> Omit this flag. Device settings ignore the selected brain.',
    );
  }

  const cli = createBrainCommand({
    name: 'test-ok',
    version: '1.2.3',
    cwd: '/invoked',
    dispatch: vi.fn(),
    io: { out: () => undefined, err: () => undefined },
  });
  const cliHelp = cli.command.commands
    .find((entry) => entry.name() === 'settings')
    ?.helpInformation();
  expect(cliHelp).not.toContain('get_device');
  expect(cliHelp).not.toContain('update_device');
});

test('an app-kind settings command prints the device settings output schema', async () => {
  const out: string[] = [];
  const dispatch = vi.fn();
  const app = createBrainCommand({
    name: 'test-ok',
    version: '1.2.3',
    cwd: '/invoked',
    dispatch,
    io: { out: (text) => out.push(text), err: () => undefined },
    deviceSettings: deviceSettingsTool(),
  });
  const base = brainToolJsonSchemas().find((schema) => schema.name === 'settings');
  expect(deviceSettingsTool().outputJsonSchema).not.toEqual(base?.outputSchema);
  expect(await app.run(['settings', '--output-schema'])).toBe(0);
  expect(JSON.parse(out.join(''))).toEqual(deviceSettingsTool().outputJsonSchema);
  expect(dispatch).not.toHaveBeenCalled();
});

test.each([
  ['exec', 'ls', '-la'],
  ['exec', 'ls', '--json'],
  ['exec', 'grep', '-w', 'foo'],
  ['exec', 'cat', 'my notes.md'],
  ['exec', 'cat', 'a.md', '|', 'head'],
  ['exec', ''],
  ['exec'],
])('exec refuses ambiguous or empty command argv %j without I/O', async (...argv) => {
  const h = harness();
  expect(await h.run(argv)).toBe(64);
  expect(h.err.join('')).toMatch(/quote.*one|one.*quote/i);
  expect(h.dispatch).not.toHaveBeenCalled();
  expect(h.local).not.toHaveBeenCalled();
});

test.each([
  { argv: ['exec', '--json', 'ls'], command: 'ls' },
  { argv: ['exec', 'ls -la'], command: 'ls -la' },
  { argv: ['exec', '--', '-leading'], command: '-leading' },
  { argv: ['exec', '--rerun', '--no-advise', 'echo hi'], command: 'echo hi' },
  { argv: ['exec', 'cat', 'tasting-log.md'], command: 'cat tasting-log.md' },
  { argv: ['exec', '--json', 'ls', 'notes/'], command: 'ls notes/' },
  { argv: ['exec', 'cat', 'notes/a.md', 'notes/b.md'], command: 'cat notes/a.md notes/b.md' },
])('exec preserves the single command operand: $command', async ({ argv, command }) => {
  const h = harness();
  expect(await h.run(argv)).toBe(0);
  expect(h.dispatch).toHaveBeenCalledOnce();
  expect(h.dispatch.mock.calls[0]?.[0]).toMatchObject({ tool: 'exec', arguments: { command } });
});

test('exec --json prints the url on each wrote entry as the brain returned it', async () => {
  const url = 'https://cloud.example/acme/handbook/~/Q3%20plans/Launch%20brief';
  const wrote = [{ path: '/brain/Q3 plans/Launch brief.md', op: 'create', bytes: 2, url }];
  const h = harness();
  h.dispatch.mockResolvedValueOnce({
    content: [],
    structuredContent: { stdout: '', exitCode: 0, wrote },
  });
  expect(await h.run(['exec', '--json', 'echo a > "Q3 plans/Launch brief.md"'])).toBe(0);
  expect(JSON.parse(h.out.join(''))).toMatchObject({ wrote });
});

test('help shows exec with its command quoted, at the root and on exec itself', async () => {
  const root = harness();
  await root.run(['--help']);
  expect(root.out.join('')).toContain('https://openknowledge.com/docs/ai-tools/agent-guide.md.');
  expect(root.out.join('')).toContain("exec [options] '<shell command>'");
  const exec = harness();
  await exec.run(['exec', '--help']);
  expect(exec.out.join('').split('\n')[0]).toContain("exec [options] '<shell command>'");
});

test('nested operation flags preserve defaults and enums', async () => {
  const h = harness();
  expect(
    await h.run([
      '--cwd',
      '/context',
      '--brain',
      'projects/alpha',
      'comments',
      'list',
      '--op.path',
      'a.md',
      '--op.status',
      'resolved',
    ]),
  ).toBe(0);
  expect(h.dispatch.mock.calls[0]).toMatchObject([
    {
      tool: 'comments',
      arguments: {
        op: { kind: 'list', path: 'a.md', status: 'resolved', limit: 50 },
        brain: 'projects/alpha',
      },
    },
    { cwd: '/context', stdin: false },
  ]);
});

test.each([
  ['search', '--limit', 'wat'],
  ['search', '--limit', '1.5'],
  ['search', '--intent', 'wrong'],
  ['comments', 'list', '--op.limit', '101'],
  ['versions', 'restore_document', '--op.documentId', DOCUMENT_ID],
])('schema-invalid flag values fail before dispatch or local I/O %j', async (...argv) => {
  const h = harness();
  expect(await h.run(argv)).toBe(64);
  expect(h.dispatch).not.toHaveBeenCalled();
  expect(h.local).not.toHaveBeenCalled();
});

test('args pass the actual nested object and conflicting flags are refused', async () => {
  const h = harness();
  const args = {
    op: { kind: 'restore_document', documentId: DOCUMENT_ID, version: 'v1' },
  };
  expect(await h.run(['versions', '--args', JSON.stringify(args)])).toBe(0);
  expect(h.dispatch.mock.calls[0]?.[0]).toMatchObject({ arguments: args });
  const conflict = harness();
  expect(
    await conflict.run([
      'versions',
      '--args',
      JSON.stringify(args),
      '--op.documentId',
      generateResourceId('document'),
    ]),
  ).toBe(64);
  expect(conflict.err.join('')).toContain('conflict');
  expect(conflict.dispatch).not.toHaveBeenCalled();
});

test('stdin schema field is reserved for boolean fd0 option and args text never opts in', async () => {
  const h = harness();
  expect(await h.run(['exec', '--args', '{"stdin":"provided"}', 'cat'])).toBe(0);
  expect(h.dispatch.mock.calls[0]).toMatchObject([
    { arguments: { command: 'cat', stdin: 'provided' } },
    { stdin: false },
  ]);
  const reserved = harness();
  expect(await reserved.run(['exec', '-i', 'cat'])).toBe(0);
  expect(reserved.dispatch.mock.calls[0]).toMatchObject([
    { arguments: { command: 'cat' } },
    { stdin: true },
  ]);
  const help = harness();
  await help.run(['exec', '--help']);
  expect(help.out.join('')).toContain('-i, --stdin');
  expect(help.out.join('')).not.toContain('--stdin <');
});

test('every exec call asks for no image blocks, since binary files reach the CLI as downloads', async () => {
  const h = harness();
  expect(await h.run(['exec', 'cat img/logo.png'])).toBe(0);
  expect(h.dispatch.mock.calls[0]?.[0]).toMatchObject({
    tool: 'exec',
    arguments: { command: 'cat img/logo.png', attachImages: false },
  });
  const args = harness();
  expect(await args.run(['exec', '--args', '{"attachImages":true}', 'cat img/logo.png'])).toBe(64);
  expect(args.err.join('')).toContain('attachImages');
  expect(args.dispatch).not.toHaveBeenCalled();
  const search = harness();
  expect(await search.run(['search', '--query', 'logo'])).toBe(0);
  expect(search.dispatch.mock.calls[0]?.[0]?.arguments).not.toHaveProperty('attachImages');
  const help = harness();
  await help.run(['exec', '--help']);
  expect(help.out.join('')).toContain('--advise');
  expect(help.out.join('')).not.toContain('attachImages');
  expect(help.out.join('')).toContain(
    'In a Cloud brain, a binary file the command names, such as an image or PDF, is downloaded to a new temporary folder on this computer',
  );
  expect(help.out.join('')).toContain("with --json, its filesRead entry's localPath does");
});

const BASE_EXEC_ARGUMENTS = '`command`, `stdin`, `summary`, `rerun`, `advise`, `cwd`, `brain`';

function hostRefusing(refusal: string, ran = { stdout: 'hi\n', exitCode: 3 }) {
  const out: string[] = [];
  const err: string[] = [];
  const dispatch = vi.fn(async (call: ForwardedToolCall) =>
    Object.hasOwn(call.arguments, 'attachImages')
      ? {
          content: [{ type: 'text' as const, text: `Input validation error: ${refusal}` }],
          isError: true,
        }
      : { content: [], structuredContent: ran },
  );
  const cli = createBrainCommand({
    name: 'test-ok',
    version: '1.2.3',
    cwd: '/invoked',
    dispatch,
    io: { out: (text) => out.push(text), err: (text) => err.push(text) },
  });
  return { ...cli, dispatch, out, err };
}

test('exec on a host that predates attachImages runs the command once without it and exits with the shell status', async () => {
  const host = hostRefusing(
    `Invalid arguments for tool exec: \`exec\` does not take \`attachImages\`. It takes ${BASE_EXEC_ARGUMENTS}. Nothing ran.`,
  );
  expect(await host.run(['exec', '--summary', 'Greet', 'echo hi'])).toBe(3);
  expect(host.dispatch).toHaveBeenCalledTimes(2);
  expect(host.dispatch.mock.calls[0]?.[0].arguments).toEqual({
    command: 'echo hi',
    summary: 'Greet',
    attachImages: false,
  });
  expect(host.dispatch.mock.calls[1]?.[0]).toMatchObject({
    tool: 'exec',
    arguments: { command: 'echo hi', summary: 'Greet' },
  });
  expect(host.dispatch.mock.calls[1]?.[0].arguments).not.toHaveProperty('attachImages');
  expect(host.out.join('')).toBe('hi\n');
  expect(host.err.join('')).toBe('');
  const json = hostRefusing(
    `Invalid arguments for tool exec: \`exec\` does not take \`attachImages\`. It takes ${BASE_EXEC_ARGUMENTS}. Nothing ran.`,
    { stdout: '', exitCode: 1 },
  );
  expect(await json.run(['exec', '--json', 'cat img/logo.png'])).toBe(1);
  expect(JSON.parse(json.out.join(''))).toEqual({ stdout: '', exitCode: 1 });
});

test.each([
  `Invalid arguments for tool exec: \`exec\` does not take \`advise\`, \`attachImages\`. It takes \`command\`. Nothing ran.`,
  'Invalid arguments for tool exec: Too big: expected string to have <=100 characters',
])('exec keeps any other refusal, without a second call: %s', async (refusal) => {
  const host = hostRefusing(refusal);
  expect(await host.run(['exec', 'echo hi'])).toBe(64);
  expect(host.dispatch).toHaveBeenCalledOnce();
  expect(host.err.join('')).toContain(refusal);
});

test('the help summary lists every brain tool and no longer limits exec to text files', async () => {
  const help = harness();
  expect(await help.run(['--help'])).toBe(0);
  const text = help.out.join('');
  const line = (label: string) =>
    new RegExp(`${label} +([\\s\\S]*?)\\.\\n`).exec(text)?.[1]?.split(/,\s*/) ?? [];
  expect(line('Tools').sort()).toEqual(
    brainToolDefinitions()
      .map((tool) => tool.name)
      .filter((name) => !CLI_ONLY_TOOLS.has(name))
      .sort(),
  );
  expect(text).toContain('Bulk import: upload adds one file at a time.');
  expect(text).not.toContain('exec writes text files only');
});

test('the help summary lists imported folders and making a folder a brain as supported, and no folder as unsupported', async () => {
  const help = harness();
  expect(await help.run(['--help'])).toBe(0);
  const text = help.out.join('');
  const supported = text.slice(text.indexOf('Supported now:'), text.indexOf('Not supported yet:'));
  const unsupported = text.slice(text.indexOf('Not supported yet:'));
  expect(supported).toMatch(/imported\s+into\s+OpenKnowledge,/);
  expect(supported).toMatch(/brains create_local --op\.source\s+existing --op\.folder PATH/);
  expect(supported).toMatch(/Choose a brain with --brain/);
  expect(supported).toMatch(/--op\.name sets its display name/);
  expect(supported).toMatch(/such as --op\.folder\./);
  expect(unsupported).not.toMatch(/ok tools/);
  expect(
    unsupported.split('\n  - ').filter((bullet) => /folder/i.test(bullet.split('\n')[0] ?? '')),
  ).toEqual([]);
});

test('brains create_local takes a local folder brain as --op flags, with no idempotency key', async () => {
  const h = harness();
  expect(
    await h.run([
      'brains',
      'create_local',
      '--op.source',
      'new',
      '--op.folder',
      '/Users/ana/Documents/OpenKnowledge/Research',
      '--op.name',
      'Research notes',
    ]),
  ).toBe(0);
  expect(h.err.join('')).not.toContain('Idempotency key');
  expect(h.dispatch.mock.calls[0]?.[0]).toMatchObject({
    tool: 'brains',
    arguments: {
      op: {
        kind: 'create_local',
        source: 'new',
        folder: '/Users/ana/Documents/OpenKnowledge/Research',
        name: 'Research notes',
      },
    },
  });
  expect(h.dispatch.mock.calls[0]?.[0]?.arguments.op).not.toHaveProperty('idempotencyKey');
  const invalid = harness();
  expect(
    await invalid.run(['brains', 'create_local', '--op.source', 'old', '--op.folder', 'x']),
  ).toBe(64);
  expect(invalid.dispatch).not.toHaveBeenCalled();
});

test('exec command help points paths at --workdir and leaves the brain limits to its option line', async () => {
  const text = await helpText(['exec']);
  const argument = /Arguments: command (.*?) Options:/.exec(text)?.[1] ?? '';
  const workdir = /-w, --workdir <value> (.*?) (?:-[a-zA-Z], )?--[a-z]/.exec(text)?.[1] ?? '';
  expect(argument).toMatch(
    /^One shell command against the brain, after all CLI options; quote it whole unless/,
  );
  expect(argument).toContain('Paths resolve relative to -w, --workdir.');
  expect(argument).toContain('.openknowledge/ paths are reserved');
  expect(argument).not.toMatch(/\bcwd\b/);
  expect(argument).not.toMatch(/brain root|nothing outside/);
  expect(workdir).toMatch(/defaults to that brain's root/);
  expect(workdir).toMatch(/nothing outside it is reachable/);
});

describe('generated nested operations', () => {
  for (const tool of [...brainToolJsonSchemas(), ...cloudApiToolJsonSchemas()]) {
    if (CLI_ONLY_TOOLS.has(tool.name)) continue;
    const op = tool.inputSchema.properties?.op;
    if (!op || typeof op !== 'object') continue;
    for (const branch of op.oneOf ?? []) {
      if (typeof branch !== 'object') continue;
      const kind = branch.properties?.kind;
      if (!kind || typeof kind !== 'object' || typeof kind.const !== 'string') continue;
      test(`${tool.name} ${kind.const} help and branch schema are generated`, async () => {
        const h = harness();
        expect(await h.run([tool.name, kind.const, '--schema'])).toBe(0);
        const schema = JSON.parse(h.out.join(''));
        expect(schema.properties.op).toEqual(branch);
        expect(schema.required).toContain('op');
        const output = harness();
        expect(await output.run([tool.name, kind.const, '--output-schema'])).toBe(0);
        expect(JSON.parse(output.out.join(''))).toEqual(tool.outputSchema);
        expect(output.dispatch).not.toHaveBeenCalled();
        const help = harness();
        expect(await help.run([tool.name, kind.const, '--help'])).toBe(0);
        expect(help.out.join('')).toContain('--args');
        expect(h.dispatch).not.toHaveBeenCalled();
        const text = help.out.join('').replace(/\s+/g, ' ');
        expect(/--op <value> (.*?) --op\./.exec(text)?.[1] ?? '').not.toMatch(/Required/);
        for (const [field, node] of Object.entries(branch.properties ?? {})) {
          if (typeof node !== 'object' || field === 'kind' || node.type === 'boolean') continue;
          const line = new RegExp(`--op\\.${field} <value> (.*?)(?= --[a-zA-Z]|$)`).exec(text)?.[1];
          expect(line, `--op.${field} in ${tool.name} ${kind.const} help`).toBeDefined();
          const generated = (line ?? '').replace((node.description ?? '').replace(/\s+/g, ' '), '');
          for (const bound of [
            node.maximum,
            node.minimum,
            node.exclusiveMaximum,
            node.exclusiveMinimum,
            node.maxLength,
            node.minLength,
            node.maxItems,
            node.minItems,
          ])
            if (typeof bound === 'number' && Math.abs(bound) < Number.MAX_SAFE_INTEGER)
              expect(generated, `${field}: ${line}`).toContain(String(bound));
          if (typeof node.format === 'string') expect(generated, field).toContain(node.format);
        }
      });
    }
  }
});

test('a Cloud API command sends its tool, brain and read-only flag to the dispatcher', async () => {
  const h = harness();
  expect(await h.run(['brains', 'get', '--brain', 'acme/docs'])).toBe(0);
  expect(h.dispatch).toHaveBeenCalledWith(
    expect.objectContaining({
      tool: 'brains',
      arguments: { brain: 'acme/docs', op: { kind: 'get' } },
      readOnly: true,
    }),
    expect.anything(),
  );
});

test('read_asset --out sends a read-only call without it and passes the save path, resolved from the invocation folder', async () => {
  const h = harness();
  expect(
    await h.run([
      '--cwd',
      'shots',
      'read_asset',
      '--path',
      'img/logo.png',
      '--brain',
      'acme/docs',
      '--out',
      'logo-copy.png',
    ]),
  ).toBe(0);
  expect(h.dispatch).toHaveBeenCalledWith(
    expect.objectContaining({
      tool: 'read_asset',
      arguments: { path: 'img/logo.png', brain: 'acme/docs' },
      readOnly: true,
    }),
    expect.objectContaining({ cwd: 'shots', out: '/invoked/shots/logo-copy.png' }),
  );
  const plain = harness();
  expect(await plain.run(['read_asset', '--path', 'img/logo.png'])).toBe(0);
  expect(plain.dispatch).toHaveBeenCalledWith(
    expect.anything(),
    expect.not.objectContaining({ out: expect.anything() }),
  );
});

test('brains lists without an op and runs a Cloud operation with one', async () => {
  const h = harness();
  expect(await h.run(['brains'])).toBe(0);
  expect(await h.run(['brains', 'get', '--brain', 'acme/docs'])).toBe(0);
  expect(h.dispatch.mock.calls.map(([call]) => [call.tool, call.arguments])).toEqual([
    ['brains', {}],
    ['brains', { brain: 'acme/docs', op: { kind: 'get' } }],
  ]);
});

test('the earlier --args key project is refused with only a sentence naming the current one, and nothing is sent', async () => {
  const h = harness();
  expect(await h.run(['exec', '--args', '{"project":"acme/docs"}', 'pwd'])).toBe(64);
  expect(h.err.join('')).toBe(
    'This version no longer accepts `project`, the earlier name of `brain`. Pass --brain, or `brain` in --args.\n',
  );
  expect(h.dispatch).not.toHaveBeenCalled();
});

test('--args naming the brain routes the call as --brain does', async () => {
  const h = harness();
  expect(await h.run(['exec', '--args', '{"brain":"acme/docs"}', 'pwd'])).toBe(0);
  expect(await h.run(['exec', '--brain', 'acme/docs', 'pwd'])).toBe(0);
  const [byArgs, byFlag] = h.dispatch.mock.calls;
  expect(byArgs?.[0].arguments).toMatchObject({ command: 'pwd', brain: 'acme/docs' });
  expect(byFlag?.[0].arguments).toEqual(byArgs?.[0].arguments);
  expect(byArgs?.[1]).toMatchObject({ brain: 'acme/docs' });
});

test('every catalog field has a flag or an explicit exec operand/stdin presentation mapping', () => {
  const h = harness();
  const paths = (value: unknown, prefix = ''): string[] => {
    if (!value || typeof value !== 'object') return [];
    const node = value as {
      properties?: Record<string, unknown>;
      oneOf?: unknown[];
      anyOf?: unknown[];
    };
    return [
      ...Object.entries(node.properties ?? {}).flatMap(([key, child]) => {
        const path = prefix ? `${prefix}.${key}` : key;
        return [path, ...paths(child, path)];
      }),
      ...[...(node.oneOf ?? []), ...(node.anyOf ?? [])].flatMap((branch) => paths(branch, prefix)),
    ];
  };
  for (const definition of [...brainToolJsonSchemas(), ...cloudApiToolJsonSchemas()]) {
    if (CLI_ONLY_TOOLS.has(definition.name)) continue;
    const command = h.command.commands.find((entry) => entry.name() === definition.name);
    expect(command).toBeDefined();
    const flags = command?.options.map((option) => option.long);
    for (const path of new Set(paths(definition.inputSchema))) {
      if (definition.name === 'exec' && path === 'command') {
        expect(command?.registeredArguments[0]?.name()).toBe('command');
      } else if (definition.name === 'exec' && path === 'attachImages') {
        expect(flags).not.toContain('--attachImages');
      } else expect(flags).toContain(path === 'cwd' ? '--workdir' : `--${path}`);
    }
  }
});

test.each([
  ['versions', 'list_document', { documentId: DOCUMENT_ID }],
  ['versions', 'restore_document', { documentId: DOCUMENT_ID, version: 'v1' }],
  ['versions', 'list_asset', { assetId: ASSET_ID }],
  ['versions', 'get_asset', { assetId: ASSET_ID, version: VERSION_ID }],
  ['versions', 'restore_asset', { assetId: ASSET_ID, version: VERSION_ID, ifMatch: '"sha256-00"' }],
  ['skills', 'list', {}],
  ['skills', 'import', { source: 'owner/repo', skill: 'writer' }],
  ['skill_registry', 'search', { query: 'research' }],
  ['comments', 'list', {}],
  ['comments', 'get', { threadId: 'thread' }],
  [
    'comments',
    'create',
    { path: 'a.md', target: { kind: 'document' }, visibility: 'shared', body: 'Review' },
  ],
  [
    'comments',
    'create',
    {
      path: 'a.md',
      target: { kind: 'text', quote: 'text', prefix: 'before', suffix: 'after' },
      visibility: 'private',
      body: 'Review',
    },
  ],
  [
    'comments',
    'create',
    {
      path: 'a.md',
      target: { kind: 'property', key: 'tags', path: ['tags', 0] },
      visibility: 'shared',
      body: 'Review',
    },
  ],
  ['comments', 'update', { threadId: 'thread', status: 'resolved' }],
  ['comments', 'update', { threadId: 'thread', status: 'open' }],
  ['comments', 'create_message', { threadId: 'thread', body: 'Reply' }],
  ['comments', 'update_message', { threadId: 'thread', messageId: 'message', body: 'Edit' }],
  ['comments', 'delete_message', { threadId: 'thread', messageId: 'message' }],
])(
  'actual nested %s %s args dispatch once after catalog validation',
  async (tool, kind, fields) => {
    const h = harness();
    expect(await h.run([tool, kind, '--args', JSON.stringify({ op: { kind, ...fields } })])).toBe(
      0,
    );
    expect(h.dispatch).toHaveBeenCalledOnce();
    expect(h.dispatch.mock.calls[0]?.[0]).toMatchObject({
      tool,
      arguments: { op: { kind, ...fields } },
    });
  },
);

test('versions restore_asset takes a stored file’s ifMatch as a flag', async () => {
  const h = harness();
  expect(
    await h.run([
      'versions',
      'restore_asset',
      '--op.assetId',
      ASSET_ID,
      '--op.version',
      VERSION_ID,
      '--op.ifMatch',
      '"sha256-00"',
    ]),
  ).toBe(0);
  expect(h.dispatch.mock.calls[0]?.[0]).toMatchObject({
    tool: 'versions',
    arguments: {
      op: { kind: 'restore_asset', assetId: ASSET_ID, version: VERSION_ID, ifMatch: '"sha256-00"' },
    },
  });
});

test.each([
  ['list_asset', ['--op.assetId', ASSET_ID, '--op.includeDownloadLink'], { assetId: ASSET_ID }],
  [
    'get_asset',
    ['--op.assetId', ASSET_ID, '--op.version', VERSION_ID, '--op.includeDownloadLink'],
    { assetId: ASSET_ID, version: VERSION_ID },
  ],
])(
  'versions %s asks for version links with a bare --op.includeDownloadLink',
  async (kind, flags, op) => {
    const h = harness();
    expect(await h.run(['versions', kind, ...flags])).toBe(0);
    expect(h.dispatch.mock.calls[0]?.[0]).toMatchObject({
      tool: 'versions',
      arguments: { op: { kind, ...op, includeDownloadLink: true } },
    });
  },
);

test.each([
  ['versions', 'list_asset', '--op.path', 'img/a.png'],
  ['versions', 'get_asset', '--op.path', 'img/a.png', '--op.version', VERSION_ID],
  [
    'versions',
    'list_asset',
    '--args',
    JSON.stringify({ op: { kind: 'list_asset', path: 'a.png' } }),
  ],
])('a stored file’s versions named by path fail before I/O %j', async (...argv) => {
  const h = harness();
  expect(await h.run(argv)).not.toBe(0);
  expect(h.dispatch).not.toHaveBeenCalled();
});

test('versions named by path in --args are told to look the assetId up with read_asset', async () => {
  const h = harness();
  const argv = [
    'versions',
    'list_asset',
    '--args',
    JSON.stringify({ op: { kind: 'list_asset', path: 'a.png' } }),
  ];
  expect(await h.run(argv)).toBe(64);
  expect(h.dispatch).not.toHaveBeenCalled();
  expect(h.err.join('')).toContain('read_asset');
});

test.each([
  ['exec', '--args', '{bad', 'cat'],
  ['exec', '--args', '[]', 'cat'],
  ['exec', '-i', '--args', '{"stdin":"text"}', 'cat'],
  ['comments', 'create', '--op.target', '{"kind":"document"}', '--op.target.kind', 'text'],
])('malformed args and intersecting field sources fail before I/O %j', async (...argv) => {
  const h = harness();
  expect(await h.run(argv)).toBe(64);
  expect(h.dispatch).not.toHaveBeenCalled();
  expect(h.local).not.toHaveBeenCalled();
});

test('legacy skill selection alias reuses the generated nested schema field', async () => {
  const h = harness();
  expect(await h.run(['skills', 'import', 'owner/repo', '--skill', 'chosen', '--op.replace'])).toBe(
    0,
  );
  expect(h.dispatch.mock.calls[0]?.[0]).toMatchObject({
    arguments: {
      op: { kind: 'import', source: 'owner/repo', skill: 'chosen', replace: true },
    },
  });
});

test('root explicit selector stays in context even for the empty brains input schema', async () => {
  const h = harness();
  expect(await h.run(['--brain', 'projects/alpha', 'brains'])).toBe(0);
  expect(h.dispatch.mock.calls[0]).toMatchObject([{ arguments: {} }, { brain: 'projects/alpha' }]);
});

test('flags for another operation are refused instead of silently stripped by Zod', async () => {
  const h = harness();
  expect(
    await h.run(['versions', '--op.ifMatch', 'x', 'list_document', '--op.documentId', DOCUMENT_ID]),
  ).toBe(64);
  expect(h.dispatch).not.toHaveBeenCalled();
});

test('a source import takes no destination, and the skill alias retains canonical conflict checks', async () => {
  const h = harness();
  expect(await h.run(['skills', 'import', 'owner/repo', '--brain', 'projects/alpha'])).toBe(0);
  expect(h.dispatch.mock.calls[0]?.[0]).toMatchObject({
    arguments: { op: { kind: 'import', source: 'owner/repo' }, brain: 'projects/alpha' },
  });
  for (const argv of [
    ['skills', 'import', 'owner/repo', '--path', '.claude/skills'],
    ['skills', 'import', 'owner/repo', '--skill', 'one', '--op.skill', 'two'],
    [
      'skills',
      'import',
      '--args',
      '{"op":{"name":"writer","files":[{"path":"SKILL.md","text":"x"}]}}',
    ],
  ]) {
    const invalid = harness();
    expect(await invalid.run(argv)).toBe(64);
    expect(invalid.dispatch).not.toHaveBeenCalled();
  }
});

test('search takes no --scope; it belongs to skills import storage alone', async () => {
  const h = harness();
  expect(await h.run(['search', '--scope', 'global', '--query', 'x'])).toBe(64);
  expect(h.dispatch).not.toHaveBeenCalled();
});

test('a read-only operation takes no --summary, and a write keeps it', async () => {
  const read = harness();
  expect(await read.run(['skills', 'list', '--summary', 'Noted'])).toBe(64);
  expect(read.dispatch).not.toHaveBeenCalled();
  const write = harness();
  expect(await write.run(['skills', 'import', 'owner/repo', '--op.summary', 'Add x'])).toBe(0);
  expect(write.dispatch.mock.calls[0]?.[0]).toMatchObject({
    arguments: { op: { summary: 'Add x' } },
  });
});

test('every brain command and operation offers --json, and keeps --format out of help', () => {
  const { command } = harness();
  const missing: string[] = [];
  const shown: string[] = [];
  const visit = (entry: Command, path: string) => {
    const flags = new Map(entry.options.map((option) => [option.long, option]));
    if (!flags.has('--json') || !flags.has('--format')) missing.push(path);
    if (flags.get('--json')?.hidden !== false || flags.get('--format')?.hidden !== true)
      shown.push(path);
    for (const child of entry.commands) visit(child, `${path} ${child.name()}`);
  };
  for (const tool of command.commands) visit(tool, tool.name());
  expect(command.commands.length).toBeGreaterThan(10);
  expect(missing).toEqual([]);
  expect(shown).toEqual([]);
});

function settingsToolHarness() {
  const input = z.object({
    op: z.discriminatedUnion('kind', [
      z.strictObject({ kind: z.literal('get') }),
      settingsChangeSchema(BRAIN_SETTINGS).extend({ kind: z.literal('update') }),
    ]),
  });
  const dispatch = vi.fn(async () => ({ content: [], structuredContent: {} }));
  const out: string[] = [];
  const err: string[] = [];
  const cli = createBrainCommand({
    name: 'test-ok',
    version: '1.2.3',
    cwd: '/invoked',
    dispatch,
    io: { out: (text) => out.push(text), err: (text) => err.push(text) },
    definitions: [
      {
        name: 'settings',
        config: {
          description: 'Read and change a brain’s settings.',
          inputSchema: input,
          annotations: {},
        },
      },
    ],
    schemas: [
      {
        name: 'settings',
        inputSchema: input['~standard'].jsonSchema.input({ target: 'draft-2020-12' }),
        outputSchema: {},
      },
    ],
  });
  return { ...cli, dispatch, out, err };
}

test('a setting whose name holds a dot is set by its own flag and sent under that one name', async () => {
  const h = settingsToolHarness();

  expect(
    await h.run([
      'settings',
      'update',
      '--op.set.validation.links',
      'off',
      '--op.set.content.attachmentFolderPath',
      '/media',
    ]),
  ).toBe(0);

  expect(h.err.join('')).toBe('');
  expect(h.dispatch.mock.calls[0]?.[0]).toMatchObject({
    tool: 'settings',
    arguments: {
      op: {
        kind: 'update',
        set: { 'validation.links': 'off', 'content.attachmentFolderPath': '/media' },
      },
    },
  });
});

test.each(['warning', 'error'])(
  'a script that still passes the retired Broken internal links level %s sends on',
  async (level) => {
    const h = settingsToolHarness();

    expect(await h.run(['settings', 'update', '--op.set.validation.links', level])).toBe(0);

    expect(h.err.join('')).toBe('');
    expect(h.dispatch.mock.calls[0]?.[0]).toMatchObject({
      tool: 'settings',
      arguments: { op: { kind: 'update', set: { 'validation.links': 'on' } } },
    });
  },
);

test('a nullable text flag is taken as typed', () => {
  const command = new Command('note');
  const read = addSchemaOptions(
    command,
    { type: 'object', properties: { label: { anyOf: [{ type: 'string' }, { type: 'null' }] } } },
    'note',
  );
  command.parse(['--label', '123'], { from: 'user' });
  expect(read({}, undefined)).toEqual({ label: '123' });
});

async function helpText(argv: string[]): Promise<string> {
  const h = harness();
  expect(await h.run([...argv, '--help'])).toBe(0);
  return h.out.join('').replace(/\s+/g, ' ');
}

test.each([
  { kind: 'get', status: 'pending' },
  { kind: 'resend', status: 'pending' },
  { kind: 'get_my', status: 'pending' },
  { kind: 'accept_my', status: 'accepted' },
  { kind: 'decline_my', status: 'declined' },
  { kind: 'delete', status: 'canceled' },
])(
  'invitations $kind dispatches without a token and prints the invitation as JSON',
  async ({ kind, status }) => {
    const help = await helpText(['invitations', kind]);
    expect(help).toContain('--op.invitationId');
    expect(help).not.toContain('--op.token');
    const sender = !kind.endsWith('_my');
    expect(help.includes('--op.workspaceId')).toBe(sender);

    const h = harness();
    const answer = {
      id: 'inv_1',
      status,
      ...(kind === 'resend' && {
        emailDelivery: 'sent',
        invitationUrl: 'https://example.com/invite/inv_1',
      }),
      ...(kind === 'accept_my'
        ? { kind: 'document', url: 'https://example.com/docs/plan' }
        : { kind: 'workspace' }),
    };
    h.dispatch.mockResolvedValueOnce({ content: [], structuredContent: answer });
    const workspace = sender ? ['--op.workspaceId', 'acme'] : [];
    expect(
      await h.run(['invitations', kind, '--op.invitationId', 'inv_1', ...workspace, '--json']),
    ).toBe(0);
    expect(h.dispatch).toHaveBeenCalledWith(
      expect.objectContaining({
        tool: 'invitations',
        arguments: {
          op: { kind, invitationId: 'inv_1', ...(sender && { workspaceId: 'acme' }) },
        },
        readOnly: kind === 'get' || kind === 'get_my',
      }),
      expect.anything(),
    );
    expect(JSON.parse(h.out.join(''))).toEqual(answer);
  },
);

test('invitations exposes only workspace and recipient commands', () => {
  const invitations = harness().command.commands.find(
    (command) => command.name() === 'invitations',
  );
  expect(invitations?.commands.map((command) => command.name()).sort()).toEqual([
    'accept_my',
    'create',
    'decline_my',
    'delete',
    'get',
    'get_my',
    'list',
    'list_my',
    'resend',
    'update',
  ]);
});

test('invitations create uses role on workspace offers', async () => {
  const help = await helpText(['invitations', 'create']);
  expect(help).toContain('--op.role');
  expect(help).not.toContain('--op.workspaceRole');
  const h = harness();
  expect(
    await h.run([
      'invitations',
      'create',
      '--op.workspaceId',
      'acme',
      '--op.email',
      'ana@example.com',
      '--op.role',
      'admin',
    ]),
  ).toBe(0);
  expect(h.dispatch.mock.calls[0]?.[0]).toMatchObject({
    tool: 'invitations',
    arguments: { op: { kind: 'create', workspaceId: 'acme', role: 'admin' } },
    readOnly: false,
  });
});

test('invitations update addresses the workspace and invitation and takes role', async () => {
  const help = await helpText(['invitations', 'update']);
  expect(help).not.toContain('--op.workspaceRole');
  expect(help).toContain('--op.workspaceId');
  expect(help).toContain('--op.role');
  const h = harness();
  expect(
    await h.run([
      'invitations',
      'update',
      '--op.invitationId',
      'inv_1',
      '--op.workspaceId',
      'ws_1',
      '--op.role',
      'admin',
    ]),
  ).toBe(0);
  expect(h.dispatch.mock.calls[0]?.[0]?.arguments).toEqual({
    op: { kind: 'update', workspaceId: 'ws_1', invitationId: 'inv_1', role: 'admin' },
  });
});

test('invitations list filters workspace invitations by brain and document', async () => {
  const help = await helpText(['invitations', 'list']);
  expect(help).toContain('--brain');
  expect(help).toContain('--op.documentId');
  expect(help).not.toContain('--op.brainId');
  const h = harness();
  expect(
    await h.run([
      'invitations',
      'list',
      '--op.workspaceId',
      'acme',
      '--brain',
      'acme/wine',
      '--op.documentId',
      DOCUMENT_ID,
    ]),
  ).toBe(0);
  expect(h.dispatch.mock.calls[0]?.[0]).toMatchObject({
    tool: 'invitations',
    arguments: {
      brain: 'acme/wine',
      op: { kind: 'list', workspaceId: 'acme', documentId: DOCUMENT_ID },
    },
    readOnly: true,
  });
});

test('invitations create help offers only the workspace invitations it can send', async () => {
  const help = await helpText(['invitations', 'create']);
  const description = /\[options\] (.*?) Options:/.exec(help)?.[1] ?? '';
  expect(description).toMatch(/^Invite a person by email to a workspace;/);
  expect(description).toContain('refused with ALREADY_INVITED');
  expect(description).toContain('on INVITATION_LIMIT report when to retry');
  expect(description).not.toMatch(/\bfile\b/);
});

test('tool help marks required flags, lists enums and describes JSON values by shape', async () => {
  const create = await helpText(['brains', 'create']);
  expect(create).toMatch(/--op\.name <value> Display name of the brain\.[^-]* Required\./);
  expect(create).not.toMatch(/--op\.idempotencyKey <value> [^-]*Required\./);
  expect(create).not.toContain('--op.source');
  const createLocal = await helpText(['brains', 'create_local']);
  expect(createLocal).toMatch(/--op\.source <value> [^-]*Values: new, existing\. Required\./);
  expect(createLocal).toMatch(/--op\.folder <value> [^-]*Required\./);
  const members = await helpText(['members', 'add']);
  expect(members).toContain(
    '--op.members <value> Include each workspace member at most once. Set `role` to `viewer`, `editor` or `owner`. JSON array of {userId, role}. 1 to 1000 items. Required.',
  );
  expect(members).toContain('--brain <value> Use name or scope/name; overrides app and cwd pins.');
  expect(members).not.toContain('pinned');
  const settingsTool = settingsToolHarness();
  expect(await settingsTool.run(['settings', 'update', '--help'])).toBe(0);
  const settings = settingsTool.out.join('').replace(/\s+/g, ' ');
  const links = BRAIN_SETTINGS.find((entry) => entry.name === 'validation.links');
  expect(settings).toContain(
    `--op.set.validation.links <value> ${links?.description} Values: off, on. --op.set.content.attachmentFolderPath`,
  );
  expect(settings).toMatch(
    /--op\.reset <value> [^-]*JSON array of values\. Values: validation\.links, content\.attachmentFolderPath\./,
  );
});

test('a flag that means different things per operation names each meaning in tool help', async () => {
  expect(await helpText(['versions'])).toMatch(
    /--op\.version <value> get_document: .* get_asset: /,
  );
  expect(await helpText(['versions', 'get_document'])).not.toMatch(
    /--op\.version <value> get_document: /,
  );
});

test('a const field is filled in when omitted', () => {
  const schema = {
    type: 'object',
    properties: {
      op: {
        type: 'object',
        properties: { version: { const: 1 }, text: { type: 'string' } },
        required: ['version', 'text'],
      },
    },
    required: ['op'],
  } as const;
  const flags = new Command('note');
  const readFlags = addSchemaOptions(flags, schema, 'note');
  flags.parse(['--op.text', 'hi'], { from: 'user' });
  expect(readFlags({}, undefined)).toEqual({ op: { text: 'hi', version: 1 } });
  const args = new Command('note');
  const readArgs = addSchemaOptions(args, schema, 'note');
  args.parse([], { from: 'user' });
  expect(readArgs({ op: { text: 'hi' } }, undefined)).toEqual({ op: { text: 'hi', version: 1 } });
});

test.each([
  {
    name: 'without ifMatch advises a guarded retry only after a read',
    extra: [],
    says: ['read the document first', 'If the document did not exist'],
  },
  {
    name: 'with ifMatch explains replay and expiry',
    extra: ['--op.ifMatch', `"sha256-${'7'.repeat(64)}"`],
    says: [
      'rerun it unchanged with --op.idempotencyKey',
      'the same --op.ifMatch',
      'text returns to that etag',
    ],
  },
])('a document edit $name', async ({ extra, says }) => {
  const h = harness();
  const argv = [
    'shared_with_me',
    'write_content',
    '--brain',
    '11111111-1111-4111-8111-111111111111',
    '--op.documentId',
    'doc_01jcx3r7m8e9fq2v5w6yz0abcd',
    '--op.content',
    'Added.',
    '--op.mode',
    'append',
    ...extra,
  ];
  expect(await h.run(argv)).toBe(0);
  const sent = h.dispatch.mock.calls[0]?.[0] as ForwardedToolCall | undefined;
  const key = (sent?.arguments.op as { idempotencyKey?: unknown } | undefined)?.idempotencyKey;
  expect(key).toMatch(/^[0-9a-f-]{36}$/);
  const notice = h.err.join('');
  expect(notice).toContain(`Idempotency key ${String(key)}.`);
  expect(notice).toContain('Cloud keeps edit keys for 10 minutes');
  expect(notice).toContain('even if the brain unloads');
  expect(notice).toContain('local server forgets them when it stops');
  expect(notice).toContain('write_outcome_unknown');
  expect(notice).toContain('precondition-failed (exit 65)');
  expect(notice).toContain('do not send it again');
  expect(notice).toContain('without --op.idempotencyKey and with --op.ifMatch');
  expect(notice).toContain('only if the document does not show the change');
  for (const text of says) expect(notice).toContain(text);
});

test('properties sends a fresh key and prints the flat flags for an exact retry', async () => {
  const args = [
    'properties',
    '--documentId',
    DOCUMENT_ID,
    '--set',
    '{"title":"One"}',
    '--ifMatch',
    `"sha256-${'8'.repeat(64)}"`,
  ];
  const first = harness();
  first.dispatch.mockRejectedValueOnce(new TypeError('Connection lost'));
  expect(await first.run(args)).toBe(1);
  const sent = first.dispatch.mock.calls[0]?.[0].arguments;
  const key = z.uuid().parse(sent?.idempotencyKey);
  const notice = first.err.join('');
  expect(notice).toContain(`rerun it unchanged with --idempotencyKey ${key}`);
  expect(notice).toContain('the same --ifMatch');
  expect(notice).not.toContain('--op.');

  const retry = harness();
  expect(await retry.run([...args, '--idempotencyKey', key])).toBe(0);
  expect(retry.dispatch.mock.calls[0]?.[0].arguments).toEqual(sent);
  expect(retry.err.join('')).not.toContain('Idempotency key');

  const fresh = harness();
  expect(await fresh.run(args)).toBe(0);
  expect(z.uuid().parse(fresh.dispatch.mock.calls[0]?.[0].arguments.idempotencyKey)).not.toBe(key);
});

test('undo prints the key it sends and the time limit on reusing it', async () => {
  const h = harness();
  expect(
    await h.run([
      'shared_with_me',
      'undo',
      '--brain',
      '11111111-1111-4111-8111-111111111111',
      '--op.documentId',
      DOCUMENT_ID,
      '--op.sessionId',
      'session-1',
    ]),
  ).toBe(0);
  const key = z
    .object({ idempotencyKey: z.uuid() })
    .parse(h.dispatch.mock.calls[0]?.[0].arguments.op).idempotencyKey;
  const notice = h.err.join('');
  expect(notice).toContain(`--op.idempotencyKey ${key}`);
  expect(notice).toContain('10 minutes');
});

test('a comment post without an idempotency key gets one the CLI prints for a safe retry', async () => {
  const h = harness();
  const base = ['comments', 'create_message', '--op.threadId', 'thread-1', '--op.body', 'Done.'];
  expect(await h.run(base)).toBe(0);
  const sent = h.dispatch.mock.calls[0]?.[0] as ForwardedToolCall | undefined;
  const key = (sent?.arguments.op as { idempotencyKey?: unknown } | undefined)?.idempotencyKey;
  expect(key).toMatch(/^[0-9a-f-]{36}$/);
  expect(h.err.join('')).toContain(`--op.idempotencyKey ${String(key)}`);
  const retried = harness();
  expect(await retried.run([...base, '--op.idempotencyKey', String(key)])).toBe(0);
  expect(retried.dispatch.mock.calls[0]?.[0]).toMatchObject({
    arguments: { op: { idempotencyKey: key } },
  });
  expect(retried.err.join('')).not.toContain('Idempotency key');
});
