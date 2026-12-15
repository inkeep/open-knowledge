import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/server';
import { afterEach, expect, test } from 'vitest';
import { toolResultText } from '../shared/tool-result.ts';
import { forwardToolCall, unknownProject } from './forward.ts';
import { buildFederatedMcpServer } from './server.ts';
import type { FederatedBrains } from './types.ts';

const closers: (() => Promise<void>)[] = [];

afterEach(async () => {
  for (const close of closers.splice(0).reverse()) await close();
});

function execResult(overrides: Record<string, unknown> = {}) {
  return {
    stdout: '',
    exitCode: 0,
    cwd: '/brain',
    wrote: [],
    unchanged: [],
    enrichedPaths: [],
    advisories: [
      {
        path: 'notes/a.md',
        brokenLinks: [{ href: 'b.md', resolvedTo: null, reason: 'no_such_document' }],
      },
    ],
    ...overrides,
  };
}

async function localMcpRelaying(cloudAnswer: Record<string, unknown>) {
  const cloud = async () =>
    Response.json({
      jsonrpc: '2.0',
      id: 1,
      result: {
        content: [{ type: 'text', text: toolResultText(cloudAnswer) }],
        structuredContent: cloudAnswer,
      },
    });
  const brains: FederatedBrains = {
    list: async () => [{ id: 'cloud:acme/wine', scope: 'acme', name: 'wine' }],
    call: (_brain, call) =>
      forwardToolCall(cloud, 'https://cloud.example.com/mcp', {}, call, () =>
        unknownProject('acme/wine'),
      ),
  };
  const lifetime = new AbortController();
  const server = buildFederatedMcpServer('0.0.0', brains, lifetime.signal);
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'strict-agent', version: '1.0.0' });
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  closers.push(async () => {
    lifetime.abort();
    await client.close();
    await server.close();
  });
  await client.listTools();
  return client;
}

test.each([
  ['only what the local build knows', execResult()],
  [
    'a value the local build does not know in a closed list of strings',
    execResult({
      advisories: [
        {
          path: 'notes/a.md',
          brokenLinks: [{ href: 'b.md', resolvedTo: null, reason: 'archived-target' }],
        },
      ],
    }),
  ],
  ['a field the local build does not know', execResult({ archivedCount: 2 })],
])(
  'a strict MCP client reads a Cloud result carrying %s through the local MCP',
  async (_, answer) => {
    const client = await localMcpRelaying(answer);
    const result = await client.callTool({
      name: 'exec',
      arguments: { command: 'cat notes/a.md', brain: 'wine' },
    });
    expect(result.isError).not.toBe(true);
    expect(result.structuredContent).toEqual(answer);
  },
);

test('the local MCP still refuses a Cloud result that adds an unlisted value and breaks another field', async () => {
  const client = await localMcpRelaying(
    execResult({
      exitCode: 'zero',
      advisories: [
        {
          path: 'notes/a.md',
          brokenLinks: [{ href: 'b.md', resolvedTo: null, reason: 'archived-target' }],
        },
      ],
    }),
  );
  const result = await client.callTool({
    name: 'exec',
    arguments: { command: 'cat notes/a.md', brain: 'wine' },
  });
  expect(result.isError).toBe(true);
  expect(result.content).toEqual([
    expect.objectContaining({ text: expect.stringContaining('exitCode') }),
  ]);
});

function advisoryReceipt(warnings: Record<string, unknown>[], reasons: string[]) {
  return execResult({
    advisories: [
      {
        path: 'notes/a.md',
        ...(warnings.length === 0 ? {} : { warnings }),
        brokenLinks: reasons.map((reason) => ({ href: 'b.md', resolvedTo: null, reason })),
      },
    ],
  });
}

test('an older brain’s kebab-case link reasons come out in the published spelling beside coded warnings', async () => {
  const warnings = [
    { code: 'mermaid_parse_error', detail: 'Diagram 1 (graph TD) does not parse: line 2.' },
    { code: 'content_divergence', detail: 'The saved page differs; read it again before editing.' },
  ];
  const client = await localMcpRelaying(advisoryReceipt(warnings, ['no-such-doc', 'no-such-file']));
  const result = await client.callTool({
    name: 'exec',
    arguments: { command: 'cat notes/a.md', brain: 'wine' },
  });
  expect(result.isError).not.toBe(true);
  expect(result.structuredContent).toEqual(
    advisoryReceipt(warnings, ['no_such_document', 'no_such_asset']),
  );
});

test('an older brain’s kebab-case history filter warning comes out in the published spelling', async () => {
  const answer = {
    entries: [],
    nextCursor: null,
    hasMore: false,
    truncated: false,
    warnings: [
      {
        kind: 'not-applicable-filter',
        filter: 'branch',
        message: 'History reads the current branch of this brain.',
      },
    ],
  };
  const result = await forwardToolCall(
    async () =>
      Response.json({
        jsonrpc: '2.0',
        id: 1,
        result: {
          content: [{ type: 'text', text: JSON.stringify(answer) }],
          structuredContent: answer,
        },
      }),
    'https://cloud.example.com/mcp',
    {},
    {
      tool: 'history',
      readOnly: true,
      arguments: {},
      client: undefined,
      signal: new AbortController().signal,
    },
    () => unknownProject('acme/wine'),
  );
  const canonical = {
    ...answer,
    warnings: [{ ...answer.warnings[0], kind: 'not_applicable_filter' }],
  };
  expect(result.isError).not.toBe(true);
  expect(result.structuredContent).toEqual(canonical);
  expect(result.content).toEqual([{ type: 'text', text: JSON.stringify(canonical) }]);
});

test('a page’s own frontmatter keeps a value that matches a warning name at any depth', async () => {
  const frontmatter = {
    kind: 'content-divergence',
    reason: 'no-such-doc',
    warnings: [{ kind: 'content-divergence', reason: 'no-such-doc' }],
    brokenLinks: [{ reason: 'no-such-file' }],
    assets: [{ reason: 'no-such-doc' }],
    nested: {
      warnings: [{ kind: 'mermaid-parse-error' }],
      localTarget: { reason: 'no-such-file' },
    },
  };
  const answer = execResult({
    enrichedPaths: [{ path: 'notes/a.md', docName: 'notes/a', frontmatter }],
  });
  const client = await localMcpRelaying(answer);
  const result = await client.callTool({
    name: 'exec',
    arguments: { command: 'cat notes/a.md', brain: 'wine' },
  });
  expect(result.isError).not.toBe(true);
  expect(result.structuredContent).toEqual(answer);
  expect(result.content).toEqual([{ type: 'text', text: JSON.stringify(answer) }]);
});

test('a receipt with stdout text is translated in its JSON head while the stdout stays as printed', async () => {
  const stdout = 'saw kind "content-divergence" in a note\n';
  const warnings = [
    { code: 'mermaid_parse_error', detail: 'Diagram 1 (graph TD) does not parse: line 2.' },
  ];
  const answer = advisoryReceipt(warnings, ['no-such-doc']);
  const withStdout = { ...answer, stdout };
  const client = await localMcpRelaying(withStdout);
  const result = await client.callTool({
    name: 'exec',
    arguments: { command: 'grep -r divergence notes', brain: 'wine' },
  });
  const canonical = {
    ...advisoryReceipt(warnings, ['no_such_document']),
    stdout,
  };
  expect(result.isError).not.toBe(true);
  expect(result.structuredContent).toEqual(canonical);
  const { stdout: printed, ...head } = canonical;
  expect(result.content).toEqual([
    { type: 'text', text: `${JSON.stringify(head)}\n\nstdout:\n${printed}` },
  ]);
});

test('an advisory-named list the tool does not declare keeps its old spellings', async () => {
  const answer = execResult({
    brokenLinks: [{ href: 'b.md', resolvedTo: null, reason: 'no-such-doc' }],
    assets: [{ href: 'b.md', reason: 'no-such-file', kind: 'content-divergence' }],
  });
  const client = await localMcpRelaying(answer);
  const result = await client.callTool({
    name: 'exec',
    arguments: { command: 'ls', brain: 'wine' },
  });
  expect(result.isError).not.toBe(true);
  expect(result.structuredContent).toEqual(answer);
});

test('a declared advisory on a properties patch result is translated', async () => {
  const answer = {
    docName: 'notes/a.md',
    warnings: [
      { kind: 'content-divergence', intendedBytes: 20, actualBytes: 18, byteDelta: -2 },
      {
        kind: 'lint-violation',
        source: 'links',
        code: 'dead-link',
        message: 'x',
        severity: 'warning',
        line: 1,
        column: 1,
      },
    ],
    brokenLinks: [
      {
        href: 'gone.md',
        resolvedTo: null,
        reason: 'no-such-doc',
        localTarget: {
          href: 'gone.md',
          targetKind: 'document',
          role: 'link',
          sourceForm: 'markdown-inline',
          resolvedTarget: null,
          reason: 'no-such-doc',
          resolutionMethod: 'source-relative',
        },
      },
    ],
  };
  const result = await forwardToolCall(
    async () =>
      Response.json({
        jsonrpc: '2.0',
        id: 1,
        result: {
          content: [{ type: 'text', text: JSON.stringify(answer) }],
          structuredContent: answer,
        },
      }),
    'https://cloud.example.com/mcp',
    {},
    {
      tool: 'properties',
      readOnly: false,
      arguments: {},
      client: undefined,
      signal: new AbortController().signal,
    },
    () => unknownProject('acme/wine'),
  );
  const canonical = {
    ...answer,
    warnings: [
      { ...answer.warnings[0], kind: 'content_divergence' },
      { ...answer.warnings[1], kind: 'lint_violation' },
    ],
    brokenLinks: [
      {
        ...answer.brokenLinks[0],
        reason: 'no_such_document',
        localTarget: { ...answer.brokenLinks[0].localTarget, reason: 'no_such_document' },
      },
    ],
  };
  expect(result.isError).not.toBe(true);
  expect(result.structuredContent).toEqual(canonical);
  expect(result.content).toEqual([{ type: 'text', text: JSON.stringify(canonical) }]);
});

test('the local MCP still refuses a Cloud result whose warning is malformed', async () => {
  const client = await localMcpRelaying(advisoryReceipt([{ kind: 'content-divergence' }], []));
  const result = await client.callTool({
    name: 'exec',
    arguments: { command: 'cat notes/a.md', brain: 'wine' },
  });
  expect(result.isError).toBe(true);
  expect(result.content).toEqual([
    expect.objectContaining({ text: expect.stringContaining('Output validation error') }),
  ]);
});

test('the local MCP still refuses a Cloud result whose closed-list value is not a string', async () => {
  const client = await localMcpRelaying(
    execResult({
      advisories: [
        {
          path: 'notes/a.md',
          brokenLinks: [{ href: 'b.md', resolvedTo: null, reason: 7 }],
        },
      ],
    }),
  );
  const result = await client.callTool({
    name: 'exec',
    arguments: { command: 'cat notes/a.md', brain: 'wine' },
  });
  expect(result.isError).toBe(true);
  expect(result.content).toEqual([
    expect.objectContaining({ text: expect.stringContaining('Output validation error') }),
  ]);
});
