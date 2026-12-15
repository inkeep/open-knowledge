import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { DEFAULT_DIAGNOSTICS_RECORD } from '@inkeep/openknowledge-core/settings';
import { getLogger as nodeLogger } from '@inkeep/openknowledge-server';
import { withOperationTracing } from '@inkeep/openknowledge-server/operation-tracing';
import { getLogger, setRuntimeLoggerFactory } from '@inkeep/openknowledge-server/storage-runtime';
import { connectFetchMcpClient } from '@inkeep/openknowledge-server/testing';
import { afterAll, beforeAll, expect, test } from 'vitest';
import { bootNodeBrain, type NodeBrain } from './boot.ts';
import { rawRequest } from './raw-http.test-helper.ts';
import { localTokenResolver } from './token-resolver.ts';

const logs: unknown[] = [];
const spans: { name: string; attributes: Record<string, unknown>; exceptions: unknown[] }[] = [];
let directory: string;
let host: NodeBrain;
let client: Awaited<ReturnType<typeof connectFetchMcpClient>>;

beforeAll(async () => {
  directory = await mkdtemp(join(tmpdir(), 'project-mcp-stdin-'));
  setRuntimeLoggerFactory((name) => {
    const capture = (data: unknown, message: string) => {
      logs.push({ name, data, message });
    };
    return { error: capture, warn: capture, info: capture, debug: capture };
  });
  host = await withOperationTracing(
    {
      startActiveSpan(name, callback) {
        const record = {
          name,
          attributes: {} as Record<string, unknown>,
          exceptions: [] as unknown[],
        };
        spans.push(record);
        return callback({
          setAttribute(key, value) {
            record.attributes[key] = value;
          },
          recordException(value) {
            record.exceptions.push(value);
          },
          end() {},
        });
      },
    },
    () =>
      bootNodeBrain({
        diagnosticsRecord: DEFAULT_DIAGNOSTICS_RECORD,
        databasePath: join(directory, 'project.sqlite'),
        brainId: '12345678-1234-4234-8234-123456789012',
        principalResolver: localTokenResolver('stdin-secret', 'local-person'),
      }),
  );
  client = await connectFetchMcpClient(`${host.url}/mcp`, async (input, init) => {
    const headers = new Headers(init?.headers);
    if (!headers.has('openknowledge-connection-type'))
      headers.set('openknowledge-connection-type', 'cli');
    headers.set('authorization', 'Bearer stdin-secret');
    headers.set('openknowledge-session-id', 'stdin-connection');
    headers.set('openknowledge-session-name', 'stdin-agent');
    return fetch(input, { ...init, headers });
  });
});

afterAll(async () => {
  await client?.close();
  await host?.close();
  setRuntimeLoggerFactory(nodeLogger);
  if (directory) await rm(directory, { recursive: true, force: true });
});

function fetchDocument(name: string) {
  return fetch(
    `${host.url}/v1/brains/12345678-1234-4234-8234-123456789012/documents/content?${new URLSearchParams({ path: `${name}.md` })}`,
    { headers: { 'openknowledge-connection-type': 'cli', authorization: 'Bearer stdin-secret' } },
  );
}

async function expectAbsent(name: string) {
  const response = await fetchDocument(name);
  expect(response.status).toBe(404);
  expect(await response.json()).toMatchObject({
    code: 'NOT_FOUND',
    data: { resource: 'document' },
  });
}

async function readDocument(name: string) {
  const response = await fetchDocument(name);
  expect(response.status).toBe(200);
  return (await response.json()).content;
}

test('stdin preserves genuine Unicode after more than 8192 ASCII characters over SQLite HTTP', async () => {
  const stdin = `${'a'.repeat(9000)}é`;
  const result = await client.callTool({
    name: 'exec',
    arguments: { command: 'cat > capture.md', stdin },
  });
  expect(result.isError).toBeFalsy();
  expect(result.structuredContent).toMatchObject({ exitCode: 0 });
  expect(await readDocument('capture')).toBe(stdin);
});

test.each([undefined, 'Update both pages'])(
  'two-page exec keeps writer credit and summary %s',
  async (summary) => {
    const prefix = summary === undefined ? 'plain' : 'summarized';
    const pages = [`${prefix}-a`, `${prefix}-b`] as const;
    const command = `printf %s LOCAL_ARGUMENT_SENTINEL > /dev/null && echo first >> ${pages[0]}.md && echo second >> ${pages[1]}.md`;
    const run = () => client.callTool({ name: 'exec', arguments: { command, summary } });
    expect((await run()).structuredContent).toMatchObject({ exitCode: 0 });
    expect((await run()).structuredContent).toMatchObject({ wrote: [], duplicateOf: { files: 2 } });
    expect(await readDocument(pages[0])).toBe('first\n');
    expect(await readDocument(pages[1])).toBe('second\n');

    const db = new DatabaseSync(join(directory, 'project.sqlite'), { readOnly: true });
    try {
      const rows = db
        .prepare(
          `SELECT d.name, u.session, u.actor_session_id, u.actor_session_name, u.summary
         FROM doc_updates u JOIN docs d ON d.doc_id = u.doc_id
         WHERE d.name IN (?, ?) AND u.session = ? ORDER BY d.name`,
        )
        .all(`${pages[0]}.md`, `${pages[1]}.md`, 'mcp-stdin-connection');
      expect(rows).toEqual(
        pages.map((page) => ({
          name: `${page}.md`,
          session: 'mcp-stdin-connection',
          actor_session_id: 'stdin-connection',
          actor_session_name: 'stdin-agent',
          summary: summary ?? null,
        })),
      );
    } finally {
      db.close();
    }
  },
);

test('same command with different stdin runs, while identical input is a duplicate', async () => {
  const call = (stdin: string, rerun?: boolean) =>
    client.callTool({
      name: 'exec',
      arguments: { command: 'cat > duplicate.md', stdin, rerun },
    });
  expect((await call('first')).structuredContent).toMatchObject({ exitCode: 0 });
  const different = await call('second');
  expect(different.structuredContent).not.toHaveProperty('duplicateOf');
  expect(await readDocument('duplicate')).toBe('second');
  const executions = spans.filter((span) => span.name === 'exec.execute').length;
  expect((await call('second')).structuredContent).toMatchObject({
    exitCode: 0,
    wrote: [],
    duplicateOf: { files: 1 },
  });
  expect(spans.filter((span) => span.name === 'exec.execute')).toHaveLength(executions);
  expect((await call('second', true)).structuredContent).not.toHaveProperty('duplicateOf');
});

test('explicit empty stdin delivers EOF and has a different identity from omitted stdin', async () => {
  const args = { command: 'printf marker > empty.md; cat >> empty.md' };
  expect(
    (await client.callTool({ name: 'exec', arguments: args })).structuredContent,
  ).toMatchObject({ exitCode: 0 });
  const explicit = await client.callTool({ name: 'exec', arguments: { ...args, stdin: '' } });
  expect(explicit.structuredContent).not.toHaveProperty('duplicateOf');
  expect(explicit.structuredContent).toMatchObject({ exitCode: 0 });
  expect(await readDocument('empty')).toBe('marker');
});

async function post(body: string | Uint8Array<ArrayBuffer>) {
  return fetch(`${host.url}/mcp`, {
    method: 'POST',
    headers: {
      'openknowledge-connection-type': 'cli',
      authorization: 'Bearer stdin-secret',
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      'mcp-protocol-version': '2026-07-28',
      'mcp-method': 'tools/call',
      'mcp-name': 'exec',
    },
    body,
  });
}

function requestBody(command: string, stdin: string) {
  return JSON.stringify({
    jsonrpc: '2.0',
    id: 'stdin-test',
    method: 'tools/call',
    params: {
      name: 'exec',
      arguments: { command, stdin },
      _meta: {
        'io.modelcontextprotocol/protocolVersion': '2026-07-28',
        'io.modelcontextprotocol/clientInfo': { name: 'stdin-test', version: '1' },
        'io.modelcontextprotocol/clientCapabilities': {},
      },
    },
  });
}

test.each(['\0', '\ud800', '\udc00'])(
  'refuses invalid text stdin %j before any command runs',
  async (stdin) => {
    const result = await client.callTool({
      name: 'exec',
      arguments: { command: 'echo changed > invalid.md; wc -c', stdin },
    });
    expect(result.isError).toBe(true);
    await expectAbsent('invalid');
  },
);

test('refuses malformed UTF-8 HTTP bytes instead of silently storing replacement text', async () => {
  const body = Buffer.from(requestBody('cat > malformed.md', 'PLACEHOLDER'));
  const position = body.indexOf('PLACEHOLDER');
  const malformed = Buffer.concat([
    body.subarray(0, position),
    Buffer.from([0xc3, 0x28]),
    body.subarray(position + 'PLACEHOLDER'.length),
  ]);
  const response = await post(malformed);
  expect(response.status).toBe(400);
  expect(await response.json()).toMatchObject({
    error: { data: { code: 'parse-error', appliedNothing: true } },
  });
  await expectAbsent('malformed');
});

test('admits 7 MiB plain stdin and counts JSON escaping toward the 8 MiB request limit', async () => {
  for (const stdin of ['a'.repeat(7 * 1024 * 1024), '\n'.repeat(3 * 1024 * 1024)]) {
    const response = await post(requestBody('wc -c', stdin));
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      result: { structuredContent: { exitCode: 0, stdout: `${Buffer.byteLength(stdin)}\n` } },
    });
  }
  for (const stdin of ['a'.repeat(9 * 1024 * 1024), '\n'.repeat(5 * 1024 * 1024)]) {
    const response = await post(requestBody('echo changed > oversized.md; wc -c', stdin));
    expect(response.status).toBe(413);
    expect(await response.json()).toMatchObject({
      error: { data: { code: 'request-too-large', appliedNothing: true } },
    });
  }
  await expectAbsent('oversized');
});

function rawOversizedMcpPost(bodyBytes: number, after: string) {
  return rawRequest(
    host.url,
    [
      'POST /mcp HTTP/1.1',
      'Authorization: Bearer stdin-secret',
      'Content-Type: application/json',
      'Accept: application/json, text/event-stream',
      'MCP-Protocol-Version: 2026-07-28',
      'MCP-Method: tools/call',
      'MCP-Name: exec',
      `Content-Length: ${9 * 1024 * 1024}`,
    ],
    Buffer.alloc(bodyBytes, 'a'),
    after,
  );
}

function expectClosingRefusal(response: { head: string; body: string } | undefined) {
  expect(response?.head).toMatch(/^HTTP\/1\.1 413 /);
  expect(response?.head.toLowerCase().split('\r\n')).toContain('connection: close');
  expect(JSON.parse(response?.body ?? '')).toMatchObject({
    error: { data: { code: 'request-too-large', appliedNothing: true } },
  });
}

test('refuses an MCP request over the cap before its body arrives, then closes the connection', async () => {
  const { responses, socketErrors } = await rawOversizedMcpPost(1, '');
  expect(responses).toHaveLength(1);
  expectClosingRefusal(responses[0]);
  expect(socketErrors).toEqual([]);
});

test('a client that sends the whole refused MCP body reads its 413 and the connection carries nothing more', async () => {
  const { responses, socketErrors } = await rawOversizedMcpPost(
    9 * 1024 * 1024,
    [
      'GET /v1/brains/12345678-1234-4234-8234-123456789012/documents/content?path=reused-connection.md HTTP/1.1',
      'Host: 127.0.0.1',
      'Authorization: Bearer stdin-secret',
      '',
      '',
    ].join('\r\n'),
  );
  expect(responses).toHaveLength(1);
  expectClosingRefusal(responses[0]);
  expect(socketErrors).toEqual([]);
});

test.each(['cat', 'tee', 'heredoc'])('preserves large Unicode text through %s', async (kind) => {
  const text = `${'x'.repeat(9001)}é
😀
`;
  const command =
    kind === 'cat'
      ? 'cat > unicode-cat.md'
      : kind === 'tee'
        ? 'tee unicode-tee.md > /dev/null'
        : `cat > unicode-heredoc.md <<'END_INPUT'
${text}END_INPUT`;
  const result = await client.callTool({
    name: 'exec',
    arguments: { command, ...(kind === 'heredoc' ? {} : { stdin: text }) },
  });
  expect(result.isError).toBeFalsy();
  expect(result.structuredContent).toMatchObject({ exitCode: 0 });
  expect(await readDocument(`unicode-${kind}`)).toBe(text);
});

test('stdin write refusal remains atomic while shell failure retains completed writes', async () => {
  const refused = await client.callTool({
    name: 'exec',
    arguments: {
      command: 'cat > atomic.md; echo forbidden > .ok/forbidden.md; true',
      stdin: 'private-atomic-input',
    },
  });
  expect(refused.structuredContent).toMatchObject({ wrote: [], error: { code: 'reserved-path' } });
  await expectAbsent('atomic');
  const failed = await client.callTool({
    name: 'exec',
    arguments: { command: 'cat > shell-failure.md; false', stdin: 'completed-input' },
  });
  expect(failed.structuredContent).toMatchObject({
    exitCode: 1,
    wrote: [{ path: '/brain/shell-failure.md', op: 'create' }],
  });
  expect(await readDocument('shell-failure')).toBe('completed-input');
  const tooLarge = await client.callTool({
    name: 'exec',
    arguments: { command: 'cat > too-large.md', stdin: 'a'.repeat(512 * 1024 + 1) },
  });
  expect(tooLarge.structuredContent).toMatchObject({
    wrote: [],
    error: { code: 'document-too-large' },
  });
});

test('stdin stays out of actual operation spans, diagnostic capture and persisted command metadata', async () => {
  const stdin = 'LOCAL_STDIN_PRIVATE_SENTINEL';
  const success = await client.callTool({
    name: 'exec',
    arguments: { command: 'cat > private-input.md', stdin, summary: 'Capture input' },
  });
  expect(success.structuredContent).toMatchObject({ exitCode: 0 });
  expect(await readDocument('private-input')).toBe(stdin);
  const refused = await client.callTool({
    name: 'exec',
    arguments: { command: 'cat > .ok/private.md', stdin },
  });
  expect(refused.isError).toBe(true);
  expect(JSON.stringify(refused)).not.toContain(stdin);
  const invalid = await client.callTool({
    name: 'exec',
    arguments: { command: 'cat > never.md', stdin: `${stdin}\0` },
  });
  expect(invalid.isError).toBe(true);
  expect(JSON.stringify(invalid)).not.toContain(stdin);
  const db = new DatabaseSync(join(directory, 'project.sqlite'), { readOnly: true });
  try {
    const rows = db.prepare('SELECT summary, actor_session_name, session FROM doc_updates').all();
    expect(rows).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          summary: 'Capture input',
          actor_session_name: 'stdin-agent',
          session: 'mcp-stdin-connection',
        }),
      ]),
    );
    expect(JSON.stringify(rows)).not.toContain(stdin);
  } finally {
    db.close();
  }
  getLogger('stdin-capture-control').info({ kind: 'capture-control' }, 'Diagnostic capture active');
  expect(logs).toContainEqual(
    expect.objectContaining({
      name: 'stdin-capture-control',
      message: 'Diagnostic capture active',
    }),
  );
  expect(spans.map((span) => span.name)).toContain('exec.execute');
  expect(spans.map((span) => span.name)).toContain('exec.commit');
  expect(JSON.stringify({ logs, spans })).not.toContain(stdin);
});
