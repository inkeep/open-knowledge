import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DEFAULT_DIAGNOSTICS_RECORD } from '@inkeep/openknowledge-core/settings';
import type { Principal } from '@inkeep/openknowledge-server';
import { openNodeSqliteDb } from '@inkeep/openknowledge-sqlite-storage/db/open';
import { afterAll, beforeAll, expect, test } from 'vitest';
import { bootNodeBrain, type NodeBrain } from './boot.ts';
import { writeDocumentAt } from './write-document.test-helper.ts';

const person: Principal = {
  id: 'principal-writer-attribution',
  displayName: 'Sam Rivera',
  displayEmail: 'sam@example.test',
  display_name: 'Sam Rivera',
  display_email: 'sam@example.test',
  source: 'synthesized',
  createdAt: '2026-01-01T00:00:00.000Z',
};
const brainId = '62345678-1234-4234-8234-123456789012';

let directory = '';
let databasePath = '';
let host: NodeBrain;
let setup: Promise<NodeBrain> | undefined;

beforeAll(async () => {
  setup = (async () => {
    directory = await mkdtemp(join(tmpdir(), 'node-writer-attribution-'));
    databasePath = join(directory, 'project.sqlite');
    return bootNodeBrain({
      diagnosticsRecord: DEFAULT_DIAGNOSTICS_RECORD,
      databasePath,
      brainId,
      localPrincipal: person,
    });
  })();
  host = await setup;
}, 30_000);

afterAll(async () => {
  const booted = await setup?.catch(() => undefined);
  await booted?.close();
  if (directory !== '') await rm(directory, { recursive: true, force: true });
});

interface StoredWriter {
  readonly principal_id: string | null;
  readonly actor_client_id: string | null;
  readonly actor_connection_type: string | null;
  readonly actor_session_id: string | null;
  readonly actor_session_name: string | null;
}

async function query<T>(sql: string, params: readonly unknown[] = []): Promise<T[]> {
  const db = openNodeSqliteDb(databasePath, { fileMustExist: true });
  try {
    return (await db.query<T>(sql, [...params])).rows;
  } finally {
    db.close();
  }
}

function storedWriters(session: string): Promise<StoredWriter[]> {
  return query<StoredWriter>(
    'SELECT principal_id, actor_client_id, actor_connection_type, actor_session_id, actor_session_name FROM doc_updates WHERE session = ?',
    [session],
  );
}

async function updateCount(): Promise<number> {
  const [row] = await query<{ count: number }>('SELECT count(*) AS count FROM doc_updates');
  return row?.count ?? 0;
}

async function createdDocument(documentPath: string): Promise<string> {
  const response = await writeRequest(documentPath, {});
  expect(response.status, await response.clone().text()).toBe(200);
  return ((await response.json()) as { document: { id: string } }).document.id;
}

async function written(response: Response): Promise<string> {
  expect(response.status, await response.clone().text()).toBe(200);
  return ((await response.json()) as { sessionId: string }).sessionId;
}

function writeRequest(documentPath: string, headers: Record<string, string>) {
  return writeDocumentAt(
    `${host.url}/v1/brains/${brainId}`,
    `${documentPath}.md`,
    { content: `# ${documentPath}\n`, mode: 'replace' },
    { headers: { origin: host.url, ...headers } },
  );
}

test('a /v1 write stores the person, the type it sent, and its session as sent', async () => {
  const documentPath = `writer-${randomUUID()}`;
  const session = await written(
    await writeRequest(documentPath, {
      'openknowledge-connection-type': 'desktop_acp_cli',
      'openknowledge-session-id': 'thread-7f3a',
      'openknowledge-session-name': 'Claude Code',
    }),
  );
  const rows = await storedWriters(session);
  expect(rows.length).toBeGreaterThan(0);
  expect(new Set(rows.map((row) => JSON.stringify(row)))).toEqual(
    new Set([
      JSON.stringify({
        principal_id: person.id,
        actor_client_id: null,
        actor_connection_type: 'desktop_acp_cli',
        actor_session_id: 'thread-7f3a',
        actor_session_name: 'Claude Code',
      }),
    ]),
  );
});

test('a local browser page with no client that sends browser is stored as browser', async () => {
  const documentPath = `writer-${randomUUID()}`;
  const session = await written(
    await writeRequest(documentPath, { 'openknowledge-connection-type': 'browser' }),
  );
  expect((await storedWriters(session)).at(-1)).toEqual({
    principal_id: person.id,
    actor_client_id: null,
    actor_connection_type: 'browser',
    actor_session_id: null,
    actor_session_name: null,
  });
});

test('a person typing the CLI is stored as cli with no session', async () => {
  const documentPath = `writer-${randomUUID()}`;
  const session = await written(
    await writeRequest(documentPath, { 'openknowledge-connection-type': 'cli' }),
  );
  expect((await storedWriters(session)).at(-1)).toEqual({
    principal_id: person.id,
    actor_client_id: null,
    actor_connection_type: 'cli',
    actor_session_id: null,
    actor_session_name: null,
  });
});

test('a write with no type is accepted and stores no type', async () => {
  const documentPath = `writer-${randomUUID()}`;
  const documentId = await createdDocument(documentPath);
  const response = await fetch(
    `${host.url}/v1/brains/${brainId}/documents/${encodeURIComponent(documentId)}/content/write`,
    {
      method: 'POST',
      headers: { origin: host.url, 'content-type': 'application/json' },
      body: JSON.stringify({ content: `# ${documentPath}\n\nUntyped.\n`, mode: 'replace' }),
    },
  );
  const session = await written(response);
  expect((await storedWriters(session)).at(-1)).toEqual({
    principal_id: person.id,
    actor_client_id: null,
    actor_connection_type: null,
    actor_session_id: null,
    actor_session_name: null,
  });
});

test.each([['spaceship'], ['cloud_mcp'], ['system']])(
  'a write that sends the type %s is refused with 400 and stores nothing',
  async (type) => {
    const documentPath = `writer-${randomUUID()}`;
    await createdDocument(documentPath);
    const before = await updateCount();
    const response = await writeRequest(documentPath, { 'openknowledge-connection-type': type });
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({
      code: 'AGENT_HEADER_INVALID',
      message: expect.stringContaining('openknowledge-connection-type'),
      data: { field: 'openknowledge-connection-type' },
    });
    expect(await updateCount()).toBe(before);
  },
);

async function brainMcpCall(
  tool: string,
  args: Record<string, unknown>,
  headers: Record<string, string>,
  clientName = 'codex',
) {
  const response = await fetch(`${host.url}/mcp`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      'mcp-method': 'tools/call',
      'mcp-name': tool,
      'mcp-protocol-version': '2026-07-28',
      ...headers,
    },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: randomUUID(),
      method: 'tools/call',
      params: {
        name: tool,
        arguments: args,
        _meta: {
          'io.modelcontextprotocol/protocolVersion': '2026-07-28',
          'io.modelcontextprotocol/clientInfo': { name: clientName, version: '1.0.0' },
          'io.modelcontextprotocol/clientCapabilities': {},
        },
      },
    }),
  });
  const text = await response.text();
  expect(response.status, text).toBe(200);
  const body = JSON.parse(
    text.startsWith('event:') ? text.slice(text.indexOf('data: ') + 'data: '.length) : text,
  ) as { result?: { isError?: boolean; content?: unknown } };
  expect(body.result?.isError ?? false, JSON.stringify(body)).toBe(false);
}

function writersOfDoc(documentPath: string): Promise<StoredWriter[]> {
  return query<StoredWriter>(
    `SELECT u.principal_id, u.actor_client_id, u.actor_connection_type, u.actor_session_id, u.actor_session_name
     FROM doc_updates u JOIN docs d ON d.doc_id = u.doc_id WHERE d.name = ? ORDER BY u.rowid`,
    [`${documentPath}.md`],
  );
}

test('a tool the brain MCP serves through /v1 stores what the MCP request sent, or the client name and no type when it sent neither', async () => {
  const documentPath = `forwarded-${randomUUID()}`;
  const documentId = await createdDocument(documentPath);
  const before = (await writersOfDoc(documentPath)).length;
  await brainMcpCall(
    'properties',
    { documentId, set: { status: 'final' } },
    {
      'openknowledge-connection-type': 'desktop_acp_mcp',
      'openknowledge-session-id': 'props-session',
      'openknowledge-session-name': 'Codex',
    },
  );
  await brainMcpCall('properties', { documentId, set: { status: 'draft' } }, {});
  const rows = (await writersOfDoc(documentPath)).slice(before);
  expect(rows.length).toBeGreaterThanOrEqual(2);
  expect(rows[0]).toEqual({
    principal_id: person.id,
    actor_client_id: null,
    actor_connection_type: 'desktop_acp_mcp',
    actor_session_id: 'props-session',
    actor_session_name: 'Codex',
  });
  expect(rows.at(-1)).toEqual({
    principal_id: person.id,
    actor_client_id: null,
    actor_connection_type: null,
    actor_session_id: null,
    actor_session_name: 'codex',
  });
});

test.each([
  ['<Codex>', 'Codex'],
  ['Claude  Code', 'Claude Code'],
  ['Tool\nName', 'Tool Name'],
  [`Codex ${'x'.repeat(200)}`, `Codex ${'x'.repeat(122)}`],
])(
  'an MCP client name %j is stored as %j, the same as a name read from its run',
  async (sent, stored) => {
    const documentPath = `client-name-${randomUUID()}`;
    const documentId = await createdDocument(documentPath);
    await brainMcpCall('properties', { documentId, set: { status: 'final' } }, {}, sent);
    expect((await writersOfDoc(documentPath)).at(-1)?.actor_session_name).toBe(stored);
  },
);

test('a shell write through the local MCP door that sends local_mcp stores local_mcp and the client name', async () => {
  const documentPath = `local-mcp-exec-${randomUUID()}`;
  await brainMcpCall(
    'exec',
    { command: `printf 'from an outside MCP client\\n' > ${documentPath}.md` },
    { 'openknowledge-connection-type': 'local_mcp' },
  );
  expect(await writersOfDoc(documentPath)).toContainEqual({
    principal_id: person.id,
    actor_client_id: null,
    actor_connection_type: 'local_mcp',
    actor_session_id: null,
    actor_session_name: 'codex',
  });
});

test('restoring a page version stores the restoring person and the type and session they sent, under a restore session', async () => {
  const documentPath = `restore-${randomUUID()}`;
  const documentId = await createdDocument(documentPath);
  await written(
    await writeDocumentAt(
      `${host.url}/v1/brains/${brainId}`,
      `${documentPath}.md`,
      { content: '# changed\n', mode: 'replace' },
      { headers: { origin: host.url, 'openknowledge-connection-type': 'browser' } },
    ),
  );
  const headers = {
    origin: host.url,
    'openknowledge-connection-type': 'cli',
    'openknowledge-session-id': 'restore-chat',
    'openknowledge-session-name': 'Codex',
  };
  const listed = await fetch(
    `${host.url}/v1/brains/${brainId}/documents/${encodeURIComponent(documentId)}/versions`,
    { headers },
  );
  expect(listed.status, await listed.clone().text()).toBe(200);
  const items = ((await listed.json()) as { items: { version: string }[] }).items;
  const epoch = items[0]?.version.split('.')[0];
  if (epoch === undefined) throw new Error('no version listed');
  const oldest = `${epoch}.1`;
  const restoredRows = () =>
    query<StoredWriter>(
      `SELECT principal_id, actor_client_id, actor_connection_type,
         actor_session_id, actor_session_name FROM doc_updates
       WHERE doc_id = ? AND session LIKE 'restore-%'`,
      [documentId],
    );

  const restored = await fetch(
    `${host.url}/v1/brains/${brainId}/documents/${encodeURIComponent(documentId)}/versions/${encodeURIComponent(oldest)}/restore`,
    { method: 'POST', headers: { ...headers, 'content-type': 'application/json' }, body: '{}' },
  );
  expect(restored.status, await restored.clone().text()).toBe(200);
  await expect
    .poll(async () => (await restoredRows()).length, { timeout: 10_000 })
    .toBeGreaterThan(0);

  const rows = await restoredRows();
  for (const row of rows)
    expect(row).toMatchObject({
      principal_id: person.id,
      actor_connection_type: 'cli',
      actor_session_id: 'restore-chat',
      actor_session_name: 'Codex',
    });
});
