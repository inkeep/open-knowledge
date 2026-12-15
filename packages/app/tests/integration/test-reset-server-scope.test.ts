import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from 'node:fs';

import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { HocuspocusProvider, HocuspocusProviderWebsocket } from '@hocuspocus/provider';
import { CONNECTION_TYPE_HEADER } from '@inkeep/openknowledge-core/client-version';
import { afterEach, describe, expect, test } from 'vitest';
import * as Y from 'yjs';
import { readListedDocumentNames } from '../brain-listing.test-helper';
import { removeAllDuringTeardown } from '../stress/_helpers/teardown-fs.ts';
import {
  agentWriteMdRequest,
  cliFetch,
  createTestClient,
  createTestServer,
  pollUntil,
  type TestServer,
} from './test-harness';

interface ServerResetBody {
  readonly scope: 'server';
  readonly residue: {
    readonly loadedDocuments: readonly string[];
    readonly clientConnections: number;
    readonly agentSessions: number;
    readonly agentPresence: readonly string[];
    readonly staleExternalWrites: readonly string[];
    readonly removedDocuments: readonly string[];
  };
}

const NO_RESIDUE: ServerResetBody['residue'] = {
  loadedDocuments: [],
  clientConnections: 0,
  agentSessions: 0,
  agentPresence: [],
  staleExternalWrites: [],
  removedDocuments: [],
};

const opened: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  for (const close of opened.splice(0).reverse()) await close();
});

async function isolatedServer(): Promise<TestServer> {
  const server = await createTestServer({ seedBrainConfigYml: '{}\n' });
  opened.push(() => server.cleanup());
  return server;
}

async function openClientThatStaysAway(
  server: TestServer,
  docName: string,
): Promise<{ readonly provider: HocuspocusProvider; readonly document: Y.Doc }> {
  const websocket = new HocuspocusProviderWebsocket({
    url: `${server.wsUrl}/collab`,
    delay: 600_000,
    minDelay: 600_000,
  });
  const document = new Y.Doc();
  const provider = new HocuspocusProvider({
    token: JSON.stringify({ clientConnectionType: 'browser' }),
    websocketProvider: websocket,
    name: docName,
    document,
  });
  provider.attach();
  opened.push(() => {
    provider.destroy();
    websocket.destroy();
    document.destroy();
  });
  await pollUntil(() => provider.isSynced, 10_000, 100, `${docName} to sync`);
  return { provider, document };
}

function pageNames(server: TestServer): Promise<string[]> {
  return readListedDocumentNames(server.baseUrl);
}

async function resetServer(server: TestServer): Promise<Response> {
  return cliFetch(`${server.baseUrl}/api/test-reset?scope=server`, { method: 'POST' });
}

async function agentWrite(server: TestServer, docName: string, markdown: string): Promise<void> {
  const response = await agentWriteMdRequest(server.baseUrl, {
    docName,
    markdown,
    position: 'replace',
    agentId: 'reset-probe',
    agentName: 'Reset probe',
  });
  if (!response.ok) throw new Error(`agent-write-md returned ${response.status}`);
}

async function brainSettings(
  server: TestServer,
): Promise<Record<string, { readonly value: unknown; readonly source: string }>> {
  const response = await cliFetch(`${server.baseUrl}/v1/brains/local/settings`, {
    headers: { [CONNECTION_TYPE_HEADER]: 'cli' },
  });
  expect(response.status).toBe(200);
  return (
    (await response.json()) as {
      settings: Record<string, { readonly value: unknown; readonly source: string }>;
    }
  ).settings;
}

async function awaitAttachmentFolder(server: TestServer, what: string): Promise<void> {
  await pollUntil(
    async () => (await brainSettings(server))['content.attachmentFolderPath']?.value === 'assets',
    15_000,
    100,
    what,
  );
}

async function saveBrainSettings(server: TestServer): Promise<void> {
  const changed = await cliFetch(`${server.baseUrl}/v1/brains/local/settings`, {
    method: 'PATCH',
    headers: { [CONNECTION_TYPE_HEADER]: 'cli', 'content-type': 'application/json' },
    body: JSON.stringify({ set: { 'content.attachmentFolderPath': 'assets' } }),
  });
  expect(changed.status).toBe(200);
  await awaitAttachmentFolder(server, 'the attachment folder to apply');
}

function brainConfigPath(server: TestServer): string {
  return join(server.contentDir, '.openknowledge', 'config.yml');
}

describe('test-reset with scope=server returns an isolated server to its booted state', () => {
  test('brain settings saved by one run read as defaults to the next run', async () => {
    const server = await isolatedServer();
    await saveBrainSettings(server);
    const savedSettingsPath = join(
      server.contentDir,
      '.openknowledge',
      'local',
      'brain-settings.yml',
    );
    const rescan = await cliFetch(`${server.baseUrl}/api/test-rescan-files`, { method: 'POST' });
    expect(rescan.status).toBe(200);
    expect(readFileSync(savedSettingsPath, 'utf-8')).toBe(
      readFileSync(brainConfigPath(server), 'utf-8'),
    );

    const response = await resetServer(server);

    expect(response.status).toBe(200);
    expect(existsSync(brainConfigPath(server))).toBe(false);
    expect(existsSync(savedSettingsPath)).toBe(false);
    expect(await brainSettings(server)).toMatchObject({
      'validation.links': { source: 'default' },
      'content.attachmentFolderPath': { source: 'default' },
    });
  }, 90_000);

  test('a connected client, an agent session, a removal record and the documents they loaded are gone after the reset', async () => {
    const server = await isolatedServer();
    writeFileSync(join(server.contentDir, 'scratch.md'), 'kept on disk\n', 'utf-8');
    await openClientThatStaysAway(server, 'scratch.md');
    await agentWrite(server, 'agent-notes.md', 'written by an agent\n');
    await agentWrite(server, 'gone.md', 'deleted before the reset\n');
    const deleted = await cliFetch(`${server.baseUrl}/api/delete-path`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ kind: 'file', path: 'gone.md' }),
    });
    expect(deleted.status).toBe(200);
    expect(server.hocuspocus.documents.has('scratch.md')).toBe(true);
    expect(server.sessionManager.liveSessionCount).toBeGreaterThan(0);

    const response = await resetServer(server);

    expect(response.status).toBe(200);
    const body = (await response.json()) as ServerResetBody;
    expect(body).toEqual({ scope: 'server', residue: NO_RESIDUE });
    expect(readFileSync(join(server.contentDir, 'scratch.md'), 'utf-8')).toBe('kept on disk\n');
  }, 60_000);

  test('a page deleted just before the reset leaves no removal record once the server has seen the deletion on disk', async () => {
    const contentDir = realpathSync(mkdtempSync(join(tmpdir(), 'ok-reset-removal-')));
    opened.push(() => removeAllDuringTeardown(contentDir));
    writeFileSync(join(contentDir, 'test-doc.md'), '', 'utf-8');
    mkdirSync(join(contentDir, '.openknowledge'));
    writeFileSync(join(contentDir, '.openknowledge', 'config.yml'), '{}\n', 'utf-8');
    mkdirSync(join(contentDir, '.claude', 'skills'), { recursive: true });
    mkdirSync(join(contentDir, 'sidebar-folder'));
    writeFileSync(join(contentDir, 'sidebar-folder', 'nested-doc.md'), '', 'utf-8');
    const server = await createTestServer({ contentDir, keepContentDir: true });
    let running = true;
    opened.push(async () => {
      if (running) await server.cleanup();
    });
    writeFileSync(join(contentDir, 'sidebar-folder', 'left-behind.md'), '# earlier run\n', 'utf-8');
    await pollUntil(
      async () => (await pageNames(server)).includes('sidebar-folder/left-behind.md'),
      30_000,
      100,
      'the server to see a page an earlier run left on disk',
    );

    const deleted = await cliFetch(`${server.baseUrl}/api/delete-path`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ kind: 'file', path: 'sidebar-folder/left-behind.md' }),
    });
    expect(deleted.status).toBe(200);
    const response = await resetServer(server);

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ scope: 'server', residue: NO_RESIDUE });
    expect(
      readdirSync(join(contentDir, '.openknowledge')).filter((name) =>
        name.startsWith('watcher-settle-fence-'),
      ),
    ).toEqual([]);
    writeFileSync(join(contentDir, 'sidebar-folder', 'after-reset.md'), '', 'utf-8');
    await pollUntil(
      async () => (await pageNames(server)).includes('sidebar-folder/after-reset.md'),
      30_000,
      100,
      'the server to see a page written after the reset',
    );
    running = false;
    await server.cleanup();
    const journal = JSON.parse(
      readFileSync(join(contentDir, '.openknowledge', 'local', 'removed-docs.json'), 'utf-8'),
    ) as { entries: Array<{ docName: string }> };
    expect(journal.entries.map((entry) => entry.docName)).toEqual([]);
  }, 120_000);

  test('a brain settings file the next run writes again with the same bytes reaches its readers after the reset', async () => {
    const server = await isolatedServer();
    const seeded = 'content:\n  attachmentFolderPath: assets\n';
    writeFileSync(brainConfigPath(server), seeded, 'utf-8');
    await awaitAttachmentFolder(server, 'the seeded attachment folder to apply');

    expect((await resetServer(server)).status).toBe(200);
    writeFileSync(brainConfigPath(server), seeded, 'utf-8');

    await awaitAttachmentFolder(
      server,
      'the same attachment folder, written again after the reset, to apply',
    );
  }, 60_000);

  test('resetting one server leaves another server’s settings, documents and content alone', async () => {
    const reset = await isolatedServer();
    const other = await isolatedServer();
    await saveBrainSettings(reset);
    await saveBrainSettings(other);
    const client = await createTestClient(other.port, 'test-doc.md', {
      skipInvariantWatcher: true,
    });
    opened.push(() => client.cleanup());
    client.ytext.insert(0, 'live in the other server\n');
    await agentWrite(other, 'agent-notes.md', 'other server agent\n');
    const settingsBefore = readFileSync(brainConfigPath(other), 'utf-8');

    expect((await resetServer(reset)).status).toBe(200);

    expect(readFileSync(brainConfigPath(other), 'utf-8')).toBe(settingsBefore);
    expect(await brainSettings(other)).toMatchObject({
      'content.attachmentFolderPath': { value: 'assets' },
    });
    expect(other.hocuspocus.documents.has('test-doc.md')).toBe(true);
    expect(other.sessionManager.liveSessionCount).toBeGreaterThan(0);
    expect(client.provider.isSynced).toBe(true);
    expect(client.ytext.toString()).toContain('live in the other server');
  }, 120_000);
});
