import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseFrontmatterRecord } from '@inkeep/openknowledge-core';
import { DEFAULT_DIAGNOSTICS_RECORD } from '@inkeep/openknowledge-core/settings';
import { connectFetchMcpClient } from '@inkeep/openknowledge-server/testing';
import { afterAll, beforeAll, expect, test } from 'vitest';
import { bootNodeBrain } from './boot.ts';

const brainId = '32345678-1234-4234-8234-123456789012';
let home: string;
let host: Awaited<ReturnType<typeof bootNodeBrain>>;
let client: Awaited<ReturnType<typeof connectFetchMcpClient>>;

beforeAll(async () => {
  home = await mkdtemp(join(tmpdir(), 'ok-properties-'));
  host = await bootNodeBrain({
    diagnosticsRecord: DEFAULT_DIAGNOSTICS_RECORD,
    databasePath: join(home, 'project.sqlite'),
    brainId,
    localPrincipal: {
      id: 'principal-properties',
      displayName: 'Properties',
      displayEmail: 'properties@example.test',
      display_name: 'Properties',
      display_email: 'properties@example.test',
      source: 'synthesized' as const,
      createdAt: '2026-01-01T00:00:00.000Z',
    },
  });
  client = await connectFetchMcpClient(
    `${host.url}/mcp`,
    async (input, init) => {
      const headers = new Headers(init?.headers);
      headers.set('openknowledge-session-id', 'properties-session');
      headers.set('openknowledge-session-name', 'properties-agent');
      return fetch(input, { ...init, headers });
    },
    { era: 'modern' },
  );
}, 60_000);

afterAll(async () => {
  await client?.close();
  await host?.close();
  if (home) await rm(home, { recursive: true, force: true });
});

async function exec(command: string, stdin?: string): Promise<string> {
  const result = await client.callTool({
    name: 'exec',
    arguments: { command, ...(stdin === undefined ? {} : { stdin }), advise: false },
  });
  expect(result.isError, JSON.stringify(result)).toBeFalsy();
  return (result.structuredContent as { stdout: string }).stdout;
}

async function page(path: string): Promise<{ frontmatter: unknown; body: string }> {
  const source = await exec(`cat ${path}`);
  return {
    frontmatter: parseFrontmatterRecord(source),
    body: source.slice(source.indexOf('\n---\n', 4) + 5),
  };
}

async function documentIdAt(path: string): Promise<string> {
  const response = await fetch(
    `${host.url}/v1/brains/${brainId}/documents/lookup?${new URLSearchParams({ path })}`,
    { headers: { 'openknowledge-connection-type': 'cli', origin: host.url } },
  );
  expect(response.status, await response.clone().text()).toBe(200);
  return ((await response.json()) as { id: string }).id;
}

function errorText(result: Awaited<ReturnType<typeof client.callTool>>): string {
  expect(result.isError).toBe(true);
  return JSON.stringify(result.content);
}

test('properties adds and removes single tags and sets a property without touching the body', async () => {
  await exec('cat > lists.md', '---\ntitle: Notes\ntags: [a, draft, b, draft]\n---\n\nAlpha.\n');
  const result = await client.callTool({
    name: 'properties',
    arguments: {
      documentId: await documentIdAt('lists.md'),
      set: { status: 'final' },
      listChanges: { tags: { add: ['c', 'a'], remove: ['draft'] }, aliases: { add: ['Notebook'] } },
    },
  });
  expect(result.isError, JSON.stringify(result)).toBeFalsy();
  expect(await page('lists.md')).toEqual({
    frontmatter: { title: 'Notes', tags: ['a', 'b', 'c'], status: 'final', aliases: ['Notebook'] },
    body: '\nAlpha.\n',
  });
});

test('properties refuses a value named in both add and remove and changes nothing', async () => {
  const source = '---\ntitle: Notes\ntags: [a]\n---\n\nAlpha.\n';
  await exec('cat > repeated.md', source);
  const result = await client.callTool({
    name: 'properties',
    arguments: {
      documentId: await documentIdAt('repeated.md'),
      listChanges: { tags: { add: ['x'], remove: ['x'] }, aliases: { add: ['Notebook'] } },
    },
  });
  expect(errorText(result)).toContain('both add and remove');
  expect(await exec('cat repeated.md')).toBe(source);
});

test('properties refuses a property named in both set and listChanges and changes nothing', async () => {
  const source = '---\ntitle: Notes\ntags: [a]\n---\n\nAlpha.\n';
  await exec('cat > overlap.md', source);
  const result = await client.callTool({
    name: 'properties',
    arguments: {
      documentId: await documentIdAt('overlap.md'),
      set: { tags: ['b'] },
      listChanges: { tags: { add: ['c'] } },
    },
  });
  expect(errorText(result)).toContain('tags is named in both set and listChanges');
  expect(await exec('cat overlap.md')).toBe(source);
});

test('skills replace creates a skill and update changes its body and properties together', async () => {
  const name = 'journal';
  const created = await client.callTool({
    name: 'skills',
    arguments: {
      op: {
        kind: 'replace',
        name,
        frontmatter: { description: 'Write entries.', tags: ['work'] },
        body: 'Old',
      },
    },
  });
  expect(created.isError, JSON.stringify(created)).toBeFalsy();
  const updated = await client.callTool({
    name: 'skills',
    arguments: {
      op: {
        kind: 'update',
        name,
        frontmatter: { license: 'MIT' },
        body: 'New\n',
        listChanges: { tags: { add: ['notes'] } },
      },
    },
  });
  expect(updated.isError, JSON.stringify(updated)).toBeFalsy();
  expect(await page('.agents/skills/journal/SKILL.md')).toEqual({
    frontmatter: { name, description: 'Write entries.', license: 'MIT', tags: ['work', 'notes'] },
    body: 'New\n',
  });
});

test('skills update adds a tag to a skill and keeps its description and body', async () => {
  await exec(
    'mkdir -p .agents/skills/trip-log && cat > .agents/skills/trip-log/SKILL.md',
    '---\nname: trip-log\ndescription: Log a fishing trip.\ntags: [fishing]\n---\n\n# Trip log\n',
  );
  const result = await client.callTool({
    name: 'skills',
    arguments: {
      op: { kind: 'update', name: 'trip-log', listChanges: { tags: { add: ['q3', 'fishing'] } } },
    },
  });
  expect(result.isError, JSON.stringify(result)).toBeFalsy();
  expect(await page('.agents/skills/trip-log/SKILL.md')).toEqual({
    frontmatter: { name: 'trip-log', description: 'Log a fishing trip.', tags: ['fishing', 'q3'] },
    body: '\n# Trip log\n',
  });
});
