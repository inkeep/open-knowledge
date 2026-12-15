import { type CallToolResult, createMcpHandler, McpServer } from '@modelcontextprotocol/server';
import { describe, expect, onTestFinished, test, vi } from 'vitest';
import { z } from 'zod';
import { connectFetchMcpClient } from '../../client.test-helper.ts';
import { admitRawArguments } from '../shared/admission.ts';
import { createFederatedMcpFetch } from './http.ts';
import type { FederatedBrains } from './types.ts';

const notes = { id: 'id-notes', scope: 'projects', name: 'notes' };

function spyBrains() {
  const activity: string[] = [];
  const received: Record<string, unknown>[] = [];
  const projects: FederatedBrains = {
    async list() {
      activity.push('list');
      return [notes];
    },
    async current() {
      activity.push('current');
      return notes;
    },
    async resolve() {
      activity.push('resolve');
      return undefined;
    },
    async call(_brain, call): Promise<CallToolResult> {
      activity.push(`call:${call.tool}`);
      received.push(call.arguments);
      const error = { code: 'served', message: 'served' };
      return {
        content: [{ type: 'text', text: JSON.stringify({ error }) }],
        structuredContent: { error },
        isError: true,
      };
    },
  };
  return { projects, activity, received };
}

async function connect(projects: FederatedBrains, era: 'legacy' | 'modern') {
  const serve = createFederatedMcpFetch('0.0.0');
  return connectFetchMcpClient(
    'https://federated-admission.invalid/mcp',
    async (url, init) => {
      const request = new Request(String(url), init as RequestInit);
      return serve(request, await request.clone().json(), projects);
    },
    { era },
  );
}

const refusedCases: [string, string, Record<string, unknown>][] = [
  ['a macOS host folder as cwd', 'exec', { command: 'ls', cwd: '/Users/me/notes' }],
  ['a Linux host folder as cwd', 'exec', { command: 'ls', cwd: '/home/me/notes' }],
  ['a Windows drive as cwd', 'exec', { command: 'ls', cwd: 'C:\\Users\\me\\notes' }],
  ['a Windows drive with forward slashes', 'exec', { command: 'ls', cwd: 'D:/notes' }],
  ['a UNC share as cwd', 'exec', { command: 'ls', cwd: '\\\\server\\share\\notes' }],
  ['a file URL as cwd', 'exec', { command: 'ls', cwd: 'file:///Users/me/notes' }],
  ['a home-relative cwd', 'exec', { command: 'ls', cwd: '~/notes' }],
  ['a workspace alias as cwd', 'exec', { command: 'ls', cwd: '/workspace/notes' }],
  ['a lookalike of the brain root', 'exec', { command: 'ls', cwd: '/brain-evil' }],
  ['a lookalike of the earlier root name', 'exec', { command: 'ls', cwd: '/project-evil' }],
  ['a cwd that climbs out of the brain', 'exec', { command: 'ls', cwd: '../../etc' }],
  ['a cwd on a tool that no longer takes one', 'search', { query: 'x', cwd: 'notes' }],
  ['old skills arguments', 'skills', { name: 'trip-log', file: 'SKILL.md' }],
  ['a folder path as the brain', 'exec', { command: 'ls', brain: '/Users/me/notes' }],
  [
    'a folder path under the earlier selector name',
    'exec',
    { command: 'ls', project: '/Users/me/notes' },
  ],
  [
    'an invalid cwd hidden behind an absolute virtual target',
    'versions',
    {
      cwd: '/Users/me/notes',
      op: { kind: 'list', target: { of: 'document', path: '/brain/a.md' } },
    },
  ],
  ['arguments on the discovery tool', 'brains', { cwd: '/Users/me/notes' }],
  ['a folder under the earlier root name', 'exec', { command: 'ls', cwd: '/project/notes' }],
  ['the earlier root name', 'exec', { command: 'ls', cwd: '/project' }],
  [
    'a read version keyed under the earlier root name',
    'exec',
    { command: 'cat a.md', brain: 'notes', base: { '/project/a.md': 'a:1', 'b.md': 'b:2' } },
  ],
  ['the earlier selector name alone', 'exec', { command: 'ls', project: 'notes' }],
  [
    'both selector names for the same brain',
    'exec',
    { command: 'ls', brain: 'notes', project: 'notes' },
  ],
];

describe.each(['legacy', 'modern'] as const)('raw argument admission (%s client)', (era) => {
  test.each(refusedCases)('%s is refused before any brain activity', async (_label, tool, args) => {
    const { projects, activity } = spyBrains();
    const client = await connect(projects, era);
    try {
      const result = await client.callTool({ name: tool, arguments: args });
      expect(result.isError).toBe(true);
      expect(JSON.stringify(result.content)).toContain('legacy-arguments');
      expect(JSON.stringify(result.content)).toContain('Nothing ran');
      expect(activity).toEqual([]);
    } finally {
      await client.close();
    }
  });

  test.each([
    ['a relative folder', 'notes', 'notes'],
    ['a dotted relative folder', './notes/', './notes/'],
    ['a folder under the brain root', '/brain/notes', '/brain/notes'],
    ['the brain root', '/brain', '/brain'],
    ['a bounded climb that stays inside', 'notes/../drafts', 'notes/../drafts'],
  ])('%s is served as a virtual brain folder', async (_label, cwd, served) => {
    const { projects, activity, received } = spyBrains();
    const client = await connect(projects, era);
    try {
      const result = await client.callTool({
        name: 'exec',
        arguments: { command: 'ls', cwd, brain: 'notes' },
      });
      expect(JSON.stringify(result)).toContain('served');
      expect(activity).toContain('call:exec');
      expect(received[0]?.cwd).toBe(served);
    } finally {
      await client.close();
    }
  });

  test('the discovery tool by its earlier name is an unknown tool naming `brains`, and nothing runs', async () => {
    const { projects, activity } = spyBrains();
    const client = await connect(projects, era);
    try {
      const outcome = await client.callTool({ name: 'projects', arguments: {} }).then(
        (result) => JSON.stringify(result),
        (error: { data?: unknown }) => `${String(error)} ${JSON.stringify(error.data)}`,
      );
      expect(outcome).toContain(
        '`projects` is the earlier name of `brains`, so nothing ran. Call `brains`.',
      );
      expect(outcome).toContain('unknown-tool');
      expect(outcome).toContain('"replacedBy":"brains"');
      expect(activity).toEqual([]);
    } finally {
      await client.close();
    }
  });

  test('a removed tool name is an unknown tool, and nothing runs', async () => {
    const { projects, activity } = spyBrains();
    const client = await connect(projects, era);
    try {
      const outcome = await client
        .callTool({ name: 'write', arguments: { document: { path: 'a', content: 'x' } } })
        .then(
          (result) => JSON.stringify(result),
          (error: { data?: unknown }) => `${String(error)} ${JSON.stringify(error.data)}`,
        );
      expect(outcome).toMatch(/write/);
      expect(outcome).toMatch(/not found|unknown/i);
      expect(outcome).toContain('unknown-tool');
      expect(activity).toEqual([]);
    } finally {
      await client.close();
    }
  });
});

test.each([
  ['a Cloud API tool', 'brains', { brain: 'notes', op: { kind: 'get' }, cwd: 'notes' }, false],
  ['a brain tool without a working folder', 'search', { query: 'x', cwd: 'notes' }, false],
  ['a brain tool with a working folder', 'exec', { command: 'ls', cwd: '/Users/me' }, true],
])('a refusal of %s suggests only arguments that tool takes', async (_label, tool, args, cwd) => {
  const { projects } = spyBrains();
  const client = await connect({ ...projects, callApi: async () => ({}) }, 'modern');
  try {
    const result = await client.callTool({ name: tool, arguments: args });
    const text = JSON.stringify(result.content);
    expect(text).toContain('legacy-arguments');
    expect(text).toContain('pass one as `brain`');
    expect(text.includes('give `cwd`')).toBe(cwd);
  } finally {
    await client.close();
  }
});

test.each([
  [
    'a misspelled argument on a Cloud API tool',
    'brains',
    { brain: 'notes', op: { kind: 'get' }, projetc: 'x' },
    '`brains` does not take `projetc`. It takes',
  ],
  [
    'an argument a brain tool never took',
    'search',
    { query: 'x', sort: 'recent' },
    '`search` does not take `sort`. It takes',
  ],
])(
  '%s is refused as unknown, never as retired, and names the arguments it takes',
  async (_label, tool, args, expected) => {
    const { projects, activity } = spyBrains();
    const client = await connect({ ...projects, callApi: async () => ({}) }, 'modern');
    try {
      const result = await client.callTool({ name: tool, arguments: args });
      const text = JSON.stringify(result.content);
      expect(result.isError).toBe(true);
      expect(text).toContain(expected);
      expect(text).toContain('`brain`');
      expect(text).not.toContain('anymore');
      expect(text).not.toContain('legacy-arguments');
      expect(activity).toEqual([]);
    } finally {
      await client.close();
    }
  },
);

test.each([
  [
    'a misspelled argument passed to the discovery tool',
    'brains',
    { projetc: 'acme/one' },
    'Input validation error: Invalid arguments for tool brains: `brains` does not take `projetc`. It takes `op`, `brain`. Nothing ran.',
  ],
  [
    'a working folder passed to a tool that takes none',
    'search',
    { query: 'x', cwd: 'notes' },
    'Input validation error: Invalid arguments for tool search: legacy-arguments: `search` does not take `cwd`; the working folder no longer selects a brain. Unknown: `cwd`. Call `brains` for brain names and pass one as `brain`. Nothing ran.',
  ],
])('%s is refused as text only, with this exact text', async (_label, tool, args, text) => {
  const { projects, activity } = spyBrains();
  const client = await connect(projects, 'modern');
  try {
    const result = await client.callTool({ name: tool, arguments: args });
    expect(result.content).toEqual([{ type: 'text', text }]);
    expect(result.isError).toBe(true);
    expect(result.structuredContent).toBeUndefined();
    expect(activity).toEqual([]);
  } finally {
    await client.close();
  }
});

test('a caller using the earlier selector name is refused in the current names, and nothing runs', async () => {
  const { projects, activity } = spyBrains();
  const client = await connect(projects, 'modern');
  try {
    const result = await client.callTool({
      name: 'exec',
      arguments: { command: 'ls', project: 'notes' },
    });
    const text = JSON.stringify(result.content);
    expect(result.isError).toBe(true);
    expect(text).toContain(
      'legacy-arguments: `exec` does not take `project`, the earlier name of `brain`. It takes ',
    );
    expect(text).toContain('Call `brains` for brain names, pass one as `brain`');
    expect(text).toContain('Nothing ran.');
    expect(activity).toEqual([]);
  } finally {
    await client.close();
  }
});

test('a working folder or read version under the earlier root is refused, pointing at the same path under the brain root', async () => {
  const { projects, activity } = spyBrains();
  const client = await connect(projects, 'modern');
  try {
    for (const [args, expected] of [
      [
        { command: 'ls', cwd: '/project/notes' },
        'was given the working folder `/project/notes`, under `/project`, the folder earlier releases used for the brain. The brain is at `/brain`: use `/brain/notes`.',
      ],
      [
        { command: 'cat a.md', base: { '/project/a.md': 'a:1' } },
        'was given a read version for `/project/a.md`, under `/project`, the folder earlier releases used for the brain. The brain is at `/brain`: use `/brain/a.md`.',
      ],
    ] as const) {
      const result = await client.callTool({ name: 'exec', arguments: args });
      expect(result.isError, JSON.stringify(args)).toBe(true);
      expect(JSON.stringify(result.content), JSON.stringify(args)).toContain(expected);
    }
    expect(activity).toEqual([]);
  } finally {
    await client.close();
  }
});

test('a retired skills argument is refused as one the tool no longer takes, naming what it takes', async () => {
  const { projects } = spyBrains();
  const client = await connect(projects, 'modern');
  try {
    const result = await client.callTool({
      name: 'skills',
      arguments: { name: 'trip-log', file: 'SKILL.md' },
    });
    const text = JSON.stringify(result.content);
    expect(text).toContain(
      'legacy-arguments: `skills` does not take `name`, `file` anymore. It takes `op`, `brain`.',
    );
  } finally {
    await client.close();
  }
});

test('a retired tool name answers with its replacement and a directive to update the running app, and nothing runs', async () => {
  vi.stubEnv('OPENKNOWLEDGE_CHANNEL', 'beta');
  onTestFinished(() => vi.unstubAllEnvs());
  const activity: string[] = [];
  const handler = createMcpHandler(() => {
    const mcp = admitRawArguments(
      new McpServer({ name: 'retired', version: '0.0.0' }, { capabilities: { tools: {} } }),
      { retired: { write: 'exec' } },
    );
    mcp.registerTool('exec', { inputSchema: z.object({}) }, async () => {
      activity.push('exec');
      return { content: [] };
    });
    return mcp;
  });
  const client = await connectFetchMcpClient(
    'https://retired-tools.invalid/mcp',
    async (url, init) => {
      const request = new Request(String(url), init as RequestInit);
      return handler.fetch(request, { parsedBody: await request.clone().json() });
    },
    { era: 'modern' },
  );
  try {
    const refused = await client.callTool({ name: 'write', arguments: {} }).then(
      () => undefined,
      (error: { code?: unknown; message?: unknown; data?: unknown }) => error,
    );
    expect(refused?.code).toBe(-32602);
    expect(String(refused?.message)).toContain(
      '`write` was replaced by `exec`. Update the OpenKnowledge Beta app to use it.',
    );
    expect(refused?.data).toEqual({
      code: 'unknown-tool',
      retryable: false,
      appliedNothing: true,
      replacedBy: 'exec',
    });
    expect(activity).toEqual([]);
  } finally {
    await client.close();
  }
});

test.each([
  ['file', 'shared_with_me'],
  ['file_access', 'share'],
  ['read_file', 'read_asset'],
  ['read_upload', 'read_asset'],
])('a stale call to the renamed %s tool names %s', async (stale, current) => {
  const handler = createMcpHandler(() =>
    admitRawArguments(
      new McpServer({ name: 'renamed', version: '0.0.0' }, { capabilities: { tools: {} } }),
    ),
  );
  const client = await connectFetchMcpClient(
    'https://renamed-tools.invalid/mcp',
    async (url, init) => {
      const request = new Request(String(url), init as RequestInit);
      return handler.fetch(request, { parsedBody: await request.clone().json() });
    },
    { era: 'modern' },
  );
  try {
    const refused = await client.callTool({ name: stale, arguments: {} }).then(
      () => undefined,
      (error: { data?: unknown }) => error,
    );
    expect(refused?.data).toMatchObject({ code: 'unknown-tool', replacedBy: current });
  } finally {
    await client.close();
  }
});

test('admission leaves the advertised input schemas unchanged', async () => {
  const { projects } = spyBrains();
  const client = await connect(projects, 'modern');
  try {
    const exec = (await client.listTools()).tools.find((tool) => tool.name === 'exec');
    expect(exec?.inputSchema).toMatchObject({
      type: 'object',
      properties: expect.objectContaining({ command: expect.any(Object), cwd: expect.any(Object) }),
    });
    expect(JSON.stringify(exec?.inputSchema)).not.toContain('additionalProperties":false');
  } finally {
    await client.close();
  }
});
