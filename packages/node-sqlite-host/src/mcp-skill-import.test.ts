import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DEFAULT_DIAGNOSTICS_RECORD } from '@inkeep/openknowledge-core/settings';
import { forwardToolCall } from '@inkeep/openknowledge-server/brain-forwarding';
import { createSkillRegistryApi } from '@inkeep/openknowledge-server/skill-registry-api';
import { afterAll, beforeAll, expect, test, vi } from 'vitest';
import { bootNodeBrain } from './boot.ts';
import { localTokenResolver } from './token-resolver.ts';

let directory: string;
let host: Awaited<ReturnType<typeof bootNodeBrain>>;
const network = fetch;
const providerRequests: { url: string; authorization: string | null }[] = [];
const sourceSkill = '---\nname: normal\ndescription: A source skill.\n---\n# Source skill\n';
const registry = (async (input: RequestInfo | URL, init?: RequestInit) => {
  const url = input instanceof Request ? input.url : String(input);
  if (url.startsWith('https://skills.sh/api/search'))
    return Response.json({
      skills: [{ id: 'acme/normal/normal', name: 'normal', source: 'acme/normal', installs: 3 }],
    });
  if (!url.startsWith('https://skills.sh/api/download/')) return network(input, init);
  providerRequests.push({ url, authorization: new Headers(init?.headers).get('authorization') });
  return Response.json({
    files: [
      { path: 'SKILL.md', contents: sourceSkill },
      { path: 'refs/guide.md', contents: '# Guide\n' },
    ],
  });
}) as typeof fetch;

beforeAll(async () => {
  directory = await mkdtemp(join(tmpdir(), 'ok-si-'));
  vi.stubGlobal('fetch', registry);
  host = await bootNodeBrain({
    diagnosticsRecord: DEFAULT_DIAGNOSTICS_RECORD,
    databasePath: join(directory, 'project.sqlite'),
    brainId: '32345678-1234-4234-8234-123456789012',
    principalResolver: localTokenResolver('skill-secret', 'local-person'),
    fetch: registry,
  });
});
afterAll(async () => {
  vi.unstubAllGlobals();
  await host?.close();
  if (directory) await rm(directory, { recursive: true, force: true });
});

async function call(tool: string, args: Record<string, unknown>) {
  return forwardToolCall(
    (request) => network(request),
    `${host.url}/mcp`,
    {
      authorization: 'Bearer skill-secret',
      'openknowledge-session-name': 'skill-import',
      'openknowledge-session-id': 'skill-session',
      'openknowledge-connection-type': 'local_mcp',
    },
    {
      tool,
      readOnly: false,
      arguments: args,
      signal: AbortSignal.timeout(60_000),
      client: { name: 'skill-test', version: '1' },
    },
    () => {
      throw new Error('Missing test project');
    },
  );
}

async function listedTools(): Promise<string[]> {
  const body = { jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} };
  const response = await network(`${host.url}/mcp`, {
    method: 'POST',
    headers: {
      authorization: 'Bearer skill-secret',
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      'openknowledge-connection-type': 'local_mcp',
    },
    body: JSON.stringify(body),
  });
  const text = await response.text();
  const json = JSON.parse(text.slice(text.indexOf('{'), text.lastIndexOf('}') + 1)) as {
    result: { tools: { name: string }[] };
  };
  return json.result.tools.map(({ name }) => name);
}

test('an import lands in .agents/skills, credited to the calling agent session, without forwarding credentials', async () => {
  const imported = await call('skills', {
    op: {
      kind: 'import',
      source: 'acme/normal',
      skill: 'normal',
      summary: 'Import reviewed skill',
    },
  });
  expect(imported.isError, JSON.stringify(imported)).toBeFalsy();
  expect(imported.structuredContent).toMatchObject({
    skill: { name: 'normal', path: '.agents/skills/normal/SKILL.md' },
    outcome: 'created',
  });
  expect(imported.structuredContent).not.toHaveProperty('warnings');
  expect(
    (await call('exec', { command: 'cat .agents/skills/normal/refs/guide.md', advise: false }))
      .structuredContent,
  ).toMatchObject({ stdout: '# Guide\n' });
  const metadata = await call('versions', {
    op: { kind: 'lookup_document', path: '.agents/skills/normal/refs/guide.md' },
  });
  expect(metadata.isError, JSON.stringify(metadata)).toBeFalsy();
  const { id: documentId } = metadata.structuredContent as { id: string };
  const versions = await call('versions', { op: { kind: 'list_document', documentId } });
  expect(versions.isError, JSON.stringify(versions)).toBeFalsy();
  expect(versions.structuredContent).toMatchObject({
    items: expect.arrayContaining([
      expect.objectContaining({
        contributors: [
          {
            createdBy: expect.objectContaining({ userId: 'local-person' }),
            actor: { name: expect.any(String) },
          },
        ],
        summaries: ['Import reviewed skill'],
      }),
    ]),
  });
  expect(providerRequests.every((request) => request.authorization === null)).toBe(true);
  const listed = await call('skills', { op: { kind: 'list' } });
  expect(listed.structuredContent).toMatchObject({
    items: [{ name: 'normal', path: '.agents/skills/normal/SKILL.md' }],
  });
});

test.each(['/outside', '.claude/skills'])(
  'an import naming the folder %j is refused and applies nothing',
  async (path) => {
    const refused = await call('skills', {
      op: { kind: 'import', source: 'acme/normal', skill: 'other', path },
    });
    expect(refused.isError, JSON.stringify(refused)).toBe(true);
    expect(JSON.stringify(refused.content)).toContain('Unrecognized key');
    const listed = await call('skills', { op: { kind: 'list' } });
    expect(listed.structuredContent).toMatchObject({ items: [{ name: 'normal' }] });
  },
);

test('skill_registry is listed once the host local API is bound, and searches through it', async () => {
  expect(await listedTools()).not.toContain('skill_registry');
  const settings = createSkillRegistryApi({ projectDir: directory, fetch: registry });
  host.bindAccountApi({
    servedProcedures: new Set(settings.procedures.keys()),
    fetch: async (request) => settings.app.fetch(request),
  });
  expect(await listedTools()).toContain('skill_registry');
  const searched = await call('skill_registry', { op: { kind: 'search', query: 'normal' } });
  expect(searched.structuredContent).toMatchObject({
    items: [{ name: 'normal', source: 'acme/normal' }],
  });
});
