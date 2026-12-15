import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { generateResourceId } from '@inkeep/openknowledge-core/resource-ids';
import { describe, expect, test } from 'vitest';
import { brainToolDefinitions, brainToolJsonSchemas } from './definitions.ts';

const definitions = brainToolDefinitions();
const VERSION_ID = generateResourceId('assetVersion');
const DOCUMENT_ID = 'doc_01jcx3r7m8e9fq2v5w6yz0abcd';
const ASSET_ID = generateResourceId('asset');

function schema(name: string) {
  const definition = definitions.find((candidate) => candidate.name === name);
  if (!definition) throw new Error(`Missing brain tool: ${name}`);
  return definition.config.inputSchema;
}

test('the package catalog imports without tool implementations or server runtime', () => {
  const output = execFileSync(
    process.execPath,
    [
      '--conditions=@inkeep/source',
      '--input-type=module',
      '--eval',
      `import { registerHooks } from 'node:module';
const loaded = [];
registerHooks({ load(url, context, nextLoad) {
  loaded.push(url);
  return nextLoad(url, context);
} });
const catalog = await import('@inkeep/openknowledge-server/brain-tool-definitions');
process.stdout.write(JSON.stringify({ loaded, names: catalog.brainToolDefinitions().map(tool => tool.name) }));`,
    ],
    { cwd: fileURLToPath(new URL('../../..', import.meta.url)), encoding: 'utf8', timeout: 10_000 },
  );
  const result: { loaded: string[]; names: string[] } = JSON.parse(output);
  expect(result.names).toEqual([
    'brains',
    'exec',
    'properties',
    'versions',
    'skills',
    'search',
    'comments',
    'trash',
    'upload',
    'read_asset',
    'links',
    'settings',
  ]);
  const owned = result.loaded.filter((url) => url.includes('/packages/server/src/'));
  expect(owned.length).toBeGreaterThan(7);
  for (const url of owned) {
    expect(url).toMatch(
      /\/(?:mcp\/(?:brain\/(?:definitions(?:\/[^/]+)?\.ts|unexposed-operations\.ts|federated\/catalog\.ts|generated\/(?:tools\/(?:operations|input|registry|assemble)|naming\/derive-op|extras\/(?:types|brains-list|brains-create-local|brains-delete|brains-folder-sync|upload|budgeted-answers|record-ids|retired-answer-fields))\.ts|shared\/(?:schemas|request-body|open-output|budget)\.ts))|public-api\/local-v1-routes\.ts)$/,
    );
  }
  expect(
    result.loaded.some((url) => url.includes('/packages/core/src/brain-tool-schemas.ts')),
  ).toBe(true);
  expect(result.loaded.some((url) => url.includes('/packages/core/src/index.ts'))).toBe(false);
  expect(result.loaded.some((url) => url.includes('@modelcontextprotocol'))).toBe(false);
});

test('schema objects and JSON schema listings are reused across consumers', () => {
  expect(brainToolDefinitions()).toBe(definitions);
  expect(brainToolJsonSchemas()).toBe(brainToolJsonSchemas());
  expect(JSON.parse(JSON.stringify(brainToolJsonSchemas()))).toHaveLength(12);
});

describe('nested tool operations', () => {
  test.each([
    { kind: 'lookup_document', path: 'notes.md' },
    { kind: 'list_document', documentId: DOCUMENT_ID },
    { kind: 'list_document', documentId: DOCUMENT_ID, cursor: 'MTA=', limit: 10 },
    { kind: 'get_document', documentId: DOCUMENT_ID, version: 'v1' },
    { kind: 'restore_document', documentId: DOCUMENT_ID, version: 'v1' },
    { kind: 'list_asset', assetId: ASSET_ID },
    { kind: 'list_asset', assetId: ASSET_ID, cursor: 'MTA=', limit: 10 },
    { kind: 'get_asset', assetId: ASSET_ID, version: VERSION_ID },
    { kind: 'get_asset', assetId: ASSET_ID, version: 'ab'.repeat(16) },
    { kind: 'list_asset', assetId: ASSET_ID, includeDownloadLink: true },
    { kind: 'get_asset', assetId: ASSET_ID, version: VERSION_ID, includeDownloadLink: false },
    { kind: 'restore_asset', assetId: ASSET_ID, version: VERSION_ID, ifMatch: '"etag"' },
  ])('versions accepts $kind', (op) => {
    expect(schema('versions').safeParse({ op }).success).toBe(true);
  });

  test.each([
    { kind: 'list_document', docName: 'notes' },
    { kind: 'get_document', docName: 'notes', version: 'v1' },
    { kind: 'restore_document', docName: 'notes', version: 'v1' },
  ])('versions refuses $kind that names its document by name', (op) => {
    expect(schema('versions').safeParse({ op }).success).toBe(false);
  });

  test.each([
    { kind: 'list_asset', path: 'images/a.png' },
    { kind: 'list_asset', assetId: ASSET_ID, path: 'images/a.png' },
    { kind: 'get_asset', path: 'images/a.png', version: VERSION_ID },
    { kind: 'restore_asset', path: 'images/a.png', version: VERSION_ID, ifMatch: '"etag"' },
  ])('versions refuses $kind that names its file by path', (op) => {
    expect(schema('versions').safeParse({ op }).success).toBe(false);
  });

  test.each([
    { kind: 'list_asset', assetId: ASSET_ID, includeDownloadLink: 'yes' },
    { kind: 'get_asset', assetId: ASSET_ID, version: VERSION_ID, includeDownloadLink: 1 },
    {
      kind: 'restore_asset',
      assetId: ASSET_ID,
      version: VERSION_ID,
      ifMatch: '"etag"',
      includeDownloadLink: true,
    },
  ])('versions refuses $kind with an includeDownloadLink it does not take', (op) => {
    expect(schema('versions').safeParse({ op }).success).toBe(false);
  });

  test.each([
    { kind: 'list' },
    { kind: 'import', source: 'owner/repo/skill' },
    { kind: 'import', source: 'owner/repo', skill: 'review' },
  ])('skills accepts $kind', (op) => {
    expect(schema('skills').safeParse({ op }).success).toBe(true);
  });

  test.each([
    { kind: 'list' },
    { kind: 'get', threadId: 'thread-one' },
    {
      kind: 'create',
      path: 'notes.md',
      target: { kind: 'document' },
      visibility: 'shared',
      body: 'Please review',
    },
    {
      kind: 'create',
      path: 'notes.md',
      target: { kind: 'text', quote: 'Review' },
      visibility: 'private',
      body: 'Please review',
    },
    {
      kind: 'create',
      documentId: 'doc_01m7p56r9wf3jtg6dpvx1etd73',
      target: { kind: 'property', key: 'status', path: ['state', 0] },
      visibility: 'shared',
      body: 'Please review',
    },
    { kind: 'update', threadId: 'thread-one', status: 'resolved' },
    { kind: 'update', threadId: 'thread-one', status: 'open' },
    { kind: 'create_message', threadId: 'thread-one', body: 'Reviewed' },
    { kind: 'update_message', threadId: 'thread-one', messageId: 'message-one', body: 'Edited' },
    { kind: 'delete_message', threadId: 'thread-one', messageId: 'message-one' },
    { kind: 'delete', threadId: 'thread-one' },
  ])('comments accepts $kind', (op) => {
    expect(schema('comments').safeParse({ op }).success).toBe(true);
  });

  test.each(['versions', 'skills', 'comments'])('%s refuses an unknown operation', (name) => {
    expect(schema(name).safeParse({ op: { kind: 'unknown' } }).success).toBe(false);
  });
});

test('search takes the /v1 fields except the deprecated source', () => {
  const input = schema('search');
  expect(input.parse({ query: ' notes ', intent: 'omnibar' })).toEqual({
    query: 'notes',
    intent: 'omnibar',
    limit: 20,
  });
  expect(input.safeParse({ query: 'notes', source: 'http' }).success).toBe(false);
  expect(input.safeParse({ query: 'x'.repeat(200) }).success).toBe(true);
  expect(input.safeParse({ query: 'x'.repeat(201) }).success).toBe(false);
});

test('stdin is optional well-formed text in the shared schema and its JSON catalog', () => {
  const input = schema('exec');
  expect(input.safeParse({ command: 'cat' }).success).toBe(true);
  const json = brainToolJsonSchemas().find((tool) => tool.name === 'exec')?.inputSchema;
  const pattern = json?.properties?.stdin?.pattern;
  expect(typeof pattern).toBe('string');
  if (typeof pattern !== 'string') throw new Error('Missing stdin pattern');
  for (const stdin of ['', 'é', '😀', `${'a'.repeat(9000)}é`, '\ufefftext', '\r\n']) {
    expect(input.safeParse({ command: 'cat', stdin }).success).toBe(true);
    expect(new RegExp(pattern, 'u').test(stdin)).toBe(true);
  }
  for (const stdin of ['\0', '\ud800', '\udc00', 'ok\ud800x']) {
    expect(input.safeParse({ command: 'cat', stdin }).success).toBe(false);
    expect(new RegExp(pattern, 'u').test(stdin)).toBe(false);
  }
});
