import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { createLocalApiClient } from '@inkeep/openknowledge-core/local-api';
import {
  createPublicApiClient,
  SESSION_ID_HEADER,
  SESSION_NAME_HEADER,
} from '@inkeep/openknowledge-core/public-api';
import { encodeSkillCompanion } from '@inkeep/openknowledge-core/skills-catalog';
import { describe, expect, test } from 'vitest';
import * as Y from 'yjs';
import {
  connectFetchMcpClient,
  type connectMcpTestClient,
} from '../../../server/src/mcp/client.test-helper.ts';
import {
  agentPatch,
  agentWriteMdRequest,
  cliFetch,
  createPageRequest,
  createTestClient,
  createTestServer,
  deletePageRequest,
  pollUntil,
  type TestClient,
  type TestServer,
} from './test-harness';

interface WriteBody {
  docName: string;
  markdown: string;
  position: 'append' | 'prepend' | 'replace';
  agentId?: string;
  extension?: string;
}

async function setupDoc(server: TestServer, docName: string): Promise<void> {
  const response = await createPageRequest(server.baseUrl, { path: `${docName}.md` });
  expect(response.ok).toBe(true);
}

function write(server: TestServer, body: WriteBody): Promise<Response> {
  return agentWriteMdRequest(server.baseUrl, body);
}

const REFUSAL_DETAIL =
  'Another writer changed this document recently. Wait a few seconds and retry. An append or prepend is not refused.';

async function expectConcurrentReplaceRefused(
  response: Response,
  docName: string,
  file = `${docName}.md`,
): Promise<void> {
  expect(response.status).toBe(409);
  const answer = (await response.json()) as Record<string, unknown>;
  expect(answer).toMatchObject({
    code: 'CONCURRENT_OVERWRITE_REFUSED',
    message: `Concurrent overwrite refused. ${REFUSAL_DETAIL}`,
    data: { file },
  });
  expect(response.headers.get('Retry-After')).toBe('3');
}

async function createWithContent(
  server: TestServer,
  docName: string,
  content: string,
  agentId?: string,
): Promise<void> {
  const response = await createPageRequest(
    server.baseUrl,
    { path: `${docName}.md`, content },
    agentId === undefined
      ? {}
      : { headers: { [SESSION_ID_HEADER]: agentId, [SESSION_NAME_HEADER]: agentId } },
  );
  expect(response.status).toBe(201);
}

function agentHeaders(agentId: string): Record<string, string> {
  return { [SESSION_ID_HEADER]: agentId, [SESSION_NAME_HEADER]: agentId };
}

async function contentAt(server: TestServer, path: string): Promise<string> {
  const response = await cliFetch(
    `${server.baseUrl}/v1/brains/local/documents/content?${new URLSearchParams({ path })}`,
  );
  expect(response.status).toBe(200);
  const { content } = (await response.json()) as { content?: unknown };
  if (typeof content !== 'string') throw new Error(`the content read of ${path} named no content`);
  return content;
}

function contentOf(server: TestServer, docName: string): Promise<string> {
  return contentAt(server, `${docName}.md`);
}

async function importPage(
  server: TestServer,
  path: string,
  content: string,
  agentId?: string,
): Promise<string> {
  const response = await cliFetch(`${server.baseUrl}/v1/brains/local/files/import`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      ...(agentId === undefined ? {} : agentHeaders(agentId)),
    },
    body: JSON.stringify({ path, base64: Buffer.from(content).toString('base64') }),
  });
  expect(response.status).toBe(201);
  const imported = (await response.json()) as Record<string, unknown>;
  expect(imported).toMatchObject({ kind: 'document', id: expect.any(String) });
  expect(imported).not.toHaveProperty('deduped');
  if (typeof imported.path !== 'string') throw new Error(`the import of ${path} named no path`);
  return imported.path;
}

type McpClient = Awaited<ReturnType<typeof connectMcpTestClient>>;

function brainMcpClientSending(
  server: TestServer,
  sent: Record<string, string>,
  clientName: string,
): Promise<McpClient> {
  const send: typeof fetch = (input, init) => {
    const headers = new Headers(init?.headers);
    for (const [name, value] of Object.entries(sent)) headers.set(name, value);
    return cliFetch(input, { ...init, headers });
  };
  return connectFetchMcpClient(`${server.baseUrl}/brain-mcp`, send, { name: clientName });
}

function brainMcpClient(server: TestServer, agentId: string): Promise<McpClient> {
  return brainMcpClientSending(server, agentHeaders(agentId), agentId);
}

async function uploadPage(client: McpClient, name: string, content: string): Promise<void> {
  const bytes = Buffer.from(content);
  const uploaded = await client.callTool({
    name: 'upload',
    arguments: {
      name,
      content: bytes.toString('base64'),
      size: bytes.byteLength,
      sha256: createHash('sha256').update(bytes).digest('hex'),
    },
  });
  expect(uploaded.isError).toBeUndefined();
  expect(uploaded.structuredContent).toMatchObject({
    kind: 'document',
    document: { path: name },
    deduped: false,
  });
}

async function withBrainMcpAgent(
  run: (server: TestServer, agent: McpClient) => Promise<void>,
): Promise<void> {
  const server = await createTestServer({ debounce: 50, maxDebounce: 200 });
  try {
    const agent = await brainMcpClient(server, 'agent-a');
    try {
      await run(server, agent);
    } finally {
      await agent.close();
    }
  } finally {
    await server.cleanup();
  }
}

async function execCreate(client: McpClient, path: string, content: string): Promise<void> {
  const ran = await client.callTool({
    name: 'exec',
    arguments: { command: `cat > '${path}'`, stdin: content, advise: false },
  });
  expect(ran.isError).toBeFalsy();
  expect(ran.structuredContent).toMatchObject({
    exitCode: 0,
    wrote: [expect.objectContaining({ op: 'create' })],
  });
}

function skillFiles(name: string): { path: string; text: string }[] {
  return [
    {
      path: 'SKILL.md',
      text: `---\nname: ${name}\ndescription: A synthetic skill.\n---\n# From A\n\nAlpha.\n`,
    },
    { path: 'refs/guide.md', text: '# Guide from A\n\nAlpha.\n' },
  ];
}

async function importSkill(
  server: TestServer,
  name: string,
  agentId?: string,
  extra: Record<string, unknown> = {},
): Promise<string> {
  const response = await cliFetch(`${server.baseUrl}/v1/brains/local/skills/import`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      ...(agentId === undefined ? {} : agentHeaders(agentId)),
    },
    body: JSON.stringify({
      source: `acme/${name}`,
      skill: name,
      files: skillFiles(name),
      ...extra,
    }),
  });
  expect(response.status).toBe(201);
  expect(await response.json()).toMatchObject({ outcome: 'created' });
  return `.agents/skills/${name}`;
}

async function importSkillOverBrainMcp(
  server: TestServer,
  sent: Record<string, string>,
  name: string,
): Promise<string> {
  const sourceRoot = mkdtempSync(join(tmpdir(), 'replace-refusal-brain-skill-'));
  const importer = await brainMcpClientSending(server, sent, 'writer-a');
  try {
    const source = join(sourceRoot, name);
    for (const { path, text } of skillFiles(name)) {
      mkdirSync(dirname(join(source, path)), { recursive: true });
      writeFileSync(join(source, path), text);
    }
    const imported = await importer.callTool({
      name: 'skills',
      arguments: { op: { kind: 'import', source, skill: name } },
    });
    expect(imported.isError, JSON.stringify(imported.content)).toBeFalsy();
    expect(imported.structuredContent).toMatchObject({ outcome: 'created' });
  } finally {
    await importer.close();
    rmSync(sourceRoot, { recursive: true, force: true });
  }
  return `.agents/skills/${name}/SKILL`;
}

async function replaceThroughDocumentsApi(
  server: TestServer,
  sent: Record<string, string>,
  docName: string,
  content: string,
): Promise<void> {
  const api = createPublicApiClient({
    connection: { connectionType: 'cli' },
    origin: server.baseUrl,
    validation: 'except-outputs',
    headers: sent,
  });
  const { id } = await api.brains.documents.lookup({ brainId: 'local', path: `${docName}.md` });
  await api.brains.documents.content.write({
    brainId: 'local',
    documentId: id,
    content,
    mode: 'replace',
  });
}

const UNNAMED_CONNECTION = { [SESSION_ID_HEADER]: 'unnamed-connection' };

function skillName(): string {
  return `skill-${crypto.randomUUID().slice(0, 8)}`;
}

async function concurrentOverwriteRefusals(server: TestServer): Promise<number> {
  const api = createLocalApiClient({ validation: 'except-outputs', origin: server.baseUrl });
  const { concurrentOverwriteRefused } = await api.metrics.reconciliation.get();
  if (typeof concurrentOverwriteRefused !== 'number') {
    throw new Error(
      'GET /v1/local/metrics/reconciliation answered without a numeric concurrentOverwriteRefused',
    );
  }
  return concurrentOverwriteRefused;
}

function addWysiwygParagraph(client: TestClient, text: string): void {
  const paragraph = new Y.XmlElement('paragraph');
  const leaf = new Y.XmlText();
  leaf.insert(0, text);
  paragraph.insert(0, [leaf]);
  client.fragment.push([paragraph]);
}

async function expectHumanWriteRefused(
  server: TestServer,
  docName: string,
  edit: (client: TestClient) => void,
  agentId: string | undefined = 'agent-after-human',
): Promise<void> {
  await setupDoc(server, docName);
  const client = await createTestClient(server.port, docName);
  try {
    edit(client);
    await pollUntil(() => {
      const document = server.hocuspocus.documents.get(docName);
      return document?.getText('source').toString().includes('Human edit') ?? false;
    });
    const before = server.hocuspocus.documents.get(docName)?.getText('source').toString();
    const response = await write(server, {
      docName,
      markdown: '# Agent replacement\n',
      position: 'replace',
      agentId,
    });
    expect(response.status).toBe(409);
    expect(server.hocuspocus.documents.get(docName)?.getText('source').toString()).toBe(before);
  } finally {
    await client.cleanup();
  }
}

async function withTestServer(run: (server: TestServer) => Promise<void>): Promise<void> {
  const server = await createTestServer({ debounce: 50, maxDebounce: 200 });
  try {
    await run(server);
  } finally {
    await server.cleanup();
  }
}

function publicApiSending(server: TestServer, sent: Record<string, string>) {
  return createPublicApiClient({
    connection: { connectionType: 'cli' },
    origin: server.baseUrl,
    validation: 'except-outputs',
    headers: sent,
  });
}

async function duplicatePathAs(
  server: TestServer,
  sent: Record<string, string>,
  kind: 'file' | 'folder',
  path: string,
): Promise<string[]> {
  const api = publicApiSending(server, sent);
  if (kind === 'file') {
    const source = await api.brains.documents.lookup({ brainId: 'local', path });
    const { document } = await api.brains.documents.duplicate({
      params: { brainId: 'local', documentId: source.id },
      body: {},
    });
    return [document.path.replace(/\.mdx?$/, '')];
  }
  const folder = await api.brains.folders.lookup({ brainId: 'local', path });
  const { folder: copy } = await api.brains.folders.duplicate({
    params: { brainId: 'local', folderId: folder.id },
    body: {},
  });
  const listing = await api.brains.files.list({
    params: { brainId: 'local' },
    query: { folderId: copy.id, recursive: true, kind: ['document'] },
    headers: {},
  });
  if (listing.status !== 200 || listing.body.nextCursor !== null)
    throw new Error('Expected the two copied pages in one listing');
  return listing.body.items.flatMap((item) =>
    item.kind === 'document' ? [item.path.replace(/\.mdx?$/, '')] : [],
  );
}

async function duplicatePageAs(server: TestServer, sent: Record<string, string>): Promise<string> {
  const source = `duplicate-source-${crypto.randomUUID()}`;
  await createWithContent(server, source, '# From A\n\nAlpha.\n');
  const copies = await duplicatePathAs(server, sent, 'file', `${source}.md`);
  expect(copies).toHaveLength(1);
  const [copy] = copies;
  if (copy === undefined) throw new Error(`the duplicate of ${source} named no copy`);
  return copy;
}

async function duplicateSkillAs(server: TestServer, sent: Record<string, string>): Promise<string> {
  const name = skillName();
  await importSkill(server, name);
  const toName = `${name}-copy`;
  await publicApiSending(server, sent).brains.skills.duplicate({ brainId: 'local', name, toName });
  return `.agents/skills/${toName}`;
}

async function expectPeerReplaceRefused(server: TestServer, docName: string): Promise<void> {
  const response = await write(server, {
    docName,
    markdown: '# From B\n',
    position: 'replace',
    agentId: 'agent-b',
  });
  await expectConcurrentReplaceRefused(response, docName);
  const after = await contentOf(server, docName);
  expect(after).toContain('Alpha.');
  expect(after).not.toContain('From B');
}

async function expectIdentifiedReplaceAccepted(
  server: TestServer,
  docName: string,
  agentId: string,
): Promise<void> {
  const response = await write(server, {
    docName,
    markdown: '# Second\n',
    position: 'replace',
    agentId,
  });
  expect(response.status).toBe(200);
  expect(await contentOf(server, docName)).toContain('# Second');
}

describe('concurrent whole-document replace refusal', () => {
  test('a targeted patch still lands after a concurrent replace was refused', async () => {
    const server = await createTestServer({ debounce: 50, maxDebounce: 200 });
    try {
      const docName = `patch-recovery-${crypto.randomUUID()}`;
      await setupDoc(server, docName);
      expect(
        (
          await write(server, {
            docName,
            markdown: '# From A\n\nAlpha.\n',
            position: 'replace',
            agentId: 'writer-a',
          })
        ).status,
      ).toBe(200);
      await expectConcurrentReplaceRefused(
        await write(server, {
          docName,
          markdown: '# From B\n',
          position: 'replace',
          agentId: 'writer-b',
        }),
        docName,
      );
      expect(
        await agentPatch(server, 'Alpha.', 'Targeted edit.', docName, { agentId: 'writer-b' }),
      ).toEqual({ ok: true });
      expect(server.hocuspocus.documents.get(docName)?.getText('source').toString()).toContain(
        'Targeted edit.',
      );
    } finally {
      await server.cleanup();
    }
  });

  test('two identified agents cannot replace the same document concurrently', async () => {
    const server = await createTestServer({ debounce: 50, maxDebounce: 200 });
    try {
      const docName = `agent-race-${crypto.randomUUID()}`;
      await setupDoc(server, docName);
      const refusalsBefore = await concurrentOverwriteRefusals(server);
      const [first, second] = await Promise.all([
        write(server, {
          docName,
          markdown: '# From A\n\nAlpha.\n',
          position: 'replace',
          agentId: 'agent-a',
        }),
        write(server, {
          docName,
          markdown: '# From B\n\nBeta.\n',
          position: 'replace',
          agentId: 'agent-b',
        }),
      ]);
      expect([first.status, second.status].sort()).toEqual([200, 409]);
      await expectConcurrentReplaceRefused(first.status === 409 ? first : second, docName);
      expect(await concurrentOverwriteRefusals(server)).toBe(refusalsBefore + 1);
    } finally {
      await server.cleanup();
    }
  });

  test('an identified agent can replace its own recent write', async () => {
    const server = await createTestServer({ debounce: 50, maxDebounce: 200 });
    try {
      const docName = `same-agent-${crypto.randomUUID()}`;
      await setupDoc(server, docName);
      expect(
        (
          await write(server, {
            docName,
            markdown: '# First\n',
            position: 'replace',
            agentId: 'agent-solo',
          })
        ).status,
      ).toBe(200);
      expect(
        (
          await write(server, {
            docName,
            markdown: '# Second\n',
            position: 'replace',
            agentId: 'agent-solo',
          })
        ).status,
      ).toBe(200);
    } finally {
      await server.cleanup();
    }
  });

  test('an identified patch arms the refusal against a different writer', async () => {
    const server = await createTestServer({ debounce: 50, maxDebounce: 200 });
    try {
      const docName = `patch-seed-${crypto.randomUUID()}`;
      await setupDoc(server, docName);
      expect(
        (
          await write(server, {
            docName,
            markdown: '# Patch target\n\nOriginal body.\n',
            position: 'replace',
          })
        ).status,
      ).toBe(200);

      expect(
        await agentPatch(server, 'Original body.', 'Patched body.', docName, {
          agentId: 'patch-writer',
        }),
      ).toEqual({ ok: true });

      const before = server.hocuspocus.documents.get(docName)?.getText('source').toString();
      const response = await write(server, {
        docName,
        markdown: '# Peer replacement\n\nReplaced.\n',
        position: 'replace',
        agentId: 'peer-writer',
      });
      await expectConcurrentReplaceRefused(response, docName);
      expect(server.hocuspocus.documents.get(docName)?.getText('source').toString()).toBe(before);
      expect(before).toContain('Patched body.');
    } finally {
      await server.cleanup();
    }
  });

  test('a write that supplies no agentId does not arm the refusal against an identified agent', async () => {
    const server = await createTestServer({ debounce: 50, maxDebounce: 200 });
    try {
      const docName = `unattributed-seed-${crypto.randomUUID()}`;
      await setupDoc(server, docName);
      expect(
        (
          await write(server, {
            docName,
            markdown: '# Unattributed seed\n\nSeeded.\n',
            position: 'replace',
          })
        ).status,
      ).toBe(200);
      const response = await write(server, {
        docName,
        markdown: '# Identified replacement\n\nReplaced.\n',
        position: 'replace',
        agentId: 'agent-after-unattributed',
      });
      expect(response.status).toBe(200);
      expect(server.hocuspocus.documents.get(docName)?.getText('source').toString()).toContain(
        'Identified replacement',
      );
    } finally {
      await server.cleanup();
    }
  });

  test('a write that supplies no agentId is refused against a recent identified agent', async () => {
    const server = await createTestServer({ debounce: 50, maxDebounce: 200 });
    try {
      const docName = `identified-seed-${crypto.randomUUID()}`;
      await setupDoc(server, docName);
      expect(
        (
          await write(server, {
            docName,
            markdown: '# Identified seed\n\nSeeded.\n',
            position: 'replace',
            agentId: 'agent-before-unattributed',
          })
        ).status,
      ).toBe(200);
      const response = await write(server, {
        docName,
        markdown: '# Unattributed replacement\n\nReplaced.\n',
        position: 'replace',
      });
      expect(response.status).toBe(409);
      expect(server.hocuspocus.documents.get(docName)?.getText('source').toString()).toContain(
        'Identified seed',
      );
    } finally {
      await server.cleanup();
    }
  });

  test('two writes that both supply no agentId are not refused against each other', async () => {
    const server = await createTestServer({ debounce: 50, maxDebounce: 200 });
    try {
      const docName = `unattributed-pair-${crypto.randomUUID()}`;
      await setupDoc(server, docName);
      expect(
        (
          await write(server, {
            docName,
            markdown: '# First unattributed\n\nAlpha.\n',
            position: 'replace',
          })
        ).status,
      ).toBe(200);
      const second = await write(server, {
        docName,
        markdown: '# Second unattributed\n\nBeta.\n',
        position: 'replace',
      });
      expect(second.status).toBe(200);
      expect(server.hocuspocus.documents.get(docName)?.getText('source').toString()).toContain(
        'Second unattributed',
      );
    } finally {
      await server.cleanup();
    }
  });

  test('a connected client that made no edit does not arm the refusal', async () => {
    const server = await createTestServer({ debounce: 50, maxDebounce: 200 });
    try {
      const docName = `idle-client-${crypto.randomUUID()}`;
      await setupDoc(server, docName);
      const client = await createTestClient(server.port, docName);
      try {
        const response = await write(server, {
          docName,
          markdown: '# Agent seed\n',
          position: 'replace',
          agentId: 'agent-after-idle-connect',
        });
        expect(response.status).toBe(200);
      } finally {
        await client.cleanup();
      }
    } finally {
      await server.cleanup();
    }
  });

  test('recent source and rich-text edits are protected', async () => {
    const server = await createTestServer({ debounce: 50, maxDebounce: 200 });
    try {
      await expectHumanWriteRefused(server, `source-human-${crypto.randomUUID()}`, (client) =>
        client.ytext.insert(client.ytext.length, '\nHuman edit in source.\n'),
      );
      await expectHumanWriteRefused(server, `wysiwyg-human-${crypto.randomUUID()}`, (client) =>
        addWysiwygParagraph(client, 'Human edit in rich text.'),
      );
    } finally {
      await server.cleanup();
    }
  });

  test('a write that supplies no agentId is still refused by a recent editor change', async () => {
    const server = await createTestServer({ debounce: 50, maxDebounce: 200 });
    try {
      await expectHumanWriteRefused(
        server,
        `source-human-unattributed-${crypto.randomUUID()}`,
        (client) => client.ytext.insert(client.ytext.length, '\nHuman edit in source.\n'),
        undefined,
      );
    } finally {
      await server.cleanup();
    }
  });

  test('another agent cannot replace a page right after an agent creates it through the documents API', async () => {
    const server = await createTestServer({ debounce: 50, maxDebounce: 200 });
    try {
      const docName = `fresh-create-${crypto.randomUUID()}`;
      await createWithContent(server, docName, '# From A\n\nAlpha.\n', 'agent-a');
      const response = await write(server, {
        docName,
        markdown: '# From B\n',
        position: 'replace',
        agentId: 'agent-b',
      });
      await expectConcurrentReplaceRefused(response, docName);
      const after = await contentOf(server, docName);
      expect(after).toContain('Alpha.');
      expect(after).not.toContain('From B');
    } finally {
      await server.cleanup();
    }
  });

  test('another agent cannot replace a page right after an agent creates it through the deprecated create-page route', async () => {
    const server = await createTestServer({ debounce: 50, maxDebounce: 200 });
    try {
      const docName = `legacy-fresh-create-${crypto.randomUUID()}`;
      const created = await cliFetch(`${server.baseUrl}/api/create-page`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          path: `${docName}.md`,
          content: '# From A\n\nAlpha.\n',
          agentId: 'agent-a',
        }),
      });
      expect(created.status).toBe(200);
      const response = await write(server, {
        docName,
        markdown: '# From B\n',
        position: 'replace',
        agentId: 'agent-b',
      });
      await expectConcurrentReplaceRefused(response, docName);
      const after = await contentOf(server, docName);
      expect(after).toContain('Alpha.');
      expect(after).not.toContain('From B');
    } finally {
      await server.cleanup();
    }
  });

  test('another agent can append to a page right after an agent creates it', async () => {
    const server = await createTestServer({ debounce: 50, maxDebounce: 200 });
    try {
      const docName = `fresh-create-append-${crypto.randomUUID()}`;
      await createWithContent(server, docName, '# From A\n\nAlpha.\n', 'agent-a');
      const response = await write(server, {
        docName,
        markdown: 'Beta.\n',
        position: 'append',
        agentId: 'agent-b',
      });
      expect(response.status).toBe(200);
      const after = await contentOf(server, docName);
      expect(after).toContain('Alpha.');
      expect(after).toContain('Beta.');
    } finally {
      await server.cleanup();
    }
  });

  test('a create that names no agent does not arm the refusal against an identified agent', async () => {
    const server = await createTestServer({ debounce: 50, maxDebounce: 200 });
    try {
      const docName = `unattributed-create-${crypto.randomUUID()}`;
      await createWithContent(server, docName, '# Unattributed create\n\nSeeded.\n');
      const response = await write(server, {
        docName,
        markdown: '# Identified replacement\n',
        position: 'replace',
        agentId: 'agent-after-unattributed-create',
      });
      expect(response.status).toBe(200);
      expect(await contentOf(server, docName)).toContain('Identified replacement');
    } finally {
      await server.cleanup();
    }
  });

  test('an identified agent can replace a page it just created', async () => {
    const server = await createTestServer({ debounce: 50, maxDebounce: 200 });
    try {
      const docName = `own-create-${crypto.randomUUID()}`;
      await createWithContent(server, docName, '# First\n', 'agent-solo');
      const response = await write(server, {
        docName,
        markdown: '# Second\n',
        position: 'replace',
        agentId: 'agent-solo',
      });
      expect(response.status).toBe(200);
      expect(await contentOf(server, docName)).toContain('# Second');
    } finally {
      await server.cleanup();
    }
  });

  test('an agent that creates an empty page does not arm the refusal against another agent', async () => {
    const server = await createTestServer({ debounce: 50, maxDebounce: 200 });
    try {
      const docName = `empty-create-${crypto.randomUUID()}`;
      const created = await createPageRequest(
        server.baseUrl,
        { path: `${docName}.md` },
        { headers: { [SESSION_ID_HEADER]: 'agent-a', [SESSION_NAME_HEADER]: 'agent-a' } },
      );
      expect(created.status).toBe(201);
      const response = await write(server, {
        docName,
        markdown: '# From B\n',
        position: 'replace',
        agentId: 'agent-b',
      });
      expect(response.status).toBe(200);
      expect(await contentOf(server, docName)).toContain('From B');
    } finally {
      await server.cleanup();
    }
  });

  test('a page recreated after a delete does not carry the deleted page creator into the refusal', async () => {
    const server = await createTestServer({ debounce: 50, maxDebounce: 200 });
    try {
      const docName = `recreated-${crypto.randomUUID()}`;
      await createWithContent(server, docName, '# From A\n\nAlpha.\n', 'agent-a');
      const deleted = await deletePageRequest(server, docName);
      expect(deleted.status).toBe(200);
      await createWithContent(server, docName, '# From B\n\nBeta.\n', 'agent-b');
      const response = await write(server, {
        docName,
        markdown: '# B again\n',
        position: 'replace',
        agentId: 'agent-b',
      });
      expect(response.status).toBe(200);
      const after = await contentOf(server, docName);
      expect(after).toContain('B again');
      expect(after).not.toContain('Alpha.');
    } finally {
      await server.cleanup();
    }
  });

  test('another agent cannot replace a page right after an agent imports it', async () => {
    const server = await createTestServer({ debounce: 50, maxDebounce: 200 });
    try {
      const docName = `fresh-import-${crypto.randomUUID()}`;
      await importPage(server, `${docName}.md`, '# From A\n\nAlpha.\n', 'agent-a');
      const response = await write(server, {
        docName,
        markdown: '# From B\n',
        position: 'replace',
        agentId: 'agent-b',
      });
      await expectConcurrentReplaceRefused(response, docName);
      const after = await contentOf(server, docName);
      expect(after).toContain('Alpha.');
      expect(after).not.toContain('From B');
    } finally {
      await server.cleanup();
    }
  });

  test('another agent cannot replace a page an agent imports under a free name beside a taken one', async () => {
    const server = await createTestServer({ debounce: 50, maxDebounce: 200 });
    try {
      const taken = `taken-import-${crypto.randomUUID()}`;
      await createWithContent(server, taken, '# Already here\n');
      const importedPath = await importPage(
        server,
        `${taken}.md`,
        '# From A\n\nAlpha.\n',
        'agent-a',
      );
      expect(importedPath).toBe(`${taken}-1.md`);
      const docName = `${taken}-1`;
      const response = await write(server, {
        docName,
        markdown: '# From B\n',
        position: 'replace',
        agentId: 'agent-b',
      });
      await expectConcurrentReplaceRefused(response, docName);
      const after = await contentOf(server, docName);
      expect(after).toContain('Alpha.');
      expect(after).not.toContain('From B');
    } finally {
      await server.cleanup();
    }
  });

  test('an imported page stays protected after its importer writes to it', async () => {
    const server = await createTestServer({ debounce: 50, maxDebounce: 200 });
    try {
      const docName = `import-then-write-${crypto.randomUUID()}`;
      await importPage(server, `${docName}.md`, '# From A\n\nAlpha.\n', 'agent-a');
      expect(
        (
          await write(server, {
            docName,
            markdown: 'Omega.\n',
            position: 'append',
            agentId: 'agent-a',
          })
        ).status,
      ).toBe(200);
      const response = await write(server, {
        docName,
        markdown: '# From B\n',
        position: 'replace',
        agentId: 'agent-b',
      });
      await expectConcurrentReplaceRefused(response, docName);
      const after = await contentOf(server, docName);
      expect(after).toContain('Alpha.');
      expect(after).toContain('Omega.');
      expect(after).not.toContain('From B');
    } finally {
      await server.cleanup();
    }
  });

  test('another agent can append to a page right after an agent imports it', async () => {
    const server = await createTestServer({ debounce: 50, maxDebounce: 200 });
    try {
      const docName = `fresh-import-append-${crypto.randomUUID()}`;
      await importPage(server, `${docName}.md`, '# From A\n\nAlpha.\n', 'agent-a');
      const response = await write(server, {
        docName,
        markdown: 'Beta.\n',
        position: 'append',
        agentId: 'agent-b',
      });
      expect(response.status).toBe(200);
      const after = await contentOf(server, docName);
      expect(after).toContain('Alpha.');
      expect(after).toContain('Beta.');
    } finally {
      await server.cleanup();
    }
  });

  test('an identified agent can replace a page it just imported', async () => {
    const server = await createTestServer({ debounce: 50, maxDebounce: 200 });
    try {
      const docName = `own-import-${crypto.randomUUID()}`;
      await importPage(server, `${docName}.md`, '# First\n', 'agent-solo');
      const response = await write(server, {
        docName,
        markdown: '# Second\n',
        position: 'replace',
        agentId: 'agent-solo',
      });
      expect(response.status).toBe(200);
      expect(await contentOf(server, docName)).toContain('# Second');
    } finally {
      await server.cleanup();
    }
  });

  test('an import that names no agent does not arm the refusal against an identified agent', async () => {
    const server = await createTestServer({ debounce: 50, maxDebounce: 200 });
    try {
      const docName = `unattributed-import-${crypto.randomUUID()}`;
      await importPage(server, `${docName}.md`, '# Unattributed import\n\nSeeded.\n');
      const response = await write(server, {
        docName,
        markdown: '# Identified replacement\n',
        position: 'replace',
        agentId: 'agent-after-unattributed-import',
      });
      expect(response.status).toBe(200);
      expect(await contentOf(server, docName)).toContain('Identified replacement');
    } finally {
      await server.cleanup();
    }
  });

  for (const extension of ['.md', '.txt'] as const) {
    test(`another agent cannot replace a ${extension} page right after an agent uploads it over the brain MCP`, async () => {
      await withBrainMcpAgent(async (server, uploader) => {
        const stem = `fresh-upload-${crypto.randomUUID()}`;
        const path = `${stem}${extension}`;
        await uploadPage(uploader, path, '# From A\n\nAlpha.\n');
        const response = await write(server, {
          docName: stem,
          ...(extension === '.md' ? {} : { extension }),
          markdown: '# From B\n',
          position: 'replace',
          agentId: 'agent-b',
        });
        await expectConcurrentReplaceRefused(response, stem, path);
        const after = await contentAt(server, path);
        expect(after).toContain('Alpha.');
        expect(after).not.toContain('From B');
      });
    });
  }

  test('an uploaded page stays protected after its uploader writes to it', async () => {
    await withBrainMcpAgent(async (server, uploader) => {
      const docName = `upload-then-write-${crypto.randomUUID()}`;
      await uploadPage(uploader, `${docName}.md`, '# From A\n\nAlpha.\n');
      expect(
        (
          await write(server, {
            docName,
            markdown: 'Omega.\n',
            position: 'append',
            agentId: 'agent-a',
          })
        ).status,
      ).toBe(200);
      const response = await write(server, {
        docName,
        markdown: '# From B\n',
        position: 'replace',
        agentId: 'agent-b',
      });
      await expectConcurrentReplaceRefused(response, docName);
      const after = await contentOf(server, docName);
      expect(after).toContain('Alpha.');
      expect(after).toContain('Omega.');
      expect(after).not.toContain('From B');
    });
  });

  test('another agent can append to a page right after an agent uploads it over the brain MCP', async () => {
    await withBrainMcpAgent(async (server, uploader) => {
      const docName = `fresh-upload-append-${crypto.randomUUID()}`;
      await uploadPage(uploader, `${docName}.md`, '# From A\n\nAlpha.\n');
      const response = await write(server, {
        docName,
        markdown: 'Beta.\n',
        position: 'append',
        agentId: 'agent-b',
      });
      expect(response.status).toBe(200);
      const after = await contentOf(server, docName);
      expect(after).toContain('Alpha.');
      expect(after).toContain('Beta.');
    });
  });

  test('an agent can replace a page it just uploaded over the brain MCP through the documents API under the same session', async () => {
    await withBrainMcpAgent(async (server, uploader) => {
      const docName = `own-upload-${crypto.randomUUID()}`;
      await uploadPage(uploader, `${docName}.md`, '# First\n');
      const response = await write(server, {
        docName,
        markdown: '# Second\n',
        position: 'replace',
        agentId: 'agent-a',
      });
      expect(response.status).toBe(200);
      expect(await contentOf(server, docName)).toContain('# Second');
    });
  });

  test('an upload that names no agent does not arm the refusal against an identified agent', async () => {
    const server = await createTestServer({ debounce: 50, maxDebounce: 200 });
    try {
      const uploader = await connectFetchMcpClient(`${server.baseUrl}/brain-mcp`, fetch, {
        name: 'unnamed-uploader',
      });
      try {
        const docName = `unattributed-upload-${crypto.randomUUID()}`;
        await uploadPage(uploader, `${docName}.md`, '# Unattributed upload\n\nSeeded.\n');
        const response = await write(server, {
          docName,
          markdown: '# Identified replacement\n',
          position: 'replace',
          agentId: 'agent-after-unattributed-upload',
        });
        expect(response.status).toBe(200);
        expect(await contentOf(server, docName)).toContain('Identified replacement');
      } finally {
        await uploader.close();
      }
    } finally {
      await server.cleanup();
    }
  });

  test('another agent cannot replace a page right after an agent creates it with exec over the brain MCP', async () => {
    await withBrainMcpAgent(async (server, creator) => {
      const docName = `fresh-exec-${crypto.randomUUID()}`;
      await execCreate(creator, `${docName}.md`, '# From A\n\nAlpha.\n');
      const response = await write(server, {
        docName,
        markdown: '# From B\n',
        position: 'replace',
        agentId: 'agent-b',
      });
      await expectConcurrentReplaceRefused(response, docName);
      const after = await contentOf(server, docName);
      expect(after).toContain('Alpha.');
      expect(after).not.toContain('From B');
    });
  });

  test('a page an agent creates with exec stays protected after its creator writes to it', async () => {
    await withBrainMcpAgent(async (server, creator) => {
      const docName = `exec-then-write-${crypto.randomUUID()}`;
      await execCreate(creator, `${docName}.md`, '# From A\n\nAlpha.\n');
      expect(
        (
          await write(server, {
            docName,
            markdown: 'Omega.\n',
            position: 'append',
            agentId: 'agent-a',
          })
        ).status,
      ).toBe(200);
      const response = await write(server, {
        docName,
        markdown: '# From B\n',
        position: 'replace',
        agentId: 'agent-b',
      });
      await expectConcurrentReplaceRefused(response, docName);
      const after = await contentOf(server, docName);
      expect(after).toContain('Alpha.');
      expect(after).toContain('Omega.');
      expect(after).not.toContain('From B');
    });
  });

  test('another agent can append to a page right after an agent creates it with exec', async () => {
    await withBrainMcpAgent(async (server, creator) => {
      const docName = `fresh-exec-append-${crypto.randomUUID()}`;
      await execCreate(creator, `${docName}.md`, '# From A\n\nAlpha.\n');
      const response = await write(server, {
        docName,
        markdown: 'Beta.\n',
        position: 'append',
        agentId: 'agent-b',
      });
      expect(response.status).toBe(200);
      const after = await contentOf(server, docName);
      expect(after).toContain('Alpha.');
      expect(after).toContain('Beta.');
    });
  });

  test('an agent can replace a page it just created with exec through the documents API under the same session', async () => {
    await withBrainMcpAgent(async (server, creator) => {
      const docName = `own-exec-${crypto.randomUUID()}`;
      await execCreate(creator, `${docName}.md`, '# First\n');
      const response = await write(server, {
        docName,
        markdown: '# Second\n',
        position: 'replace',
        agentId: 'agent-a',
      });
      expect(response.status).toBe(200);
      expect(await contentOf(server, docName)).toContain('# Second');
    });
  });

  test('an exec create that names no agent does not arm the refusal against an identified agent', async () => {
    const server = await createTestServer({ debounce: 50, maxDebounce: 200 });
    try {
      const creator = await connectFetchMcpClient(`${server.baseUrl}/brain-mcp`, fetch, {
        name: 'unnamed-shell',
      });
      try {
        const docName = `unattributed-exec-${crypto.randomUUID()}`;
        await execCreate(creator, `${docName}.md`, '# Unattributed exec\n\nSeeded.\n');
        const response = await write(server, {
          docName,
          markdown: '# Identified replacement\n',
          position: 'replace',
          agentId: 'agent-after-unattributed-exec',
        });
        expect(response.status).toBe(200);
        expect(await contentOf(server, docName)).toContain('Identified replacement');
      } finally {
        await creator.close();
      }
    } finally {
      await server.cleanup();
    }
  });

  for (const [file, label] of [
    ['SKILL', 'the SKILL.md of a skill'],
    ['refs/guide', 'a text file of a skill'],
  ] as const) {
    test(`another agent cannot replace ${label} right after an agent imports the skill`, async () => {
      const server = await createTestServer({ debounce: 50, maxDebounce: 200 });
      try {
        const folder = await importSkill(server, skillName(), 'agent-a');
        const docName = `${folder}/${file}`;
        const response = await write(server, {
          docName,
          markdown: '# From B\n',
          position: 'replace',
          agentId: 'agent-b',
        });
        await expectConcurrentReplaceRefused(response, docName);
        const after = await contentOf(server, docName);
        expect(after).toContain('Alpha.');
        expect(after).not.toContain('From B');
      } finally {
        await server.cleanup();
      }
    });
  }

  test('another agent cannot replace the SKILL.md of a skill an agent imports with a stored companion', async () => {
    const server = await createTestServer({ debounce: 50, maxDebounce: 200 });
    try {
      const folder = await importSkill(server, skillName(), 'agent-a', {
        companions: [
          await encodeSkillCompanion('assets/raw.bin', new Uint8Array([0, 255, 128, 7])),
        ],
      });
      const docName = `${folder}/SKILL`;
      const response = await write(server, {
        docName,
        markdown: '# From B\n',
        position: 'replace',
        agentId: 'agent-b',
      });
      await expectConcurrentReplaceRefused(response, docName);
      const after = await contentOf(server, docName);
      expect(after).toContain('Alpha.');
      expect(after).not.toContain('From B');
    } finally {
      await server.cleanup();
    }
  });

  test('an imported skill file stays protected after its importer writes to it', async () => {
    const server = await createTestServer({ debounce: 50, maxDebounce: 200 });
    try {
      const docName = `${await importSkill(server, skillName(), 'agent-a')}/SKILL`;
      expect(
        (
          await write(server, {
            docName,
            markdown: 'Omega.\n',
            position: 'append',
            agentId: 'agent-a',
          })
        ).status,
      ).toBe(200);
      const response = await write(server, {
        docName,
        markdown: '# From B\n',
        position: 'replace',
        agentId: 'agent-b',
      });
      await expectConcurrentReplaceRefused(response, docName);
      const after = await contentOf(server, docName);
      expect(after).toContain('Alpha.');
      expect(after).toContain('Omega.');
      expect(after).not.toContain('From B');
    } finally {
      await server.cleanup();
    }
  });

  test('another agent can append to a skill file right after an agent imports the skill', async () => {
    const server = await createTestServer({ debounce: 50, maxDebounce: 200 });
    try {
      const docName = `${await importSkill(server, skillName(), 'agent-a')}/SKILL`;
      const response = await write(server, {
        docName,
        markdown: 'Beta.\n',
        position: 'append',
        agentId: 'agent-b',
      });
      expect(response.status).toBe(200);
      const after = await contentOf(server, docName);
      expect(after).toContain('Alpha.');
      expect(after).toContain('Beta.');
    } finally {
      await server.cleanup();
    }
  });

  test('an agent can replace a skill file it just imported through the documents API under the same session', async () => {
    const server = await createTestServer({ debounce: 50, maxDebounce: 200 });
    try {
      const docName = `${await importSkill(server, skillName(), 'agent-solo')}/SKILL`;
      const response = await write(server, {
        docName,
        markdown: '# Second\n',
        position: 'replace',
        agentId: 'agent-solo',
      });
      expect(response.status).toBe(200);
      expect(await contentOf(server, docName)).toContain('# Second');
    } finally {
      await server.cleanup();
    }
  });

  test('a skill import that names no agent does not arm the refusal against an identified agent', async () => {
    const server = await createTestServer({ debounce: 50, maxDebounce: 200 });
    try {
      const docName = `${await importSkill(server, skillName())}/SKILL`;
      const response = await write(server, {
        docName,
        markdown: '# Identified replacement\n',
        position: 'replace',
        agentId: 'agent-after-unattributed-skill-import',
      });
      expect(response.status).toBe(200);
      expect(await contentOf(server, docName)).toContain('Identified replacement');
    } finally {
      await server.cleanup();
    }
  });
  test('a connection that names no agent can replace a skill file it just imported over the brain MCP', async () => {
    const server = await createTestServer({ debounce: 50, maxDebounce: 200 });
    try {
      const docName = await importSkillOverBrainMcp(server, UNNAMED_CONNECTION, skillName());
      await replaceThroughDocumentsApi(server, UNNAMED_CONNECTION, docName, '# Second\n');
      expect(await contentOf(server, docName)).toContain('# Second');
    } finally {
      await server.cleanup();
    }
  });

  test('another agent cannot replace a skill file right after a connection that names no agent imports it over the brain MCP', async () => {
    const server = await createTestServer({ debounce: 50, maxDebounce: 200 });
    try {
      const docName = await importSkillOverBrainMcp(server, UNNAMED_CONNECTION, skillName());
      const response = await write(server, {
        docName,
        markdown: '# From B\n',
        position: 'replace',
        agentId: 'agent-b',
      });
      await expectConcurrentReplaceRefused(response, docName);
      const after = await contentOf(server, docName);
      expect(after).toContain('Alpha.');
      expect(after).not.toContain('From B');
    } finally {
      await server.cleanup();
    }
  });

  test('an agent can replace a skill file it just imported over the brain MCP', async () => {
    const server = await createTestServer({ debounce: 50, maxDebounce: 200 });
    try {
      const sent = agentHeaders('agent-solo');
      const docName = await importSkillOverBrainMcp(server, sent, skillName());
      await replaceThroughDocumentsApi(server, sent, docName, '# Second\n');
      expect(await contentOf(server, docName)).toContain('# Second');
    } finally {
      await server.cleanup();
    }
  });

  test('another agent cannot replace a page right after an agent duplicates it', async () => {
    await withTestServer(async (server) => {
      const copy = await duplicatePageAs(server, agentHeaders('agent-a'));
      await expectPeerReplaceRefused(server, copy);
    });
  });

  test('another agent cannot replace any page of a folder right after an agent duplicates the folder', async () => {
    await withTestServer(async (server) => {
      const root = `duplicate-folder-${crypto.randomUUID()}`;
      await createWithContent(server, `${root}/a`, '# A page\n\nAlpha.\n');
      await createWithContent(server, `${root}/sub/b`, '# B page\n\nAlpha.\n');
      const copies = await duplicatePathAs(server, agentHeaders('agent-a'), 'folder', root);
      expect(copies).toHaveLength(2);
      for (const copy of copies) await expectPeerReplaceRefused(server, copy);
    });
  });

  test('another agent cannot replace a page right after a connection that names no agent duplicates it', async () => {
    await withTestServer(async (server) => {
      const copy = await duplicatePageAs(server, UNNAMED_CONNECTION);
      await expectPeerReplaceRefused(server, copy);
    });
  });

  test('an agent can replace a page it just duplicated', async () => {
    await withTestServer(async (server) => {
      const copy = await duplicatePageAs(server, agentHeaders('agent-solo'));
      await expectIdentifiedReplaceAccepted(server, copy, 'agent-solo');
    });
  });

  test('a connection that names no agent can replace a page it just duplicated', async () => {
    await withTestServer(async (server) => {
      const copy = await duplicatePageAs(server, UNNAMED_CONNECTION);
      await replaceThroughDocumentsApi(server, UNNAMED_CONNECTION, copy, '# Second\n');
      expect(await contentOf(server, copy)).toContain('# Second');
    });
  });

  test('a duplicate that names no agent does not arm the refusal against an identified agent', async () => {
    await withTestServer(async (server) => {
      const copy = await duplicatePageAs(server, {});
      await expectIdentifiedReplaceAccepted(server, copy, 'agent-after-unattributed-duplicate');
    });
  });

  test('a writer named in the body of the deprecated duplicate-path route does not arm the refusal against an identified agent', async () => {
    await withTestServer(async (server) => {
      const source = `legacy-duplicate-source-${crypto.randomUUID()}`;
      await createWithContent(server, source, '# From A\n\nAlpha.\n');
      const duplicated = await cliFetch(`${server.baseUrl}/api/duplicate-path`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          kind: 'file',
          path: `${source}.md`,
          suppliedWriterId: 'writer-named-in-body',
        }),
      });
      expect(duplicated.status).toBe(200);
      const { duplicatedDocNames } = (await duplicated.json()) as { duplicatedDocNames: string[] };
      expect(duplicatedDocNames).toHaveLength(1);
      const [copy] = duplicatedDocNames;
      if (copy === undefined) throw new Error(`the duplicate of ${source} named no copy`);
      await expectIdentifiedReplaceAccepted(server, copy, 'agent-b');
    });
  });

  test('another agent cannot replace a page right after an agent duplicates it through the deprecated duplicate-path route', async () => {
    await withTestServer(async (server) => {
      const source = `legacy-duplicate-source-${crypto.randomUUID()}`;
      await createWithContent(server, source, '# From A\n\nAlpha.\n');
      const duplicated = await cliFetch(`${server.baseUrl}/api/duplicate-path`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ kind: 'file', path: `${source}.md`, agentId: 'agent-a' }),
      });
      expect(duplicated.status).toBe(200);
      const { duplicatedDocNames } = (await duplicated.json()) as { duplicatedDocNames: string[] };
      expect(duplicatedDocNames).toHaveLength(1);
      const [copy] = duplicatedDocNames;
      if (copy === undefined) throw new Error(`the duplicate of ${source} named no copy`);
      await expectPeerReplaceRefused(server, copy);
    });
  });

  test('an agent that duplicates a folder does not arm the refusal on its empty page', async () => {
    await withTestServer(async (server) => {
      const root = `duplicate-empty-${crypto.randomUUID()}`;
      await createWithContent(server, `${root}/a`, '# A page\n\nAlpha.\n');
      await createWithContent(server, `${root}/empty`, '');
      const copies = await duplicatePathAs(server, agentHeaders('agent-a'), 'folder', root);
      const emptyCopy = copies.find((copy) => copy.endsWith('/empty'));
      if (emptyCopy === undefined) throw new Error(`the duplicate of ${root} named no empty copy`);
      expect(await contentOf(server, emptyCopy)).toBe('');
      await expectIdentifiedReplaceAccepted(server, emptyCopy, 'agent-b');
    });
  });

  for (const [file, label] of [
    ['SKILL', 'the SKILL.md'],
    ['refs/guide', 'a text file'],
  ] as const) {
    test(`another agent cannot replace ${label} of a skill right after an agent duplicates the skill`, async () => {
      await withTestServer(async (server) => {
        const folder = await duplicateSkillAs(server, agentHeaders('agent-a'));
        await expectPeerReplaceRefused(server, `${folder}/${file}`);
      });
    });
  }

  test('another agent cannot replace a skill file right after a connection that names no agent duplicates the skill', async () => {
    await withTestServer(async (server) => {
      const folder = await duplicateSkillAs(server, UNNAMED_CONNECTION);
      await expectPeerReplaceRefused(server, `${folder}/SKILL`);
    });
  });

  test('an agent can replace a skill file of a skill it just duplicated', async () => {
    await withTestServer(async (server) => {
      const folder = await duplicateSkillAs(server, agentHeaders('agent-solo'));
      await expectIdentifiedReplaceAccepted(server, `${folder}/SKILL`, 'agent-solo');
    });
  });

  test('a connection that names no agent can replace a skill file of a skill it just duplicated', async () => {
    await withTestServer(async (server) => {
      const docName = `${await duplicateSkillAs(server, UNNAMED_CONNECTION)}/SKILL`;
      await replaceThroughDocumentsApi(server, UNNAMED_CONNECTION, docName, '# Second\n');
      expect(await contentOf(server, docName)).toContain('# Second');
    });
  });

  test('a skill duplicate that names no agent does not arm the refusal against an identified agent', async () => {
    await withTestServer(async (server) => {
      const folder = await duplicateSkillAs(server, {});
      await expectIdentifiedReplaceAccepted(
        server,
        `${folder}/SKILL`,
        'agent-after-unattributed-skill-duplicate',
      );
    });
  });
});
