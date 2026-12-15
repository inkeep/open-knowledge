import { mkdir, mkdtemp, readFile, realpath, rm, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import { LOCAL_HOST_SANDBOX_MARKER } from '@inkeep/openknowledge-core/server';
import { DEFAULT_DIAGNOSTICS_RECORD } from '@inkeep/openknowledge-core/settings';
import { afterEach, beforeEach, expect, test } from 'vitest';
import { testAuthorityRegistryPath } from '../../../test-support/server-authority-registry.test-helper.ts';
import { connectFetchMcpClient } from '../../server/src/mcp/client.test-helper.ts';
import { fileActions } from './folder-host-rig.test-helper.ts';
import { type LocalFolderHost, startLocalFolderHost } from './local-folder.ts';
import { writeDocumentAt } from './write-document.test-helper.ts';

const POLL = { timeout: 15_000, interval: 50 };
const AGENT = 'agent-t7';

let folder: string;
let host: LocalFolderHost;
const roots: string[] = [];
const hosts: LocalFolderHost[] = [];

beforeEach(async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'ok-activity-unload-')));
  roots.push(root);
  await writeFile(join(root, LOCAL_HOST_SANDBOX_MARKER), '');
  folder = join(root, 'folder');
  await mkdir(join(folder, '.openknowledge'), { recursive: true });
  await writeFile(join(folder, '.openknowledge', 'config.yml'), '');
  await writeFile(join(folder, 'notes.md'), '# Notes\n\nBefore the agent.\n');
  await writeFile(join(folder, 'moved.md'), '# Moved\n\nHeld while it moves.\n');
  await writeFile(join(folder, 'deleted.md'), '# Deleted\n\nHeld while it is deleted.\n');
  host = await startLocalFolderHost({
    diagnosticsRecord: DEFAULT_DIAGNOSTICS_RECORD,
    contentDir: folder,
    stateRoot: join(root, 'state'),
    authorityRegistryPath: testAuthorityRegistryPath,
    skillsHome: join(root, 'home'),
    port: 0,
  });
  hosts.push(host);
});

afterEach(async () => {
  const failures: unknown[] = [];
  for (const running of hosts.splice(0)) {
    try {
      await running.close();
    } catch (error) {
      failures.push(error);
    }
  }
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
  if (failures.length > 0)
    throw new AggregateError(failures, 'a local folder host failed to shut down');
});

function v1(path: string, init: { method?: string; json?: unknown } = {}): Promise<Response> {
  return fetch(`${host.url}/v1/brains/local/${path}`, {
    method: init.method ?? 'GET',
    headers: { 'content-type': 'application/json', 'openknowledge-connection-type': 'cli' },
    ...(init.json === undefined ? {} : { body: JSON.stringify(init.json) }),
  });
}

async function agentAppends(path: string, text: string): Promise<void> {
  const session = await host.runtime.application.sessionManager.getSession(path, AGENT, {
    displayName: 'T7 agent',
    colorSeed: AGENT,
  });
  const source = session.dc.document.getText('source');
  session.dc.document.transact(() => source.insert(source.length, text), session.origin);
}

async function heldByDirectConnection(path: string): Promise<void> {
  await host.runtime.hocuspocus.openDirectConnection(path);
  expect(host.runtime.hocuspocus.documents.has(path)).toBe(true);
}

test('a shared agent avatar can undo the latest edit across /v1 and MCP sessions', async () => {
  const session = {
    'openknowledge-session-id': 'grouped-writer',
    'openknowledge-session-name': 'Codex',
  };
  const written = await writeDocumentAt(
    `${host.url}/v1/brains/local`,
    'notes.md',
    { content: '\nAdded over /v1.\n', mode: 'append' },
    { headers: session },
  );
  expect(written.status, await written.clone().text()).toBe(200);
  await heldByDirectConnection('moved.md');
  const client = await connectFetchMcpClient(`${host.url}/brain-mcp`, (input, init) => {
    const headers = new Headers(init?.headers);
    for (const [name, value] of Object.entries(session)) headers.set(name, value);
    return fetch(input, { ...init, headers });
  });
  try {
    const ran = await client.callTool({
      name: 'exec',
      arguments: { command: "printf '\\nAdded over MCP.\\n' >> moved.md" },
    });
    expect(ran.isError ?? false, JSON.stringify(ran.content)).toBe(false);
    await heldByDirectConnection('notes.md');
    const again = await client.callTool({
      name: 'exec',
      arguments: { command: "printf '\\nAlso over MCP.\\n' >> notes.md" },
    });
    expect(again.isError ?? false, JSON.stringify(again.content)).toBe(false);
  } finally {
    await client.close();
  }
  const avatars = Object.keys(host.runtime.agentPresence.getPresenceMap());
  expect(avatars).toHaveLength(1);

  const lookup = await v1('documents/lookup?path=notes.md');
  expect(lookup.status, await lookup.clone().text()).toBe(200);
  const { id } = (await lookup.json()) as { id: string };
  const readNotes = () => readFile(join(folder, 'notes.md'), 'utf8');
  await expect.poll(readNotes, POLL).toMatch(/Added over \/v1\.[\s\S]*Also over MCP\./);
  const undone = await v1(`documents/${encodeURIComponent(id)}/undo`, {
    method: 'POST',
    json: { sessionId: avatars[0] },
  });
  expect(undone.status, await undone.clone().text()).toBe(200);
  await expect.poll(readNotes, POLL).not.toContain('Also over MCP.');
  expect(await readNotes()).toContain('Added over /v1.');
});

test('a move and a delete unload the document even while a direct connection holds it', async () => {
  await heldByDirectConnection('moved.md');
  await heldByDirectConnection('deleted.md');

  const actions = fileActions(host);
  const moved = await actions.move({ kind: 'file', fromPath: 'moved.md', toPath: 'renamed.md' });
  expect(moved.status, JSON.stringify(moved.body)).toBe(200);
  const deleted = await actions.delete({ kind: 'file', path: 'deleted.md' });
  expect(deleted.status, JSON.stringify(deleted.body)).toBe(200);

  expect(host.runtime.hocuspocus.documents.has('moved.md')).toBe(false);
  expect(host.runtime.hocuspocus.documents.has('deleted.md')).toBe(false);
});

test('a file deleted on disk unloads its document and closes the agent session on it', async () => {
  await host.opening;
  await agentAppends('deleted.md', '\nAn agent edit.\n');
  await heldByDirectConnection('deleted.md');
  await host.settleProjection(5000);

  await unlink(join(folder, 'deleted.md'));

  await expect.poll(() => host.runtime.hocuspocus.documents.has('deleted.md'), POLL).toBe(false);
  expect(
    host.runtime.application.sessionManager.getLiveSession('deleted.md', AGENT),
  ).toBeUndefined();
});

test('a resident unload refuses a new agent session until the document is gone', async () => {
  await agentAppends('notes.md', '\nAn agent edit.\n');
  const sessions = host.runtime.application.sessionManager;

  const unloading = host.runtime.unloadResident(storedDocumentPath('notes.md'));
  await expect(
    sessions.getSession('notes.md', 'agent-late', { displayName: 'Late agent', colorSeed: 'late' }),
  ).rejects.toMatchObject({ name: 'DocumentClosingError' });
  await unloading;

  expect(host.runtime.hocuspocus.documents.has('notes.md')).toBe(false);
  expect(sessions.isClosingDocument('notes.md')).toBe(false);
});
