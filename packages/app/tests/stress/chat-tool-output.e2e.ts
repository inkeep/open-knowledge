import type { Locator } from '@playwright/test';
import { expect } from './_helpers';
import { type ScriptedStep, says } from './scripted-chat-agent.test-helper';
import { test } from './scripted-chat-thread.test-helper';

type OutputBlock = 'markdown' | 'code' | 'json';

interface OutputCall {
  readonly kind: string;
  readonly text?: string;
  readonly path?: string;
  readonly diff?: {
    readonly path: string;
    readonly oldText: string | null;
    readonly newText: string;
  };
}

interface OutputRow extends OutputCall {
  readonly name?: string;
  readonly shows: OutputBlock;
  readonly json?: string;
}

interface DiffRow {
  readonly oldText: string | null;
  readonly newText: string;
  readonly lines: readonly string[];
}

const textBlock = (text: string) => ({ type: 'content', content: { type: 'text', text } });

const finishedCalls = (calls: readonly OutputCall[]): ScriptedStep[] =>
  calls.flatMap((call, index) => [
    {
      update: {
        sessionUpdate: 'tool_call',
        toolCallId: `call-${index}`,
        title: `Step ${index + 1}`,
        kind: call.kind,
        status: 'completed',
        content: [
          ...(call.diff === undefined ? [] : [{ type: 'diff', ...call.diff }]),
          ...(call.text === undefined ? [] : [textBlock(call.text)]),
        ],
        ...(call.path === undefined ? {} : { locations: [{ path: call.path }] }),
      },
    },
    says(`Step ${index + 1} is done.`),
  ]);

const HEADING_TEXT = '## Findings\nnothing yet';
const MANY_ITEMS = JSON.stringify({ items: Array.from({ length: 7_000 }, () => 0) });
const JSON_LIMIT = 20_000;

const OUTPUT_ROWS: readonly OutputRow[] = [
  { name: 'shell output', kind: 'execute', text: HEADING_TEXT, shows: 'code' },
  { kind: 'read', text: 'all 12 tests passed', path: 'notes/today.md', shows: 'markdown' },
  {
    kind: 'edit',
    text: 'saved',
    diff: { path: 'docs/intro.mdx', oldText: null, newText: 'Hello\n' },
    shows: 'markdown',
  },
  { kind: 'read', text: HEADING_TEXT, path: 'src/index.ts', shows: 'code' },
  { name: 'fenced code', kind: 'other', text: 'see:\n```\ncode\n```', shows: 'markdown' },
  { name: 'heading', kind: 'other', text: HEADING_TEXT, shows: 'markdown' },
  { name: 'three list items', kind: 'other', text: '- one\n- two\n- three', shows: 'markdown' },
  {
    name: 'table',
    kind: 'other',
    text: '| a | b |\n| --- | --- |\n| 1 | 2 |',
    shows: 'markdown',
  },
  { name: 'plain text', kind: 'other', text: 'all 12 tests passed', shows: 'code' },
  { kind: 'other', text: '- one\n- two', shows: 'code' },
  { kind: 'other', text: 'output:\n```\nstill streaming', shows: 'code' },
  { kind: 'other', text: '   ', shows: 'code' },
  { kind: 'other', text: '# title\n```\nopen', shows: 'code' },
  {
    kind: 'other',
    text: '{"ok":true,"n":[1,2]}',
    shows: 'json',
    json: '{\n  "ok": true,\n  "n": [\n    1,\n    2\n  ]\n}',
  },
  { kind: 'other', text: ' [1] ', shows: 'json', json: '[\n  1\n]' },
  { kind: 'other', text: '42', shows: 'code' },
  { kind: 'other', text: '"text"', shows: 'code' },
  { kind: 'other', text: '{not json', shows: 'code' },
  { kind: 'other', text: 'done', shows: 'code' },
  { name: 'many items', kind: 'other', text: MANY_ITEMS, shows: 'json' },
  { kind: 'other', text: '{"a":"```"}', shows: 'json', json: '{\n  "a": "```"\n}' },
];

const fortyLines = Array.from({ length: 40 }, (_, index) => `line ${index}`);

const DIFF_ROWS: readonly DiffRow[] = [
  { oldText: null, newText: 'one\ntwo\n', lines: ['+ one', '+ two'] },
  {
    oldText: fortyLines.join('\n'),
    newText: fortyLines.map((line) => (line === 'line 20' ? 'line twenty' : line)).join('\n'),
    lines: [
      '⋯ 17 unchanged lines',
      '  line 17',
      '  line 18',
      '  line 19',
      '- line 20',
      '+ line twenty',
      '  line 21',
      '  line 22',
      '  line 23',
      '⋯ 16 unchanged lines',
    ],
  },
  {
    oldText: 'a\nb\nc\nd\n',
    newText: 'a\nb\nc\nX\n',
    lines: ['  a', '  b', '  c', '- d', '+ X'],
  },
  { oldText: 'same\nlines\n', newText: 'same\nlines\n', lines: ['  same', '  lines'] },
  { oldText: null, newText: 'a\n\n', lines: ['+ a', '+ '] },
];

async function openEachCard(surface: Locator, count: number): Promise<Locator> {
  const cards = surface.getByTestId('agent-thread-tool-call');
  await expect(cards).toHaveCount(count);
  for (let index = 0; index < count; index += 1) {
    await cards.nth(index).getByRole('button', { expanded: false }).click();
  }
  await expect(surface.getByTestId('agent-thread-tool-body')).toHaveCount(count);
  return cards;
}

const codeLines = (block: Locator): Promise<string> =>
  block
    .locator('code')
    .evaluate((code) => Array.from(code.children, (line) => line.textContent).join('\n'));

test('an opened tool card shows its output as markdown, as code or as JSON', async ({
  withScriptedThread,
}) => {
  await withScriptedThread(
    { 'Show the output': finishedCalls(OUTPUT_ROWS) },
    async ({ surface, send }) => {
      await send('Show the output');
      const cards = await openEachCard(surface, OUTPUT_ROWS.length);
      const card = (name: string): Locator =>
        cards.nth(OUTPUT_ROWS.findIndex((row) => row.name === name));

      const blocks = await cards.evaluateAll((nodes) =>
        nodes.map((node) => {
          if (node.querySelector('[data-testid="agent-thread-tool-json"]') !== null) return 'json';
          if (node.querySelector('[data-testid="agent-thread-tool-markdown"]') !== null) {
            return 'markdown';
          }
          return 'code';
        }),
      );
      expect(blocks).toEqual(OUTPUT_ROWS.map((row) => row.shows));

      await expect(card('shell output').locator('pre')).toHaveText('## Findings nothing yet');
      await expect(card('plain text').locator('pre')).toHaveText('all 12 tests passed');
      await expect(card('heading').getByRole('heading', { name: 'Findings' })).toBeVisible();
      await expect(card('three list items').getByRole('listitem')).toHaveText([
        'one',
        'two',
        'three',
      ]);
      await expect(card('table').getByRole('cell')).toHaveText(['1', '2']);
      await expect(card('fenced code').locator('code')).toHaveText('code');

      for (const [index, row] of OUTPUT_ROWS.entries()) {
        if (row.json === undefined) continue;
        const block = cards.nth(index).getByTestId('agent-thread-tool-json');
        await expect.poll(() => codeLines(block), `the JSON of step ${index + 1}`).toBe(row.json);
        await expect(block.getByText('json', { exact: true })).toBeVisible();
      }

      const manyItems = card('many items').getByTestId('agent-thread-tool-json');
      await expect
        .poll(async () => {
          const text = await codeLines(manyItems);
          return { length: text.length, end: text.slice(-1) };
        })
        .toEqual({ length: JSON_LIMIT + 1, end: '…' });
    },
  );
});

test('a tool call that changed a file shows the changed lines with a little context', async ({
  withScriptedThread,
}) => {
  const calls = DIFF_ROWS.map(
    ({ oldText, newText }, index): OutputCall => ({
      kind: 'edit',
      diff: { path: `src/file-${index + 1}.ts`, oldText, newText },
    }),
  );
  await withScriptedThread(
    { 'Change the files': finishedCalls(calls) },
    async ({ surface, send }) => {
      await send('Change the files');
      const cards = await openEachCard(surface, DIFF_ROWS.length);
      const shown = await cards.evaluateAll((nodes) =>
        nodes.map((node) =>
          Array.from(node.querySelector('pre')?.children ?? [], (line) => line.textContent),
        ),
      );
      expect(shown).toEqual(DIFF_ROWS.map((row) => row.lines));
    },
  );
});

const UNREACHABLE_HINT =
  "The agent's OpenKnowledge tools couldn't reach the server. Ask the agent to try again, and if it keeps failing, start a new chat.";
const TIMEOUT_HINT =
  'The OpenKnowledge server took too long to answer, and the change may still have gone through. Ask the agent to check before trying again.';
const DENIED_HINT = 'You denied this. To let it run, ask the agent to try again and approve it.';
const NO_HINT = '';

interface FailedCall {
  readonly openKnowledge: boolean;
  readonly error?: string;
  readonly hint: string;
}

const writeFailed = (error: string | undefined, hint: string): FailedCall => ({
  openKnowledge: true,
  error,
  hint,
});

const testsFailed = (error: string): FailedCall => ({ openKnowledge: false, error, hint: NO_HINT });

const FAILED_CALLS: readonly FailedCall[] = [
  writeFailed('Error: Server unreachable: fetch failed', UNREACHABLE_HINT),
  writeFailed('Error: Server timed out: The operation was aborted due to timeout', TIMEOUT_HINT),
  writeFailed('Error: Server unreachable: The operation was aborted due to timeout', TIMEOUT_HINT),
  writeFailed('exec failed: The operation was aborted due to timeout', NO_HINT),
  testsFailed('Error: Server unreachable: fetch failed'),
  testsFailed('TypeError: fetch failed'),
  testsFailed('connect ECONNREFUSED 127.0.0.1:3000'),
  testsFailed("EACCES: permission denied, open '/etc/hosts'"),
  testsFailed('EPERM: operation not permitted'),
  testsFailed('Exceeded timeout of 5000 ms'),
  writeFailed(undefined, NO_HINT),
  writeFailed('Error: Document not found', NO_HINT),
  writeFailed('exit code 2', NO_HINT),
];

const failedCalls = (calls: readonly FailedCall[]): ScriptedStep[] =>
  calls.flatMap((call, index) => [
    {
      update: {
        sessionUpdate: 'tool_call',
        toolCallId: `failed-${index}`,
        title: call.openKnowledge ? 'mcp__openknowledge__write' : 'Run tests',
        kind: 'other',
        status: 'failed',
        ...(call.error === undefined ? {} : { content: [textBlock(call.error)] }),
        ...(call.openKnowledge
          ? {
              _meta: {
                claudeCode: {
                  toolName: 'mcp__openknowledge__write',
                  mcpServer: { name: 'openknowledge' },
                },
              },
            }
          : {}),
      },
    },
    says(`Step ${index + 1} failed.`),
  ]);

const ALLOW = { optionId: 'yes', name: 'Allow', kind: 'allow_once' };
const REJECT = { optionId: 'no', name: 'Reject', kind: 'reject_once' };

const askedCall = (
  title: string,
  options: readonly Readonly<Record<string, unknown>>[],
  after: readonly ScriptedStep[],
): ScriptedStep[] => {
  const toolCall = { toolCallId: title, title, kind: 'execute' };
  return [
    { update: { sessionUpdate: 'tool_call', ...toolCall, status: 'pending' } },
    { ask: { toolCall, options } },
    ...after,
  ];
};

const callUpdate = (title: string, status: string): ScriptedStep => ({
  update: {
    sessionUpdate: 'tool_call_update',
    toolCallId: title,
    status,
    content: [textBlock('Error: exit code 1')],
  },
});

test('a failed tool call says what to do about the failure', async ({ withScriptedThread }) => {
  await withScriptedThread(
    {
      'Save the notes': failedCalls(FAILED_CALLS),
      'Run the unit tests': askedCall(
        'Unit tests',
        [ALLOW, REJECT],
        [callUpdate('Unit tests', 'failed')],
      ),
      'Deploy the site': askedCall('Deploy', [ALLOW], [callUpdate('Deploy', 'failed')]),
      'Format the code': askedCall('Format', [ALLOW, REJECT], [callUpdate('Format', 'failed')]),
      'Build the docs': askedCall(
        'Build docs',
        [ALLOW, REJECT],
        [callUpdate('Build docs', 'failed'), { untilCancelled: true }],
      ),
      'Lint the code': askedCall(
        'Lint',
        [ALLOW, REJECT],
        [
          { gate: 'lint-started' },
          callUpdate('Lint', 'in_progress'),
          { gate: 'lint-finished' },
          callUpdate('Lint', 'completed'),
        ],
      ),
    },
    async ({ surface, send, openGate }) => {
      const cards = surface.getByTestId('agent-thread-tool-call');
      const help = surface.getByTestId('agent-thread-tool-failure-help');
      const card = (title: string) => cards.filter({ hasText: title });
      const hintOf = (title: string) => card(title).getByTestId('agent-thread-tool-failure-help');
      const allow = surface.getByRole('button', { name: 'Allow', exact: true });
      const deny = surface.getByTestId('agent-thread-permission-deny');
      const stop = surface.getByRole('button', { name: 'Stop' });

      await send('Save the notes');
      await expect(cards).toHaveCount(FAILED_CALLS.length);
      await expect(stop).toBeHidden();
      const hints = await cards.evaluateAll((nodes) =>
        nodes.map(
          (node) =>
            node.querySelector('[data-testid="agent-thread-tool-failure-help"] span')
              ?.textContent ?? '',
        ),
      );
      expect(hints).toEqual(FAILED_CALLS.map((call) => call.hint));

      await send('Run the unit tests');
      await expect(deny).toHaveText('Reject');
      await deny.click();
      await expect(hintOf('Unit tests')).toContainText(DENIED_HINT);

      await send('Deploy the site');
      await expect(deny).toHaveText('Deny');
      await deny.click();
      await expect(hintOf('Deploy')).toContainText(DENIED_HINT);

      await send('Format the code');
      await allow.click();
      await expect(card('Format')).toContainText('Error: exit code 1');
      await expect(hintOf('Format')).not.toContainText(DENIED_HINT);

      await send('Build the docs');
      await expect(deny).toBeVisible();
      await stop.click();
      await expect(card('Build docs')).toContainText('Error: exit code 1');
      await expect(stop).toBeHidden();
      await expect(hintOf('Build docs')).not.toContainText(DENIED_HINT);

      await send('Lint the code');
      await deny.click();
      const lint = card('Lint');
      await expect(lint).toContainText('pending');
      await expect(lint.getByRole('button')).toHaveCount(0);
      openGate('lint-started');
      await lint.getByRole('button', { expanded: false }).click();
      await expect(lint).toContainText('Error: exit code 1');
      await expect(hintOf('Lint')).toHaveCount(0);
      openGate('lint-finished');
      await expect(stop).toBeHidden();
      await expect(lint).toContainText('Error: exit code 1');
      await expect(hintOf('Lint')).toHaveCount(0);
      await expect(help.filter({ hasText: DENIED_HINT })).toHaveCount(2);
    },
  );
});
