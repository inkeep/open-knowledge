import { OPEN_KNOWLEDGE_MCP_TOOLS } from '@inkeep/openknowledge-core';
import type { Locator } from '@playwright/test';
import { expect } from './_helpers';
import { type ScriptedStep, says } from './scripted-chat-agent.test-helper';
import { test } from './scripted-chat-thread.test-helper';

interface RowCall {
  readonly title: string;
  readonly kind: string;
  readonly rawInput?: unknown;
  readonly tool?: string;
  readonly server?: string;
}

interface Row {
  readonly call: RowCall;
  readonly label: string;
  readonly preview?: string;
  readonly icon: string;
}

const claudeMeta = ({ tool, server }: RowCall) =>
  tool === undefined
    ? {}
    : {
        _meta: {
          claudeCode: {
            toolName: tool,
            ...(server === undefined ? {} : { mcpServer: { name: server } }),
          },
        },
      };

const finishedCalls = (calls: readonly RowCall[]): ScriptedStep[] =>
  calls.flatMap((call, index) => [
    {
      update: {
        sessionUpdate: 'tool_call',
        toolCallId: `call-${index}`,
        title: call.title,
        kind: call.kind,
        status: 'completed',
        ...(call.rawInput === undefined ? {} : { rawInput: call.rawInput }),
        ...claudeMeta(call),
      },
    },
    says(`Step ${index + 1} is done.`),
  ]);

const mcp = (server: string, tool: string, rawInput: unknown = {}, kind = 'other'): RowCall => {
  const name = `mcp__${server}__${tool}`;
  return { title: name, kind, rawInput, tool: name, server };
};

const ok = (tool: string, rawInput: unknown = {}): RowCall => mcp('openknowledge', tool, rawInput);

const cloudLinks = (op: Readonly<Record<string, unknown>>, label: string): Row => ({
  call: mcp('openknowledge-cloud', 'links', { project: 'acme/wiki', op }),
  label,
  icon: 'link',
});

const untouched = (call: RowCall, icon: string): Row => ({ call, label: call.title, icon });

const ACP_KINDS = [
  'read',
  'edit',
  'delete',
  'move',
  'search',
  'execute',
  'think',
  'fetch',
  'switch_mode',
  'other',
];

const KIND_ROWS: readonly Row[] = ACP_KINDS.map((kind) =>
  untouched({ title: `Plain ${kind} call`, kind }, kind),
);

const SMILEY = '\u{1F600}';
const GIT_STEPS = [
  'git add -A',
  'git commit -m "notes"',
  'git push origin main',
  'git status --short',
  'git log --oneline -5',
];
const LONG_COMMAND =
  'ps -p 51625 -o pid,command | tail -n +1; echo "----"; curl -s localhost:3000/health';

const OPEN_KNOWLEDGE_ROWS: readonly Row[] = [
  {
    call: ok('write', {
      cwd: '/Users/tester/src/openknowledge',
      summary: 'Map every OK data store',
      document: { path: 'reports/data-architecture/REPORT.md', content: '# Data' },
    }),
    label: 'OpenKnowledge wrote to reports/data-architecture/REPORT',
    icon: 'edit',
  },
  {
    call: ok('write', {
      cwd: '/Users/tester/Documents/OpenKnowledge/wine',
      documents: [{ path: 'articles/malbec' }, { path: 'articles/sauvignon-blanc' }],
    }),
    label: 'OpenKnowledge wrote to 2 documents',
    icon: 'edit',
  },
  {
    call: ok('search', { cwd: '/repo', query: 'bordeaux blend', limit: 5 }),
    label: 'OpenKnowledge searched for bordeaux blend',
    icon: 'search',
  },
  {
    call: ok('exec', { cwd: '/repo', command: 'ls -A\n  articles' }),
    label: 'OpenKnowledge ran ls -A articles',
    icon: 'execute',
  },
  {
    call: ok('exec', { cwd: '/repo', command: GIT_STEPS.join(`\n${' '.repeat(10)}`) }),
    label: `OpenKnowledge ran ${GIT_STEPS.join(' ')}`,
    icon: 'execute',
  },
  {
    call: ok('move', { from: 'notes/draft.md', to: 'articles/draft.md' }),
    label: 'OpenKnowledge moved notes/draft to articles/draft',
    icon: 'move',
  },
  { call: ok('write'), label: 'OpenKnowledge wrote a document', icon: 'edit' },
  {
    call: {
      ...ok('edit', {
        server: 'openknowledge',
        tool: 'edit',
        arguments: {
          cwd: '/Users/tester/Documents/OpenKnowledge/wine',
          summary: 'Added Sauvignon Blanc stub metadata',
          document: { path: 'articles/sauvignon-blanc.md', frontmatter: { title: 'SB' } },
        },
      }),
      kind: 'execute',
    },
    label: 'OpenKnowledge edited articles/sauvignon-blanc',
    icon: 'edit',
  },
  {
    call: ok('write', {
      server: 'openknowledge',
      tool: 'write',
      arguments: JSON.stringify({ document: { path: 'meetings/standup' } }),
    }),
    label: 'OpenKnowledge wrote to meetings/standup',
    icon: 'edit',
  },
  {
    call: ok('history', { document: 'log' }),
    label: 'OpenKnowledge read the history of log',
    icon: 'history',
  },
  {
    call: ok('links', { kind: 'backlinks', document: 'articles/merlot' }),
    label: 'OpenKnowledge looked up links for articles/merlot',
    icon: 'link',
  },
  cloudLinks(
    { kind: 'list_backlinks', path: 'guides/setup.md' },
    'OpenKnowledge looked up backlinks to guides/setup',
  ),
  cloudLinks(
    { kind: 'list_forward', path: 'guides/setup.md' },
    'OpenKnowledge looked up the links in guides/setup',
  ),
  cloudLinks(
    { kind: 'list_dead', sourcePaths: ['guides/setup.md'] },
    'OpenKnowledge looked for broken links in guides/setup',
  ),
  cloudLinks({ kind: 'list_dead' }, 'OpenKnowledge looked for broken links in the brain'),
  cloudLinks({ kind: 'list_orphans', mode: 'incoming' }, 'OpenKnowledge looked for orphan pages'),
  cloudLinks({ kind: 'list_hubs', limit: 5 }, 'OpenKnowledge looked up the most-linked pages'),
  cloudLinks(
    { kind: 'list_dead', sourcePaths: ['a.md', 'b.md'] },
    'OpenKnowledge looked at the link graph',
  ),
  cloudLinks({ kind: 'list_dead', sourcePaths: [] }, 'OpenKnowledge looked at the link graph'),
  cloudLinks({ kind: 'list_backlinks' }, 'OpenKnowledge looked at the link graph'),
  {
    call: ok('install', { name: 'trip-log' }),
    label: 'OpenKnowledge installed trip-log',
    icon: 'install',
  },
  {
    call: ok('write', { asset: { path: 'images/diagram.png' } }),
    label: 'OpenKnowledge wrote to images/diagram.png',
    icon: 'edit',
  },
  { call: ok('preview_url'), label: 'OpenKnowledge opened the live preview', icon: 'fetch' },
  {
    call: ok('restore_version'),
    label: 'OpenKnowledge restored an earlier version',
    icon: 'restore',
  },
  {
    call: mcp('openknowledge-dev', 'write', {
      document: { path: 'notes.md', content: '# Notes' },
    }),
    label: 'OpenKnowledge wrote to notes',
    icon: 'edit',
  },
  {
    call: ok('search', { cwd: '/repo', query: `${'q'.repeat(118)}${SMILEY}${'r'.repeat(10)}` }),
    label: `OpenKnowledge searched for ${'q'.repeat(118)}…`,
    icon: 'search',
  },
  untouched({ title: 'ok_exec', kind: 'other', rawInput: {} }, 'other'),
  untouched({ title: 'mcp__openknowledge__delete', kind: 'other', rawInput: {} }, 'other'),
  untouched({ title: 'openknowledge: delete', kind: 'other', rawInput: {} }, 'other'),
  { call: mcp('ok-payments', 'write'), label: 'ok-payments · write', icon: 'other' },
  untouched(
    {
      title: 'MCP: tool',
      kind: 'other',
      rawInput: { tool: 'edit', arguments: { document: { path: 'articles/merlot.md' } } },
    },
    'other',
  ),
];

const OTHER_SOURCE_ROWS: readonly Row[] = [
  untouched(
    { title: 'git status --short', kind: 'execute', rawInput: { command: 'git status --short' } },
    'execute',
  ),
  untouched({ title: "Read file '/Users/tester/notes/SKILL.md'", kind: 'read' }, 'read'),
  untouched({ title: 'MCP: tool', kind: 'other', rawInput: {} }, 'other'),
  {
    call: mcp('linear-server', 'list_issues', { teamId: 'abc' }),
    label: 'linear-server · list_issues',
    icon: 'other',
  },
  {
    call: mcp('github', 'create_issue', {}, 'execute'),
    label: 'github · create_issue',
    icon: 'execute',
  },
  {
    call: mcp('linear_server', 'list_issues'),
    label: 'linear_server · list_issues',
    icon: 'other',
  },
  {
    call: mcp('sequential_thinking', 'sequentialthinking', {}, 'think'),
    label: 'sequential_thinking · sequentialthinking',
    icon: 'think',
  },
  untouched({ title: 'mcp__linear__list_issues', kind: 'other', rawInput: {} }, 'other'),
  untouched({ title: 'mcp__github__', kind: 'other', rawInput: {} }, 'other'),
  untouched({ title: 'ok_deploy', kind: 'execute', rawInput: {} }, 'execute'),
  untouched({ title: 'Something new', kind: 'teleport' }, 'other'),
  untouched({ title: 'Read file', kind: 'read' }, 'read'),
  {
    call: mcp('linear', 'save_issue', { query: 'assignee:me state:open' }),
    label: 'linear · save_issue',
    preview: 'assignee:me state:open',
    icon: 'other',
  },
  {
    call: {
      title: 'bash',
      kind: 'execute',
      rawInput: { command: `${LONG_COMMAND.replace('/health', '')}\nsecond line` },
    },
    label: 'bash',
    preview: 'ps -p 51625 -o pid,command | tail -n +1; echo "----"; curl -…',
    icon: 'execute',
  },
  {
    call: { title: 'sh', kind: 'execute', rawInput: { command: 'make build\nmake test' } },
    label: 'sh',
    preview: 'make build',
    icon: 'execute',
  },
  {
    call: {
      title: 'bash',
      kind: 'execute',
      rawInput: { command: `${'x'.repeat(59)}${SMILEY}${'y'.repeat(10)}` },
    },
    label: 'bash',
    preview: `${'x'.repeat(59)}…`,
    icon: 'execute',
  },
  untouched(
    { title: LONG_COMMAND, kind: 'execute', rawInput: { command: LONG_COMMAND } },
    'execute',
  ),
  { call: mcp('linear', 'list', { teamId: 'abc' }), label: 'linear · list', icon: 'other' },
];

const DONE = 'done';

const escapeRegExp = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

const rowText = ({ label, preview }: Row): RegExp =>
  new RegExp(
    `^${escapeRegExp([label, ...(preview === undefined ? [] : [preview])].join(''))}(?:\\d+(?:ms|s))?${escapeRegExp(DONE)}$`,
  );

async function expectRows(surface: Locator, rows: readonly Row[]): Promise<void> {
  const cards = surface.getByTestId('agent-thread-tool-call');
  await expect(cards).toHaveText(rows.map(rowText));
  await expect(surface.getByTestId('agent-thread-tool-preview')).toHaveText(
    rows.flatMap(({ preview }) => (preview === undefined ? [] : [preview])),
  );
  const drawings = await cards.evaluateAll((nodes) =>
    nodes.map((node) => node.querySelector('svg')?.innerHTML),
  );
  const drawingOf = new Map<string, string | undefined>();
  for (const [index, { icon, label }] of rows.entries()) {
    const drawing = drawings[index];
    expect(drawing, `the icon of "${label}"`).toBeDefined();
    expect(drawing, `the icon of "${label}"`).toBe(drawingOf.get(icon) ?? drawing);
    drawingOf.set(icon, drawing);
  }
  expect(new Set(drawingOf.values()).size).toBe(drawingOf.size);
}

test('an Open Knowledge tool call reads as what OpenKnowledge did, with the icon of that work', async ({
  withScriptedThread,
}) => {
  const rows = [...KIND_ROWS, ...OPEN_KNOWLEDGE_ROWS];
  await withScriptedThread(
    { 'Update the wine notes': finishedCalls(rows.map(({ call }) => call)) },
    async ({ surface, send }) => {
      await send('Update the wine notes');
      await expectRows(surface, rows);
    },
  );
});

test("a tool call from another source keeps the agent's name for it, and shows its main argument once", async ({
  withScriptedThread,
}) => {
  const rows = [...KIND_ROWS, ...OTHER_SOURCE_ROWS];
  await withScriptedThread(
    { 'Check the open issues': finishedCalls(rows.map(({ call }) => call)) },
    async ({ surface, send }) => {
      await send('Check the open issues');
      await expectRows(surface, rows);
    },
  );
});

test('a tool row explains what its tool is for', async ({ page, withScriptedThread }) => {
  const openKnowledgeId = (tool: string): string => `mcp__openknowledge__${tool}`;
  const otherTools: readonly { call: RowCall; label: string; title: string | null }[] = [
    {
      call: mcp('linear', 'get_issue'),
      label: 'linear · get_issue',
      title: 'get_issue from the linear MCP server\nmcp__linear__get_issue',
    },
    {
      call: { title: 'Read', kind: 'read', rawInput: {} },
      label: 'Read',
      title: 'Reads a file\nRead',
    },
    {
      call: { title: 'Bash', kind: 'execute', rawInput: {} },
      label: 'Bash',
      title: 'Runs a shell command\nBash',
    },
    { call: { title: 'Run tests', kind: 'other', rawInput: {} }, label: 'Run tests', title: null },
  ];
  const searched = 'OpenKnowledge searched for bordeaux blend';
  const calls = [
    ...OPEN_KNOWLEDGE_MCP_TOOLS.map((tool) => ok(tool)),
    ...otherTools.map(({ call }) => call),
    ok('search', { query: 'bordeaux blend' }),
  ];
  await withScriptedThread(
    { 'Show every tool': finishedCalls(calls) },
    async ({ surface, send, row }) => {
      await send('Show every tool');
      const cards = surface.getByTestId('agent-thread-tool-call');
      await expect(cards).toHaveText([
        ...OPEN_KNOWLEDGE_MCP_TOOLS.map(
          (tool) => new RegExp(`^OpenKnowledge (?!ran ${tool}${DONE}$).+${DONE}$`),
        ),
        ...otherTools.map(({ label }) => `${label}${DONE}`),
        `${searched}${DONE}`,
      ]);

      const titles = await cards.evaluateAll((nodes) =>
        nodes.map((node) => node.firstElementChild?.getAttribute('title') ?? null),
      );
      const toolCount = OPEN_KNOWLEDGE_MCP_TOOLS.length;
      const toolTitles = titles.slice(0, toolCount).map((title) => title?.split('\n') ?? []);
      expect(toolTitles.map(([, id]) => id)).toEqual(OPEN_KNOWLEDGE_MCP_TOOLS.map(openKnowledgeId));
      const purposes = toolTitles.map(([purpose]) => purpose);
      expect(purposes).not.toContain('');
      expect(new Set(purposes).size).toBe(toolCount);
      expect(purposes[OPEN_KNOWLEDGE_MCP_TOOLS.indexOf('move')]).toBe(
        'Moves or renames a document, folder, asset, or skill',
      );
      expect(purposes[OPEN_KNOWLEDGE_MCP_TOOLS.indexOf('history')]).toBe(
        'Reads the version history of a document or skill',
      );
      expect(titles.slice(toolCount, toolCount + otherTools.length)).toEqual(
        otherTools.map(({ title }) => title),
      );

      await row(searched).hover();
      const tooltip = page.getByTestId('agent-thread-tool-tooltip');
      await expect(tooltip).toContainText(
        'Finds documents and files in this brain by title, content, or path',
      );
      await expect(tooltip).toContainText(openKnowledgeId('search'));
    },
  );
});
